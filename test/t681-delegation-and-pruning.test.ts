import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatService, readAgyQueuedMessages } from "../src/chat-service.ts";
import type { MuxerClientLike, MuxerTab } from "../src/muxer-client.ts";
import type { ChatEntry } from "../src/types.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { EntryPictures } from "../web/src/EntryPictures.tsx";
import { FilesRow } from "../web/src/FilesRow.tsx";
import * as Icons from "../web/src/Icons.tsx";
import { FilePathLink, LinkCwdProvider } from "../web/src/LinkedText.tsx";
import * as LeftOpen from "../web/src/ovis/left-open.ts";
import * as OvisTurns from "../web/src/ovis-turns.ts";
import { TimelineList } from "../web/src/Timeline.tsx";
import { ToolRow } from "../web/src/ToolRow.tsx";

const ROOT = join(import.meta.dir, "..");
const readSrc = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("T-681 Deliverable 1: EntryPictures and file chip delegation", () => {
  it("renders EntryPictures as clickable <a target=\"_blank\"> in BOTH Desktop and ?embed=1", () => {
    for (const embed of [false, true]) {
      const html = renderToStaticMarkup(
        React.createElement(EntryPictures, {
          paneId: "p1",
          conversation: "conv-1",
          entryId: "e-img",
          count: 2,
          embed,
        }),
      );
      expect(html).toContain('target="_blank"');
      expect(html).toContain('rel="noopener noreferrer"');
      expect(html).toContain('class="entry-picture-frame"');
      expect(html).toContain('title="Open full image"');
      expect(html).toContain('href="/api/panes/p1/chat/e-img/0?conversation=conv-1"');
      expect(html).toContain('href="/api/panes/p1/chat/e-img/1?conversation=conv-1"');
      expect(html).not.toContain('<div class="entry-picture-frame">');
    }
  });

  it("delegates FilesRow paths to /__tunn_file in ?embed=1, FileLinkChip on Desktop, and <span> fallback when unresolvable", () => {
    const entry: Extract<ChatEntry, { type: "files" }> = {
      type: "files",
      id: "f-1",
      at: 1_000,
      changed: ["/work/repo/src/app.ts", "src/relative.ts", "\\\\server\\share\\blocked.ts"],
      added: ["/work/repo/src/app.ts"],
      lines: [{ added: 10, removed: 2 }, { added: 3, removed: 0 }, null],
    };

    const embedHtml = renderToStaticMarkup(
      React.createElement(FilesRow, { entry, cwd: "/work/repo", embed: true }),
    );
    expect(embedHtml).toContain(
      `href="/__tunn_file?uri=${encodeURIComponent("file:///work/repo/src/app.ts")}"`,
    );
    expect(embedHtml).toContain(
      `href="/__tunn_file?uri=${encodeURIComponent("file:///work/repo/src/relative.ts")}"`,
    );
    expect(embedHtml).toContain('target="_blank"');
    expect(embedHtml).toContain('rel="noopener noreferrer"');
    expect(embedHtml).not.toContain("md-file-link");
    // Unresolvable UNC path falls back cleanly to plain <span>
    expect(embedHtml).toContain(
      '<span class="file-tag-path" title="\\\\server\\share\\blocked.ts">\\\\server\\share\\blocked.ts</span>',
    );

    const desktopHtml = renderToStaticMarkup(
      React.createElement(FilesRow, { entry, cwd: "/work/repo", embed: false }),
    );
    expect(desktopHtml).toContain('class="md-file-link file-tag-path"');
    expect(desktopHtml).toContain('data-file-path="/work/repo/src/app.ts"');
    expect(desktopHtml).toContain('data-file-path="/work/repo/src/relative.ts"');
    expect(desktopHtml).not.toContain("/__tunn_file");
    expect(desktopHtml).toContain(
      '<span class="file-tag-path" title="\\\\server\\share\\blocked.ts">\\\\server\\share\\blocked.ts</span>',
    );
  });

  it("delegates UserMessage msg-user-files and ToolRow tool-body-path in ?embed=1 and Desktop", () => {
    const entries: ChatEntry[] = [
      {
        type: "user",
        id: "u-1",
        at: 1_000,
        text: "Check attached file",
        files: ["/work/repo/docs/spec.md", "notes.txt"],
      },
    ];

    const embedTimeline = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries,
        status: "idle",
        cwd: "/work/repo",
        paneId: "p1",
        embed: true,
      }),
    );
    expect(embedTimeline).toContain(
      `href="/__tunn_file?uri=${encodeURIComponent("file:///work/repo/docs/spec.md")}"`,
    );
    expect(embedTimeline).toContain(
      `href="/__tunn_file?uri=${encodeURIComponent("file:///work/repo/notes.txt")}"`,
    );

    const desktopTimeline = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries,
        status: "idle",
        cwd: "/work/repo",
        paneId: "p1",
        embed: false,
      }),
    );
    expect(desktopTimeline).toContain('data-file-path="/work/repo/docs/spec.md"');
    expect(desktopTimeline).toContain('data-file-path="/work/repo/notes.txt"');

    const toolEntry: Extract<ChatEntry, { type: "tool" }> = {
      type: "tool",
      id: "t-1",
      at: 2_000,
      name: "Read",
      summary: "src/index.ts",
      ok: true,
      detail: true,
      tool_detail: {
        path: "/work/repo/src/index.ts",
        output: "export const ok = true;",
      },
    };

    const embedTool = renderToStaticMarkup(
      React.createElement(ToolRow, {
        entry: toolEntry,
        cwd: "/work/repo",
        paneId: "p1",
        embed: true,
        defaultOpen: true,
      }),
    );
    expect(embedTool).toContain(
      `href="/__tunn_file?uri=${encodeURIComponent("file:///work/repo/src/index.ts")}"`,
    );

    const desktopTool = renderToStaticMarkup(
      React.createElement(ToolRow, {
        entry: toolEntry,
        cwd: "/work/repo",
        paneId: "p1",
        embed: false,
        defaultOpen: true,
      }),
    );
    expect(desktopTool).toContain('data-file-path="/work/repo/src/index.ts"');
    expect(desktopTool).toContain('class="md-file-link tool-body-path-link"');
  });

  it("falls back to plain <span> in FilePathLink for relative paths without cwd in embed or invalid schemes", () => {
    const relNoCwdEmbed = renderToStaticMarkup(
      React.createElement(
        LinkCwdProvider,
        { cwd: null },
        React.createElement(FilePathLink, { rawPath: "src/app.ts", embed: true }, "src/app.ts"),
      ),
    );
    expect(relNoCwdEmbed).toBe('<span title="src/app.ts">src/app.ts</span>');

    const jsScheme = renderToStaticMarkup(
      React.createElement(
        FilePathLink,
        { rawPath: "javascript:alert(1)", cwd: "/work/repo", embed: true },
        "bad",
      ),
    );
    expect(jsScheme).toBe('<span title="javascript:alert(1)">bad</span>');
  });
});

