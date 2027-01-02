import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatService } from "../src/chat-service.ts";
import {
  MuxerClient,
  MuxerClientError,
  type MuxerClientLike,
  type MuxerCreateTabRequest,
  type MuxerTab,
} from "../src/muxer-client.ts";
import { startServer } from "../src/server.ts";
import type {
  ClosePaneResponse,
  CreatePaneResponse,
  HarnessInfo,
  PanesResponse,
  PaneSummary,
} from "../src/types.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { BoundedLruCache } from "../web/src/pane-cache.ts";
import { createPendingMessage } from "../web/src/pending-messages.ts";
import {
  canManageDesktopTabs,
  collectRecentDirectories,
  expandTildePath,
  filterOutPanePendingMessages,
  formatCloseConfirmCopy,
  formatTildePath,
  purgePaneImperativeState,
  requiresCloseConfirmation,
  resolveDefaultHarnessId,
  resolveNewPaneId,
  resolveSelectedHarnessId,
  resolvePostCloseTarget,
} from "../web/src/tab-lifecycle.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makePane(overrides: Partial<PaneSummary> & { id: string }): PaneSummary {
  return {
    title: overrides.id,
    app: "claude",
    workspace: "ws-1",
    workspace_label: "work",
    cwd: "/home/dev/project",
    cwd_label: "project",
    active: false,
    agent: { id: "claude", name: "Claude Code" },
    status: "idle",
    has_transcript: true,
    ...overrides,
  };
}

describe("MuxerClient tab lifecycle (T-626 daemon.sock contract)", () => {
  it("parses home & harnesses in listTabs(), sends createTab() POST and closeTab() DELETE with URL-encoded id", async () => {
    const dir = makeTempDir("tunn-chat-muxer-lifecycle-");
    const sockPath = join(dir, "daemon.sock");
    const createdPayloads: MuxerCreateTabRequest[] = [];
    const deletedPaths: string[] = [];

    const tabs: MuxerTab[] = [
      {
        id: "tab/1:alpha",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/home/dev/repo",
        cwd_label: "repo",
        active: true,
        status: { state: "idle" },
      },
    ];

    const server = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({
            muxer: "hc",
            home: "/home/dev",
            harnesses: [
              { id: "claude", label: "Claude Code" },
              { id: "antigravity", label: "Antigravity" },
              { id: "codex" },
              { id: "" },
            ],
            tabs,
          });
        }
        if (req.method === "POST" && url.pathname === "/ext/app/v1/muxer/tabs") {
          const body = (await req.json()) as MuxerCreateTabRequest;
          createdPayloads.push(body);
          if (body.workspace === "zellij-ws") {
            return Response.json({ id: "" });
          }
          return Response.json({ id: "t-new-1" });
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/ext/app/v1/muxer/tabs/")) {
          deletedPaths.push(url.pathname);
          if (url.pathname === "/ext/app/v1/muxer/tabs/missing") {
            return Response.json({ error: "tab not found" }, { status: 404 });
          }
          return Response.json({ ok: true, fallback_id: "t-fallback" });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    try {
      const client = new MuxerClient({ sockPath });

      const listed = await client.listTabs();
      expect(listed.muxer).toBe("hc");
      expect(listed.home).toBe("/home/dev");
      expect(listed.harnesses).toEqual([
        { id: "claude", label: "Claude Code" },
        { id: "antigravity", label: "Antigravity" },
        { id: "codex", label: "codex" },
      ]);

      const created = await client.createTab({
        cwd: "/home/dev/repo",
        workspace: "ws-1",
        harness: "antigravity",
        prompt: "Inspect build failure",
      });
      expect(created).toEqual({ id: "t-new-1" });
      expect(createdPayloads[0]).toEqual({
        cwd: "/home/dev/repo",
        workspace: "ws-1",
        harness: "antigravity",
        prompt: "Inspect build failure",
      });

      // Empty id (e.g. zellij) is valid
      const zellijCreated = await client.createTab({ workspace: "zellij-ws" });
      expect(zellijCreated).toEqual({ id: "" });

      // DELETE encodes special characters in tabId
      const closed = await client.closeTab("tab/1:alpha");
      expect(closed).toEqual({ ok: true, fallback_id: "t-fallback" });
      expect(deletedPaths).toEqual(["/ext/app/v1/muxer/tabs/tab%2F1%3Aalpha"]);

      await expect(client.closeTab("missing")).rejects.toMatchObject({
        kind: "not_found",
        status: 404,
      });
    } finally {
      server.stop(true);
    }
  });

  it("maps HTTP 405 and 501 from legacy daemon.sock to MuxerClientError(not_implemented)", async () => {
    const dir = makeTempDir("tunn-chat-muxer-legacy-");
    const sockPath = join(dir, "daemon.sock");

    const server = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "tmux", tabs: [] });
        }
        if (req.method === "POST" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ error: "method not allowed" }, { status: 405 });
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/ext/app/v1/muxer/tabs/")) {
          return Response.json({ error: "not implemented" }, { status: 501 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    try {
      const client = new MuxerClient({ sockPath });
      const listed = await client.listTabs();
      expect(listed.home).toBeUndefined();
      expect(listed.harnesses).toBeUndefined();

      let err405: unknown = null;
      try {
        await client.createTab({ harness: "claude" });
      } catch (e) {
        err405 = e;
      }
      expect(err405).toBeInstanceOf(MuxerClientError);
      expect(err405).toMatchObject({ kind: "not_implemented", status: 405 });

      let err501: unknown = null;
      try {
        await client.closeTab("t1");
      } catch (e) {
        err501 = e;
      }
      expect(err501).toBeInstanceOf(MuxerClientError);
      expect(err501).toMatchObject({ kind: "not_implemented", status: 501 });
    } finally {
      server.stop(true);
    }
  });
});

