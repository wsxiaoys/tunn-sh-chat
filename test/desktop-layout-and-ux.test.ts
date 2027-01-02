import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatService } from "../src/chat-service.ts";
import { MuxerClient, type MuxerTab } from "../src/muxer-client.ts";
import { startServer } from "../src/server.ts";
import { shouldAcceptSuggestionOnTab } from "../web/src/Composer.tsx";
import {
  buildOfflinePanesState,
  cycleAdjacentPaneId,
  flattenGroupedPaneIds,
  formatDocumentTitle,
  formatPaneTooltip,
} from "../web/src/desktop-panes.ts";
import { parseFileUriForCopy, resolveMarkdownHref } from "../web/src/Markdown.tsx";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QuestionBar } from "../web/src/QuestionBar.tsx";
import { getCopyableToolDetailText } from "../web/src/ToolRow.tsx";

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const dir = cleanupPaths.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

describe("MuxerClient.getNodeStatus and node identity on /api/panes & /api/health", () => {
  it("parses node and room from GET /v1/status and exposes node on /api/panes and /api/health", async () => {
    const dir = makeTempDir("tunn-chat-node-status-");
    const sockPath = join(dir, "daemon.sock");
    const tabs: MuxerTab[] = [
      {
        id: "t1",
        title: "agy",
        app: "agy",
        workspace: "ws-1",
        workspace_label: "work",
        cwd: "/tmp/demo",
        cwd_label: "demo",
        active: true,
      },
    ];

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/status") {
          return Response.json({
            running: true,
            node: "tinybox",
            room: "hazy-gecko-59",
          });
        }
        if (url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "rex", tabs });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const client = new MuxerClient({ sockPath });
    const service = new ChatService(client);
    const appServer = startServer({ port: 0, service });

    try {
      const status = await client.getNodeStatus();
      expect(status).toEqual({ node: "tinybox", room: "hazy-gecko-59" });

      const healthRes = await fetch(`${appServer.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { node?: string; muxer: string; sock_connected: boolean };
      expect(health.sock_connected).toBe(true);
      expect(health.muxer).toBe("rex");
      expect(health.node).toBe("tinybox");

      const panesRes = await fetch(`${appServer.url}/api/panes`);
      expect(panesRes.status).toBe(200);
      const panes = (await panesRes.json()) as { node?: string; muxer: string; panes: unknown[] };
      expect(panes.muxer).toBe("rex");
      expect(panes.node).toBe("tinybox");
      expect(panes.panes).toHaveLength(1);
    } finally {
      appServer.stop();
      fakeDaemon.stop(true);
    }
  });

  it("soft-fails getNodeStatus to null on non-200 or offline socket without breaking /api/panes or /api/health", async () => {
    const dir = makeTempDir("tunn-chat-node-missing-");
    const sockPath = join(dir, "daemon.sock");

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/status") {
          return Response.json({ error: "not found" }, { status: 404 });
        }
        if (url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "tmux", tabs: [] });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    try {
      const client = new MuxerClient({ sockPath });
      expect(await client.getNodeStatus()).toBeNull();

      const service = new ChatService(client);
      const health = await service.health();
      expect(health.sock_connected).toBe(true);
      expect(health.node).toBeUndefined();

      const panes = await service.listPanes();
      expect(panes.sock_connected).toBe(true);
      expect(panes.node).toBeUndefined();
    } finally {
      fakeDaemon.stop(true);
    }

    const offlineClient = new MuxerClient({ sockPath: join(dir, "missing.sock") });
    expect(await offlineClient.getNodeStatus()).toBeNull();
  });
});

describe("formatDocumentTitle & sidebar metadata helpers", () => {
  it("formats blocked indicator, active pane title, and node name accurately", () => {
    expect(
      formatDocumentTitle({
        activeTitle: "Refactor layout",
        node: "tinybox",
        hasBlockedPane: false,
      }),
    ).toBe("Refactor layout · tinybox");

    expect(
      formatDocumentTitle({
        activeTitle: "Refactor layout",
        node: "tinybox",
        hasBlockedPane: true,
      }),
    ).toBe("● Refactor layout · tinybox");

    expect(
      formatDocumentTitle({
        activeTitle: "Refactor layout",
        node: null,
        hasBlockedPane: false,
      }),
    ).toBe("Refactor layout · tunn-chat");

    expect(
      formatDocumentTitle({
        activeTitle: null,
        node: "meng-rig",
        hasBlockedPane: false,
      }),
    ).toBe("meng-rig");

    expect(
      formatDocumentTitle({
        activeTitle: null,
        node: "meng-rig",
        hasBlockedPane: true,
      }),
    ).toBe("● meng-rig");

    expect(
      formatDocumentTitle({
        activeTitle: "",
        node: "",
        hasBlockedPane: false,
      }),
    ).toBe("tunn-chat");
  });

  it("preserves node name in buildOfflinePanesState and deduplicates pane tooltip lines", () => {
    const offline = buildOfflinePanesState(
      { sock_connected: true, muxer: "rex", node: "tinybox", panes: [] },
      "offline",
    );
    expect(offline.node).toBe("tinybox");

    expect(
      formatPaneTooltip(
        { cwd: "/home/dev/fct/repos/tunn-sh-chat" },
        { title: "Fix desktop layout", sidebarSubtitle: "Claude Code · tunn-sh-chat" },
      ),
    ).toBe("Fix desktop layout\nClaude Code · tunn-sh-chat\n/home/dev/fct/repos/tunn-sh-chat");

    expect(
      formatPaneTooltip(
        { cwd: "/home/dev/project" },
        { title: "/home/dev/project", sidebarSubtitle: null },
      ),
    ).toBe("/home/dev/project");
  });
});

describe("desktop file:// parsing and embed preservation", () => {
  it("decodes line ranges and percent-encoded paths while preserving embed URLs", () => {
    expect(parseFileUriForCopy("file:///home/dev/foo.ts#L10-L20")).toBe("/home/dev/foo.ts:10-20");
    expect(parseFileUriForCopy("file:///home/dev/foo.ts#L42")).toBe("/home/dev/foo.ts:42");
    expect(parseFileUriForCopy("file:///home/dev/foo.ts#L10C3-L20C8")).toBe(
      "/home/dev/foo.ts:10-20",
    );
    expect(parseFileUriForCopy("file:///home/dev/my%20file.ts#L7")).toBe(
      "/home/dev/my file.ts:7",
    );
    expect(resolveMarkdownHref("file:///home/dev/foo.ts#L10-L20", true)).toBe(
      `/__tunn_file?uri=${encodeURIComponent("file:///home/dev/foo.ts#L10-L20")}`,
    );
    expect(resolveMarkdownHref("file:///home/dev/foo.ts#L10-L20", false)).toBeUndefined();
  });
});

describe("Composer Tab suggestion acceptance", () => {
  const base = {
    key: "Tab",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isIme: false,
    showSuggestion: true,
    cleanSuggestion: "Run the full test suite",
    hasDraft: false,
    menuOpen: false,
    modelPickerVisible: false,
  };

  it("accepts suggestion on plain Tab when draft is empty and menus are closed", () => {
    expect(shouldAcceptSuggestionOnTab(base)).toBe(true);
  });

  it("does not intercept Tab when SlashMenu or ModelPicker is open, draft is non-empty, or modifiers/IME are active", () => {
    expect(shouldAcceptSuggestionOnTab({ ...base, menuOpen: true })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, modelPickerVisible: true })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, hasDraft: true })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, showSuggestion: false })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, cleanSuggestion: null })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, shiftKey: true })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, ctrlKey: true })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, metaKey: true })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, altKey: true })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, isIme: true })).toBe(false);
    expect(shouldAcceptSuggestionOnTab({ ...base, key: "Enter" })).toBe(false);
  });
});

describe("Alt+ArrowUp / Alt+ArrowDown grouped pane cycling", () => {
  const grouped = [
    ["work", [{ pane: { id: "p1" } }, { pane: { id: "p2" } }]],
    ["ops", [{ pane: { id: "p3" } }]],
  ] as const;

  it("flattens grouped panes in display order and wraps cleanly in both directions", () => {
    const ids = flattenGroupedPaneIds(grouped);
    expect(ids).toEqual(["p1", "p2", "p3"]);

    expect(cycleAdjacentPaneId(ids, "p1", 1)).toBe("p2");
    expect(cycleAdjacentPaneId(ids, "p2", 1)).toBe("p3");
    expect(cycleAdjacentPaneId(ids, "p3", 1)).toBe("p1");

    expect(cycleAdjacentPaneId(ids, "p1", -1)).toBe("p3");
    expect(cycleAdjacentPaneId(ids, "p3", -1)).toBe("p2");
    expect(cycleAdjacentPaneId(ids, null, 1)).toBe("p1");
    expect(cycleAdjacentPaneId(ids, null, -1)).toBe("p3");
  });

  it("returns null when fewer than two panes exist", () => {
    expect(cycleAdjacentPaneId([], null, 1)).toBeNull();
    expect(cycleAdjacentPaneId(["p1"], "p1", 1)).toBeNull();
    expect(cycleAdjacentPaneId(["p1"], "p1", -1)).toBeNull();
  });
});

describe("ToolRow copyable detail helper and CSS/HTML desktop contracts", () => {
  it("extracts copyable text from command, diff, args_preview, and output", () => {
    expect(getCopyableToolDetailText(undefined)).toBeNull();
    expect(getCopyableToolDetailText({})).toBeNull();
    expect(getCopyableToolDetailText({ command: "bun test" })).toBe("bun test");
    expect(getCopyableToolDetailText({ command: "bun test", output: "42 pass" })).toBe(
      "bun test\n\n42 pass",
    );
    expect(
      getCopyableToolDetailText({
        diff: "+const x = 1;",
        args_preview: "ignored when diff present",
      }),
    ).toBe("+const x = 1;");
    expect(getCopyableToolDetailText({ args_preview: '{"path":"a.ts"}' })).toBe(
      '{"path":"a.ts"}',
    );
  });

  it("uses --content-max-width: 1024px across all containers and includes inline SVG favicon", () => {
    const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");
    const html = readFileSync(join(import.meta.dir, "..", "web", "index.html"), "utf8");
    expect(css).toContain("--content-max-width: 1024px;");
    expect(css).not.toContain("780px");
    expect(css).toContain("max-width: min(82%, 720px);");
    expect(css).toContain("max-width: 480px;");
    expect(html).toContain('rel="icon" type="image/svg+xml" href="data:image/svg+xml,');
  });
});

describe("QuestionBar header middot alignment and short-viewport flex-shrink CSS contracts", () => {
  const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");

  it("keeps .question-topic shrinkable without flex-grow so .question-place and .question-countdown stay adjacent", () => {
    const topicBlock = css.match(/\.question-topic\s*\{[^}]+\}/)?.[0] ?? "";
    const placeBlock = css.match(/\.question-place\s*\{[^}]+\}/)?.[0] ?? "";
    const countdownBlock = css.match(/\.question-countdown\s*\{[^}]+\}/)?.[0] ?? "";
    const backBtnBlock = css.match(/\.question-back-btn\s*\{[^}]+\}/)?.[0] ?? "";

    expect(topicBlock).toContain("flex: 0 1 auto;");
    expect(topicBlock).not.toContain("flex: 1 1 auto;");
    expect(topicBlock).toContain("min-width: 0;");
    expect(topicBlock).toContain("overflow: hidden;");
    expect(topicBlock).toContain("text-overflow: ellipsis;");
    expect(topicBlock).toContain("white-space: nowrap;");

    expect(placeBlock).toContain("flex-shrink: 0;");
    expect(placeBlock).toContain("white-space: nowrap;");
    expect(countdownBlock).toContain("flex-shrink: 0;");
    expect(countdownBlock).toContain("white-space: nowrap;");
    expect(backBtnBlock).toContain("margin-left: auto;");
    expect(backBtnBlock).toContain("flex-shrink: 0;");
  });

  it("allows .question-dock and .question-card to shrink and scroll internally on short viewports", () => {
    const dockBlock = css.match(/\.question-dock\s*\{[^}]+\}/)?.[0] ?? "";
    const cardBlock = css.match(/\.question-card\s*\{[^}]+\}/)?.[0] ?? "";

    expect(dockBlock).toContain("flex: 0 1 auto;");
    expect(dockBlock).not.toContain("flex-shrink: 0;");
    expect(dockBlock).toContain("min-height: 0;");
    expect(dockBlock).toContain("max-height: min(65%, calc(var(--app-height, 100dvh) - 120px));");
    expect(dockBlock).toContain("display: flex;");
    expect(dockBlock).toContain("flex-direction: column;");

    expect(cardBlock).toContain("flex: 0 1 auto;");
    expect(cardBlock).toContain("min-height: 0;");
    expect(cardBlock).toContain("max-height: 100%;");
    expect(cardBlock).toContain("overflow-y: auto;");
  });

  it("renders .question-topic, .question-place, .question-countdown, and .question-back-btn in order inside .question-head", () => {
    const html = renderToStaticMarkup(
      React.createElement(QuestionBar, {
        question: {
          topic: "Deploy target",
          place: "Step 1 of 2",
          text: "Choose deployment environment",
          about: null,
          many: false,
          write: false,
          left: 95,
          back: "esc",
          options: [
            { id: "staging", label: "Staging", detail: null },
            { id: "prod", label: "Production", detail: null },
          ],
        },
        busy: false,
        onSelect: () => {},
        onBack: () => {},
      }),
    );

    const topicIdx = html.indexOf("<span class=\"question-topic\">Deploy target</span>");
    const placeIdx = html.indexOf("<span class=\"question-place\">· Step 1 of 2</span>");
    const countdownIdx = html.indexOf("class=\"question-countdown\"");
    const backIdx = html.indexOf("class=\"question-back-btn\"");

    expect(topicIdx).toBeGreaterThan(-1);
    expect(placeIdx).toBeGreaterThan(topicIdx);
    expect(countdownIdx).toBeGreaterThan(placeIdx);
    expect(backIdx).toBeGreaterThan(countdownIdx);
  });
});