describe("T-681 Deliverables 2 & 3: Dead UI/code/CSS pruning and KEEP-list verification", () => {
  it("pruned inverted Composer internal drag-and-drop while keeping Desktop <main> drag-and-drop", () => {
    const composerSrc = readSrc("web/src/Composer.tsx");
    const appSrc = readSrc("web/src/App.tsx");

    expect(composerSrc).not.toContain("dropManagedExternally");
    expect(composerSrc).not.toContain("dragDepthRef");
    expect(composerSrc).not.toContain("handleDragEnter");
    expect(composerSrc).not.toContain("hasDraggedFiles");
    expect(composerSrc).toContain("externalDragging");

    expect(appSrc).not.toContain("dropManagedExternally");
    expect(appSrc).toContain("externalDragging={!route.embed && mainDragging && !mainDropDisabled}");
    expect(appSrc).toContain("onDrop={route.embed ? undefined : handleMainDrop}");
  });

  it("fixes ?embed=1 no-pane copy, wires handleDismissDraftConflict, simplifies handleRequestClosePane, and removes unused icons", () => {
    const appSrc = readSrc("web/src/App.tsx");
    expect(appSrc).toContain('"Select a tab to view its conversation."');
    expect(appSrc).toMatch(/handleDismissDraftConflict[\s\S]*?resolveDismissDraftConflict\(/);
    const closeHandler = appSrc.match(/const handleRequestClosePane = useCallback\([\s\S]*?\n  \);/)?.[0] ?? "";
    expect(closeHandler).toContain("setConfirmClosePaneId(pane.id);");
    expect(closeHandler).not.toContain("handleConfirmClosePane");

    expect("MonitorIcon" in Icons).toBe(false);
    expect("WorkflowIcon" in Icons).toBe(false);
  });

  it("prunes dead left-open.ts side effects, dead ovis-turns.ts helpers, dead normalizeAgyDialogHints shim, and dead pre-T-650/T-671 CSS", () => {
    expect(Object.keys(LeftOpen)).toEqual(["Grows"]);
    const leftOpenSrc = readSrc("web/src/ovis/left-open.ts");
    expect(leftOpenSrc).not.toContain("sessionStorage");
    expect(leftOpenSrc).not.toContain("addEventListener");

    expect(Object.keys(OvisTurns)).toEqual(["stabilizeWorkBlockKeys"]);

    const chatServiceSrc = readSrc("src/chat-service.ts");
    expect(chatServiceSrc).not.toContain("normalizeAgyDialogHints");
    expect(chatServiceSrc).not.toContain("#hasAnyTranscript");
    expect(typeof readAgyQueuedMessages).toBe("function");

    const css = readSrc("web/src/styles.css");
    expect(css).not.toContain(".tasks-list");
    expect(css).not.toContain(".plan-list");
    expect(css).not.toContain(".pages-list");
    expect(css).not.toContain(".shell.embed .subagent-modal-backdrop");
    expect(css).not.toContain(".shell.embed .subagent-modal");
    expect(css).not.toContain(".shell.embed .subagent-modal-body");
    expect(css).not.toContain(".shell:not(.embed) .going-popover");
    expect(css).not.toContain(".shell:not(.embed) .pages-popover");
    // Live portaled overlay selectors remain intact
    expect(css).toContain('.subagent-modal[data-embed="true"]');
    expect(css).toContain('.going-popover:not([data-embed="true"])');
    expect(css).toContain('.pages-popover:not([data-embed="true"])');
  });

  it("preserves all CRITICAL KEEP-list Flutter contracts", () => {
    const composerSrc = readSrc("web/src/Composer.tsx");
    const appSrc = readSrc("web/src/App.tsx");
    const goingSrc = readSrc("web/src/Going.tsx");
    const questionSrc = readSrc("web/src/QuestionBar.tsx");

    expect(composerSrc).toContain("/__tunn_tabs");
    expect(composerSrc).toContain('type="file"');
    expect(appSrc).toContain("RefreshPill");
    expect(appSrc).toContain("syncViewportHeight");
    expect(appSrc).toContain("blurFocusedComposerInput");
    expect(goingSrc).toContain("export function PagesPopover");
    expect(questionSrc).toContain("unreadable");
  });
});

describe("T-681 Deliverable 4: ChatService.listPanes() avoids uncached disk scans", () => {
  it("never invokes agent.records.of() during listPanes() and derives has_transcript from cache", async () => {
    let ofCalls = 0;
    const recordPath = "/tmp/fake-transcript.jsonl";

    const fakeAgent: Agent = {
      id: "claude",
      name: "Claude",
      records: {
        of: async () => {
          ofCalls += 1;
          return [recordPath];
        },
        own: async () => recordPath,
        read: async () => ({
          entries: [{ type: "user", text: "hi", files: [], at: 1_000 }],
          before: null,
          after: "1",
          shown: [],
        }),
        mark: async () => "m1",
        detail: async () => null,
        about: async () => null,
      },
      status: () => ({ state: "idle" }),
    } as unknown as Agent;

    const tab: MuxerTab = {
      id: "t-scan",
      title: "claude",
      app: "claude",
      workspace: "ws-1",
      workspace_label: "repo",
      cwd: "/work/repo",
      cwd_label: "repo",
      active: true,
      status: { state: "idle" },
      foreground: { pid: 1234, name: "claude", argv: ["claude"], cwd: "/work/repo" },
    };

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/fake.sock",
      listTabs: async () => ({ muxer: "tmux", tabs: [tab] }),
      getScreen: async () => ({ id: tab.id, screen: "", ansi: false }),
      sendInput: async () => ({ ok: true }),
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "claude", name: "Claude" }, agent: fakeAgent }),
    });

    // Cold listPanes(): zero disk scans, has_transcript is false
    const cold = await service.listPanes();
    expect(ofCalls).toBe(0);
    expect(cold.panes[0]?.has_transcript).toBe(false);

    // Repeat listPanes() poll: still zero disk scans
    const cold2 = await service.listPanes();
    expect(ofCalls).toBe(0);
    expect(cold2.panes[0]?.has_transcript).toBe(false);

    // Opening pane chat populates cache
    const chat = await service.getPaneChat("t-scan");
    expect(chat.from).toBe("record");
    const callsAfterChat = ofCalls;

    // Warm listPanes(): zero extra disk scans, has_transcript is now true
    const warm = await service.listPanes();
    expect(ofCalls).toBe(callsAfterChat);
    expect(warm.panes[0]?.has_transcript).toBe(true);
  });
});