describe("ChatService & HTTP Server tab lifecycle endpoints", () => {
  it("exposes home, harnesses, can_manage_tabs on GET /api/panes and handles POST /api/panes & DELETE /api/panes/:id", async () => {
    const dir = makeTempDir("tunn-chat-srv-lifecycle-");
    const sockPath = join(dir, "daemon.sock");
    const createdReqs: MuxerCreateTabRequest[] = [];
    let tabs: MuxerTab[] = [
      {
        id: "t1",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "main",
        cwd: "/home/dev/repo-a",
        cwd_label: "repo-a",
        active: true,
        status: { state: "idle" },
      },
      {
        id: "t2/special",
        title: "codex",
        app: "codex",
        workspace: "ws-1",
        workspace_label: "main",
        cwd: "/home/dev/repo-b",
        cwd_label: "repo-b",
        active: false,
        status: { state: "working" },
      },
    ];

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({
            muxer: "hc",
            home: "/home/dev",
            harnesses: [
              { id: "claude", label: "Claude Code" },
              { id: "antigravity", label: "Antigravity" },
              { id: "codex", label: "Codex" },
            ],
            tabs,
          });
        }
        if (req.method === "POST" && url.pathname === "/ext/app/v1/muxer/tabs") {
          const body = (await req.json()) as MuxerCreateTabRequest;
          createdReqs.push(body);
          const id = body.cwd === "/home/dev/zellij" ? "" : `t-created-${createdReqs.length}`;
          if (id) {
            tabs = [
              ...tabs,
              {
                id,
                title: body.harness || "zsh",
                app: body.harness || "",
                workspace: body.workspace || "ws-1",
                workspace_label: "main",
                cwd: body.cwd || "/home/dev",
                cwd_label: "created",
                active: true,
                status: { state: "idle" },
              },
            ];
          }
          return Response.json({ id });
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/ext/app/v1/muxer/tabs/")) {
          const targetId = decodeURIComponent(url.pathname.slice("/ext/app/v1/muxer/tabs/".length));
          const exists = tabs.some((t) => t.id === targetId);
          if (!exists) {
            return Response.json({ error: "tab not found" }, { status: 404 });
          }
          tabs = tabs.filter((t) => t.id !== targetId);
          return Response.json({ ok: true, fallback_id: tabs[0]?.id ?? "" });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const srv = startServer({ port: 0, sockPath });

    try {
      // GET /api/panes forwards T-626 metadata & can_manage_tabs: true
      const panesRes = await fetch(`${srv.url}/api/panes`);
      expect(panesRes.status).toBe(200);
      const panesBody = (await panesRes.json()) as PanesResponse;
      expect(panesBody.sock_connected).toBe(true);
      expect(panesBody.home).toBe("/home/dev");
      expect(panesBody.harnesses).toEqual([
        { id: "claude", label: "Claude Code" },
        { id: "antigravity", label: "Antigravity" },
        { id: "codex", label: "Codex" },
      ]);
      expect(panesBody.can_manage_tabs).toBe(true);

      // Method checks on /api/panes and /api/panes/:id
      const putPanes = await fetch(`${srv.url}/api/panes`, { method: "PUT" });
      expect(putPanes.status).toBe(405);
      expect(putPanes.headers.get("allow")).toBe("GET, POST");

      const getPaneItem = await fetch(`${srv.url}/api/panes/t1`, { method: "GET" });
      expect(getPaneItem.status).toBe(405);
      expect(getPaneItem.headers.get("allow")).toBe("DELETE");

      // POST /api/panes rejects missing, empty, or whitespace-only harness without calling muxer.createTab
      for (const invalidPayload of [
        {},
        { cwd: "/home/dev/repo-a" },
        { cwd: "/home/dev/repo-a", harness: "" },
        { cwd: "/home/dev/repo-a", harness: "   \t  " },
        { cwd: "/home/dev/repo-a", harness: "", prompt: "run tests" },
      ]) {
        const badRes = await fetch(`${srv.url}/api/panes`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(invalidPayload),
        });
        expect(badRes.status).toBe(400);
        const errBody = (await badRes.json()) as { error?: string };
        expect(errBody.error).toBe("Selecting an agent harness is required");
      }
      expect(createdReqs).toHaveLength(0);

      // POST /api/panes rejects non-string fields
      const badTypeRes = await fetch(`${srv.url}/api/panes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ harness: 123 }),
      });
      expect(badTypeRes.status).toBe(400);

      // POST /api/panes creates tab and returns id + pane summary
      const createRes = await fetch(`${srv.url}/api/panes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: "/home/dev/repo-a",
          workspace: "ws-1",
          harness: "antigravity",
          prompt: "Ship feature",
        }),
      });
      expect(createRes.status).toBe(200);
      const createBody = (await createRes.json()) as CreatePaneResponse;
      expect(createBody.id).toBe("t-created-1");
      expect(createBody.pane?.id).toBe("t-created-1");
      expect(createdReqs[0]).toEqual({
        cwd: "/home/dev/repo-a",
        workspace: "ws-1",
        harness: "antigravity",
        prompt: "Ship feature",
      });

      // POST /api/panes handles empty id (zellij)
      const zellijRes = await fetch(`${srv.url}/api/panes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: "/home/dev/zellij", harness: "claude" }),
      });
      expect(zellijRes.status).toBe(200);
      expect((await zellijRes.json()) as CreatePaneResponse).toEqual({ id: "" });
      expect(createdReqs[1]).toEqual({
        cwd: "/home/dev/zellij",
        harness: "claude",
      });

      // DELETE /api/panes/:id decodes id and returns { ok: true, fallback_id }
      const delRes = await fetch(
        `${srv.url}/api/panes/${encodeURIComponent("t2/special")}`,
        { method: "DELETE" },
      );
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as ClosePaneResponse;
      expect(delBody).toEqual({ ok: true, fallback_id: "t1" });

      // DELETE missing tab -> 404
      const delMissing = await fetch(`${srv.url}/api/panes/nonexistent`, { method: "DELETE" });
      expect(delMissing.status).toBe(404);
    } finally {
      srv.stop();
      fakeDaemon.stop(true);
    }
  });

  it("degrades gracefully on legacy daemon (can_manage_tabs: false and 501 on POST/DELETE)", async () => {
    const dir = makeTempDir("tunn-chat-srv-legacy-");
    const sockPath = join(dir, "daemon.sock");

    const legacyDaemon = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({
            muxer: "tmux",
            tabs: [
              {
                id: "t1",
                title: "claude",
                app: "claude",
                workspace: "ws-1",
                workspace_label: "dev",
                cwd: "/home/dev/app",
                cwd_label: "app",
                active: true,
              },
            ],
          });
        }
        if (req.method === "POST" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ error: "method not allowed" }, { status: 405 });
        }
        if (req.method === "DELETE" && url.pathname.startsWith("/ext/app/v1/muxer/tabs/")) {
          return Response.json({ error: "not implemented" }, { status: 501 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const srv = startServer({ port: 0, sockPath });

    try {
      const panesRes = await fetch(`${srv.url}/api/panes`);
      const panesBody = (await panesRes.json()) as PanesResponse;
      expect(panesBody.sock_connected).toBe(true);
      expect(panesBody.can_manage_tabs).toBe(false);
      expect(panesBody.home).toBeUndefined();
      expect(panesBody.harnesses).toBeUndefined();

      const createRes = await fetch(`${srv.url}/api/panes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ harness: "claude" }),
      });
      expect(createRes.status).toBe(501);

      const closeRes = await fetch(`${srv.url}/api/panes/t1`, { method: "DELETE" });
      expect(closeRes.status).toBe(501);
    } finally {
      srv.stop();
      legacyDaemon.stop(true);
    }
  });

  it("clears per-tab caches (including commandsCache) in ChatService.closePane()", async () => {
    let commandCalls = 0;
    const fakeAgent: Agent = {
      id: "claude",
      name: "Claude Code",
      commands: async () => {
        commandCalls += 1;
        return [{ name: "status", about: "Show status" }];
      },
    };
    const tabs: MuxerTab[] = [
      {
        id: "t1",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "main",
        cwd: "/tmp/demo",
        cwd_label: "demo",
        active: true,
        foreground: { pid: 42, name: "claude", argv: ["claude"], cwd: "/tmp/demo" },
      },
    ];
    const muxer: MuxerClientLike = {
      sockPath: "/tmp/fake.sock",
      async listTabs() {
        return { muxer: "hc", home: "/home/dev", harnesses: [], tabs };
      },
      async getScreen(tabId) {
        return { id: tabId, ansi: true, screen: "" };
      },
      async sendInput() {
        return { ok: true };
      },
      async closeTab() {
        return { ok: true, fallback_id: "t2" };
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({
        info: { id: "claude", name: "Claude Code" },
        agent: fakeAgent,
      }),
    });

    // Populate commands cache for t1
    await service.listCommands("t1");
    await service.listCommands("t1");
    expect(commandCalls).toBe(1);

    // Close t1 -> clears commandsCache for t1
    const closed = await service.closePane("t1");
    expect(closed).toEqual({ ok: true, fallback_id: "t2" });

    // Next listCommands call for t1 (if tab id is ever reused) hits agent.commands again
    await service.listCommands("t1");
    expect(commandCalls).toBe(2);
  });

  it("flips can_manage_tabs to false after a 501 create/close on a partially capable daemon", async () => {
    let daemonOnline = true;
    let createSupported = false;
    const muxer: MuxerClientLike = {
      sockPath: "/tmp/partial.sock",
      async listTabs() {
        if (!daemonOnline) {
          throw new MuxerClientError("offline", "offline", "/tmp/partial.sock");
        }
        return {
          muxer: "hc",
          home: "/home/dev",
          harnesses: [{ id: "claude", label: "Claude Code" }],
          tabs: [],
        };
      },
      async getScreen(tabId) {
        return { id: tabId, ansi: true, screen: "" };
      },
      async sendInput() {
        return { ok: true };
      },
      async createTab() {
        if (!createSupported) {
          throw new MuxerClientError("not_implemented", "not implemented", "/tmp/partial.sock", 501);
        }
        return { id: "t-ok" };
      },
      async closeTab() {
        return { ok: true, fallback_id: "" };
      },
    };

    const service = new ChatService(muxer);
    expect((await service.listPanes()).can_manage_tabs).toBe(true);
    await expect(service.createPane({ harness: "claude" })).rejects.toMatchObject({ status: 501 });
    expect((await service.listPanes()).can_manage_tabs).toBe(false);

    // Reconnecting after daemon restart resets unsupported flag
    daemonOnline = false;
    expect((await service.listPanes()).sock_connected).toBe(false);
    daemonOnline = true;
    createSupported = true;
    expect((await service.listPanes()).can_manage_tabs).toBe(true);
  });

  it("ChatService.createPane rejects missing/empty/whitespace harness with 400 without calling muxer.createTab while listPanes keeps existing plain shells readable", async () => {
    let createCalls = 0;
    const muxer: MuxerClientLike = {
      sockPath: "/tmp/no-plain-shell.sock",
      async listTabs() {
        return {
          muxer: "tmux",
          home: "/home/dev",
          harnesses: [{ id: "claude", label: "Claude Code" }],
          tabs: [
            {
              id: "t-shell",
              title: "zsh",
              app: "",
              workspace: "ws-1",
              workspace_label: "dev",
              cwd: "/home/dev/app",
              cwd_label: "app",
              active: true,
              foreground: { pid: 102, name: "zsh", argv: ["-zsh"] },
              status: { state: "idle" },
            },
          ],
        };
      },
      async getScreen(tabId) {
        return { id: tabId, ansi: true, screen: "$ " };
      },
      async sendInput() {
        return { ok: true };
      },
      async createTab() {
        createCalls += 1;
        return { id: "t-new" };
      },
    };

    const service = new ChatService(muxer);

    for (const req of [{}, { cwd: "/home/dev/app" }, { harness: "" }, { harness: "   " }]) {
      await expect(service.createPane(req)).rejects.toMatchObject({
        status: 400,
        message: "Selecting an agent harness is required",
      });
    }
    expect(createCalls).toBe(0);

    // Existing plain-shell tabs remain safely listed read-only
    const listed = await service.listPanes();
    expect(listed.panes).toHaveLength(1);
    expect(listed.panes[0]?.id).toBe("t-shell");
    expect(listed.panes[0]?.agent).toBeNull();
  });
});

describe("Frontend tab-lifecycle pure helpers", () => {
  it("gates tab management strictly to desktop + connected + supported panesState", () => {
    const supportedState: PanesResponse = {
      sock_connected: true,
      muxer: "hc",
      home: "/home/dev",
      harnesses: [{ id: "claude", label: "Claude Code" }],
      can_manage_tabs: true,
      panes: [],
    };
    expect(canManageDesktopTabs({ embed: false, panesState: supportedState, unsupported: false })).toBe(true);
    expect(canManageDesktopTabs({ embed: true, panesState: supportedState, unsupported: false })).toBe(false);
    expect(canManageDesktopTabs({ embed: false, panesState: supportedState, unsupported: true })).toBe(false);
    expect(
      canManageDesktopTabs({
        embed: false,
        panesState: { ...supportedState, sock_connected: false },
        unsupported: false,
      }),
    ).toBe(false);
    expect(
      canManageDesktopTabs({
        embed: false,
        panesState: { ...supportedState, can_manage_tabs: false },
        unsupported: false,
      }),
    ).toBe(false);
    expect(canManageDesktopTabs({ embed: false, panesState: null, unsupported: false })).toBe(false);
  });

  it("formats and expands tilde paths and deduplicates recent directories with active pane first", () => {
    expect(formatTildePath("/home/dev", "/home/dev")).toBe("~");
    expect(formatTildePath("/home/dev/projects/chat", "/home/dev")).toBe("~/projects/chat");
    expect(formatTildePath("/home/developer/app", "/home/dev")).toBe("/home/developer/app");
    expect(formatTildePath("/var/log", "/home/dev")).toBe("/var/log");

    expect(expandTildePath("~", "/home/dev")).toBe("/home/dev");
    expect(expandTildePath("~/projects/chat", "/home/dev/")).toBe("/home/dev/projects/chat");
    expect(expandTildePath("/opt/work", "/home/dev")).toBe("/opt/work");
    expect(expandTildePath("~/projects/chat", undefined)).toBe("~/projects/chat");

    const panes: PaneSummary[] = [
      makePane({ id: "p1", cwd: "/home/dev/repo-a/" }),
      makePane({ id: "p2", cwd: "/home/dev/repo-b" }),
      makePane({ id: "p3", cwd: "/home/dev/repo-a" }),
      makePane({ id: "p4", cwd: "/opt/shared" }),
      makePane({ id: "p5", cwd: "   " }),
    ];

    expect(collectRecentDirectories(panes, "/home/dev", "p2")).toEqual([
      { cwd: "/home/dev/repo-b", label: "~/repo-b" },
      { cwd: "/home/dev/repo-a", label: "~/repo-a" },
      { cwd: "/opt/shared", label: "/opt/shared" },
    ]);
  });

  it("resolves default harness matching active agent (including agy <-> antigravity alias)", () => {
    const harnesses: HarnessInfo[] = [
      { id: "claude", label: "Claude Code" },
      { id: "antigravity", label: "Antigravity" },
      { id: "codex", label: "Codex" },
    ];

    expect(
      resolveDefaultHarnessId(
        harnesses,
        makePane({ id: "p1", agent: { id: "agy", name: "Antigravity" } }),
      ),
    ).toBe("antigravity");

    expect(
      resolveDefaultHarnessId(
        harnesses,
        makePane({ id: "p2", agent: { id: "codex", name: "Codex" } }),
      ),
    ).toBe("codex");

    expect(
      resolveDefaultHarnessId(harnesses, makePane({ id: "p3", agent: null })),
    ).toBe("claude");

    expect(resolveDefaultHarnessId([], null)).toBe("");

    // resolveSelectedHarnessId keeps valid selection and falls back cleanly when harnesses change
    expect(
      resolveSelectedHarnessId(
        "codex",
        harnesses,
        makePane({ id: "p1", agent: { id: "agy", name: "Antigravity" } }),
      ),
    ).toBe("codex");
    expect(
      resolveSelectedHarnessId(
        "",
        harnesses,
        makePane({ id: "p1", agent: { id: "agy", name: "Antigravity" } }),
      ),
    ).toBe("antigravity");
    expect(
      resolveSelectedHarnessId(
        "removed-harness",
        harnesses,
        makePane({ id: "p2", agent: { id: "codex", name: "Codex" } }),
      ),
    ).toBe("codex");
    expect(resolveSelectedHarnessId("codex", [], null)).toBe("");
  });

  it("requires confirmation for every pane status", () => {
    expect(requiresCloseConfirmation("working")).toBe(true);
    expect(requiresCloseConfirmation("blocked")).toBe(true);
    expect(requiresCloseConfirmation("idle")).toBe(true);
    expect(requiresCloseConfirmation("done")).toBe(true);
    expect(requiresCloseConfirmation("error")).toBe(true);
    expect(requiresCloseConfirmation("unknown" as PaneSummary["status"])).toBe(true);
  });

  it("formats status-accurate inline close confirmation copy", () => {
    expect(formatCloseConfirmCopy("blocked")).toEqual({
      prompt: "Waiting for input — close tab?",
      confirmLabel: "Close anyway",
    });
    expect(formatCloseConfirmCopy("working")).toEqual({
      prompt: "Agent is working — close tab?",
      confirmLabel: "Close anyway",
    });
    expect(formatCloseConfirmCopy("idle")).toEqual({
      prompt: "Close this tab?",
      confirmLabel: "Close",
    });
    expect(formatCloseConfirmCopy("done")).toEqual({
      prompt: "Close this tab?",
      confirmLabel: "Close",
    });
    expect(formatCloseConfirmCopy("error")).toEqual({
      prompt: "Close this tab?",
      confirmLabel: "Close",
    });
    expect(formatCloseConfirmCopy("unknown" as PaneSummary["status"])).toEqual({
      prompt: "Close this tab?",
      confirmLabel: "Close",
    });
  });

  it("resolves post-close navigation (fallback_id -> adjacent -> active/first -> clear)", () => {
    const p1 = makePane({ id: "p1" });
    const p2 = makePane({ id: "p2" });
    const p3 = makePane({ id: "p3" });

    // Closing inactive pane keeps active pane
    expect(
      resolvePostCloseTarget({
        closedPaneId: "p2",
        activePaneId: "p1",
        fallbackId: "p3",
        previousOrderedIds: ["p1", "p2", "p3"],
        nextPanes: [p1, p3],
      }),
    ).toEqual({ action: "keep" });

    // Closing active pane honors valid fallback_id
    expect(
      resolvePostCloseTarget({
        closedPaneId: "p2",
        activePaneId: "p2",
        fallbackId: "p1",
        previousOrderedIds: ["p1", "p2", "p3"],
        nextPanes: [p1, p3],
      }),
    ).toEqual({ action: "select", paneId: "p1" });

    // Without valid fallback_id, picks next adjacent pane
    expect(
      resolvePostCloseTarget({
        closedPaneId: "p2",
        activePaneId: "p2",
        fallbackId: "gone",
        previousOrderedIds: ["p1", "p2", "p3"],
        nextPanes: [p1, p3],
      }),
    ).toEqual({ action: "select", paneId: "p3" });

    // Closing last item in order falls back to previous adjacent pane
    expect(
      resolvePostCloseTarget({
        closedPaneId: "p3",
        activePaneId: "p3",
        fallbackId: "",
        previousOrderedIds: ["p1", "p2", "p3"],
        nextPanes: [p1, p2],
      }),
    ).toEqual({ action: "select", paneId: "p2" });

    // Closing the final remaining pane clears to empty root
    expect(
      resolvePostCloseTarget({
        closedPaneId: "p1",
        activePaneId: "p1",
        fallbackId: "",
        previousOrderedIds: ["p1"],
        nextPanes: [],
      }),
    ).toEqual({ action: "clear" });
  });

  it("resolves created pane id directly or by diffing previous panes for empty zellij id", () => {
    const p1 = makePane({ id: "p1" });
    const p2 = makePane({ id: "p2", active: true });
    expect(
      resolveNewPaneId({
        createdId: "p9",
        previousPaneIds: new Set(["p1"]),
        nextPanes: [p1, p2],
      }),
    ).toBe("p9");

    expect(
      resolveNewPaneId({
        createdId: "",
        previousPaneIds: new Set(["p1"]),
        nextPanes: [p1, p2],
      }),
    ).toBe("p2");

    expect(
      resolveNewPaneId({
        createdId: "",
        previousPaneIds: new Set(["p1"]),
        nextPanes: [p1],
      }),
    ).toBeNull();
  });

  it("purges all imperative caches, storage, and pending messages for a closed pane without affecting siblings", () => {
    const draftsMemory = new Map<string, string>([
      ["p1", "draft one"],
      ["p2", "draft two"],
    ]);
    const removedStorageKeys: string[] = [];
    const storage = {
      removeItem(key: string) {
        removedStorageKeys.push(key);
      },
    };
    const chatCache = new BoundedLruCache<string, string>(8);
    chatCache.set("p1", "chat-1");
    chatCache.set("p2", "chat-2");

    const commandsCache = new BoundedLruCache<string, string[]>(8);
    commandsCache.set("p1:claude", ["a"]);
    commandsCache.set("p1:", ["b"]);
    commandsCache.set("p2:codex", ["c"]);

    const modelsCache = new BoundedLruCache<string, string>(8);
    modelsCache.set("p1:claude", "m1");
    modelsCache.set("p2:codex", "m2");

    purgePaneImperativeState("p1", {
      draftsMemory,
      storage,
      draftStoragePrefix: "tunn-chat-draft:",
      chatCache,
      commandsCache,
      modelsCache,
    });

    expect(draftsMemory.has("p1")).toBe(false);
    expect(draftsMemory.get("p2")).toBe("draft two");
    expect(removedStorageKeys).toEqual(["tunn-chat-draft:p1"]);
    expect(chatCache.has("p1")).toBe(false);
    expect(chatCache.peek("p2")).toBe("chat-2");
    expect([...commandsCache.keys()]).toEqual(["p2:codex"]);
    expect([...modelsCache.keys()]).toEqual(["p2:codex"]);

    const m1 = createPendingMessage("p1", "hello", [], 100);
    const m2 = createPendingMessage("p2", "world", [], 200);
    const remaining = filterOutPanePendingMessages([m1, m2], "p1");
    expect(remaining.map((m) => m.paneId)).toEqual(["p2"]);
  });
});
