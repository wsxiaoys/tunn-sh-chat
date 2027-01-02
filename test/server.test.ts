import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { MuxerInputRequest, MuxerTab } from "../src/muxer-client.ts";
import { ChatService, MAX_UPLOAD_BYTES } from "../src/chat-service.ts";
import { createParser } from "eventsource-parser";
import {
  createPaneWatcherHub,
  HTML_CACHE_CONTROL,
  IMMUTABLE_ASSET_CACHE_CONTROL,
  SSE_KEEPALIVE_MS,
  SSE_RETRY_MS,
  startServer,
  staticAssetCacheControl,
  UNHASHED_ASSET_CACHE_CONTROL,
} from "../src/server.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import type { ChatResponse } from "../src/types.ts";
import { projectOf } from "../vendor/ovis/packages/agents/claude/projects.ts";

const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setTempEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("HTTP & SSE Server", () => {
  it("serves /api/health, /api/panes, /api/panes/:id/{chat,events,send,action}, and SPA fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-chat-srv-"));
    cleanupDirs.push(dir);
    const sockPath = join(dir, "daemon.sock");
    const claudeHome = join(dir, "claude-home");
    const repoDir = join(dir, "demo-repo");
    mkdirSync(repoDir, { recursive: true });
    setTempEnv("CLAUDE_CONFIG_DIR", claudeHome);

    const projectDir = join(claudeHome, "projects", projectOf(repoDir));
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "33333333-3333-3333-3333-333333333333.jsonl"),
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          timestamp: "2027-01-01T05:00:00.000Z",
          cwd: repoDir,
          message: { role: "user", content: "Ping from HTTP server test" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          timestamp: "2027-01-01T05:00:02.000Z",
          cwd: repoDir,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Pong from assistant." }],
          },
        }),
      ].join("\n") + "\n",
    );

    const inputs: MuxerInputRequest[] = [];
    let screenRequests = 0;
    const tabs: MuxerTab[] = [
      {
        id: "t15g",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "workstation-a",
        cwd: repoDir,
        cwd_label: "demo-repo",
        active: true,
        status: { state: "idle" },
        foreground: { pid: 888, name: "claude", argv: ["claude"], cwd: repoDir },
      },
      {
        id: "t-shell",
        title: "zsh",
        app: "",
        workspace: "ws-1",
        workspace_label: "workstation-a",
        cwd: repoDir,
        cwd_label: "demo-repo",
        active: false,
        status: { state: "idle" },
        foreground: { pid: 889, name: "zsh", argv: ["-zsh"], cwd: repoDir },
      },
    ];

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "fake-mux", tabs });
        }
        if (url.pathname === "/ext/app/v1/muxer/tabs/t15g/screen") {
          screenRequests++;
          return Response.json({
            id: "t15g",
            ansi: true,
            screen: "Pong from assistant.\n────────────────────\n❯ \n────────────────────",
          });
        }
        if (
          (url.pathname === "/ext/app/v1/muxer/tabs/t15g/input" ||
            url.pathname === "/ext/app/v1/muxer/tabs/t-shell/input") &&
          req.method === "POST"
        ) {
          inputs.push((await req.json()) as MuxerInputRequest);
          return Response.json({ ok: true });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const srv = startServer({ port: 0, sockPath, ssePollMs: 120 });

    try {
      // Health
      const healthRes = await fetch(`${srv.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; sock_connected: boolean; muxer: string };
      expect(health.ok).toBe(true);
      expect(health.sock_connected).toBe(true);
      expect(health.muxer).toBe("fake-mux");

      // Wrong method returns 405
      const badMethod = await fetch(`${srv.url}/api/health`, { method: "POST" });
      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get("allow")).toBe("GET");

      // Panes list does not poll screen or disk-scan uncached transcripts
      const panesRes = await fetch(`${srv.url}/api/panes`);
      expect(panesRes.status).toBe(200);
      const panes = (await panesRes.json()) as { panes: Array<{ id: string; has_transcript: boolean }> };
      expect(panes.panes).toHaveLength(2);
      expect(panes.panes[0]?.has_transcript).toBe(false);
      expect(screenRequests).toBe(0);

      // Pane chat warms transcript cache
      const chatRes = await fetch(`${srv.url}/api/panes/t15g/chat`);
      expect(chatRes.status).toBe(200);
      const chat = (await chatRes.json()) as { from: string; entries: Array<{ type: string; text?: string }> };
      expect(chat.from).toBe("record");
      expect(chat.entries.some((e) => e.type === "text" && e.text === "Pong from assistant.")).toBe(true);

      const panesAfterRes = await fetch(`${srv.url}/api/panes`);
      expect(panesAfterRes.status).toBe(200);
      const panesAfter = (await panesAfterRes.json()) as { panes: Array<{ id: string; has_transcript: boolean }> };
      expect(panesAfter.panes[0]?.has_transcript).toBe(true);

      // Helper subagent endpoints (?helper= and /tasks/:taskId/chat)
      const subDir = join(projectDir, "33333333-3333-3333-3333-333333333333", "subagents");
      mkdirSync(subDir, { recursive: true });
      writeFileSync(
        join(subDir, "agent-sub_1.jsonl"),
        [
          JSON.stringify({
            type: "user",
            uuid: "su1",
            isSidechain: true,
            timestamp: "2027-01-01T05:00:05.000Z",
            cwd: repoDir,
            message: { role: "user", content: "Helper task prompt" },
          }),
          JSON.stringify({
            type: "assistant",
            uuid: "sa1",
            isSidechain: true,
            timestamp: "2027-01-01T05:00:06.000Z",
            cwd: repoDir,
            message: {
              role: "assistant",
              model: "claude-haiku-4-5",
              content: [{ type: "text", text: "Helper reply text." }],
            },
          }),
        ].join("\n") + "\n",
      );

      const helperQueryRes = await fetch(`${srv.url}/api/panes/t15g/chat?helper=sub_1`);
      expect(helperQueryRes.status).toBe(200);
      const helperQueryJson = (await helperQueryRes.json()) as { helper: string; entries: Array<{ type: string; text?: string }> };
      expect(helperQueryJson.helper).toBe("sub_1");
      expect(helperQueryJson.entries.some((e) => e.type === "text" && e.text === "Helper reply text.")).toBe(true);

      const helperRestRes = await fetch(`${srv.url}/api/panes/t15g/tasks/sub_1/chat`);
      expect(helperRestRes.status).toBe(200);
      const helperRestJson = (await helperRestRes.json()) as { helper: string };
      expect(helperRestJson.helper).toBe("sub_1");

      const helperMissingRes = await fetch(`${srv.url}/api/panes/t15g/chat?helper=missing_99`);
      expect(helperMissingRes.status).toBe(404);

      const helperEmptyRes = await fetch(`${srv.url}/api/panes/t15g/chat?helper=`);
      expect(helperEmptyRes.status).toBe(400);

      const helperBadMethod = await fetch(`${srv.url}/api/panes/t15g/tasks/sub_1/chat`, { method: "POST" });
      expect(helperBadMethod.status).toBe(405);

      // GET /api/panes/:id/commands returns slash commands; POST -> 405; unknown -> 404
      const cmdsRes = await fetch(`${srv.url}/api/panes/t15g/commands`);
      expect(cmdsRes.status).toBe(200);
      const cmdsJson = (await cmdsRes.json()) as { commands: Array<{ name: string; about: string }> };
      expect(cmdsJson.commands.some((c) => c.name === "compact")).toBe(true);

      const cmdsBadMethod = await fetch(`${srv.url}/api/panes/t15g/commands`, { method: "POST" });
      expect(cmdsBadMethod.status).toBe(405);
      expect(cmdsBadMethod.headers.get("allow")).toBe("GET");

      const cmdsMissing = await fetch(`${srv.url}/api/panes/unknown/commands`);
      expect(cmdsMissing.status).toBe(404);

      // Unknown pane returns 404
      const missingRes = await fetch(`${srv.url}/api/panes/unknown/chat`);
      expect(missingRes.status).toBe(404);

      // Send message
      const sendRes = await fetch(`${srv.url}/api/panes/t15g/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Run checks" }),
      });
      expect(sendRes.status).toBe(200);
      expect(inputs.at(-1)).toEqual({ text: "Run checks", submit: true });

      // Empty message rejected
      const emptySend = await fetch(`${srv.url}/api/panes/t15g/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "   " }),
      });
      expect(emptySend.status).toBe(400);

      // Action (interrupt uses Escape for Claude Code, Ctrl-C fallback for plain shell)
      const interruptRes = await fetch(`${srv.url}/api/panes/t15g/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ interrupt: true }),
      });
      expect(interruptRes.status).toBe(200);
      expect(inputs.at(-1)).toEqual({ keys: ["Escape"] });

      const shellInterruptRes = await fetch(`${srv.url}/api/panes/t-shell/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ interrupt: true }),
      });
      expect(shellInterruptRes.status).toBe(200);
      expect(inputs.at(-1)).toEqual({ interrupt: true });

      const keyRes = await fetch(`${srv.url}/api/panes/t15g/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keys: ["enter"] }),
      });
      expect(keyRes.status).toBe(200);
      expect(inputs.at(-1)).toEqual({ keys: ["Enter"] });

      const badKeyRes = await fetch(`${srv.url}/api/panes/t15g/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keys: ["NotAKey"] }),
      });
      expect(badKeyRes.status).toBe(400);

      // SSE emits retry directive before initial chat event and stops polling when disconnected
      expect(SSE_RETRY_MS).toBe(500);
      expect(SSE_KEEPALIVE_MS).toBe(15_000);
      const ac = new AbortController();
      const sseRes = await fetch(`${srv.url}/api/panes/t15g/events`, { signal: ac.signal });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseText = "";
      while (!sseText.includes("event: chat")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        sseText += decoder.decode(chunk.value, { stream: true });
      }
      expect(sseText.startsWith(`retry: ${SSE_RETRY_MS}\n\n`)).toBe(true);
      const retryIdx = sseText.indexOf(`retry: ${SSE_RETRY_MS}\n\n`);
      const chatIdx = sseText.indexOf("event: chat");
      expect(retryIdx).toBe(0);
      expect(chatIdx).toBeGreaterThan(retryIdx);
      expect(sseText).toContain("Pong from assistant.");

      const parsedRetries: number[] = [];
      const parsedEvents: Array<{ event?: string; data: string }> = [];
      const parser = createParser({
        onRetry(ms) {
          parsedRetries.push(ms);
        },
        onEvent(evt) {
          parsedEvents.push({ event: evt.event, data: evt.data });
        },
      });
      parser.feed(sseText);
      expect(parsedRetries).toEqual([SSE_RETRY_MS]);
      expect(parsedEvents.some((e) => e.event === "chat" && e.data.includes("Pong from assistant."))).toBe(true);

      ac.abort();
      await reader.cancel().catch(() => {});

      // SSE also emits retry directive before initial structured error event (e.g. 404 unknown pane)
      const errAc = new AbortController();
      const errSseRes = await fetch(`${srv.url}/api/panes/unknown/events`, { signal: errAc.signal });
      expect(errSseRes.status).toBe(200);
      const errReader = errSseRes.body!.getReader();
      const errDecoder = new TextDecoder();
      let errSseText = "";
      while (!errSseText.includes("event: error")) {
        const chunk = await errReader.read();
        if (chunk.done) break;
        errSseText += errDecoder.decode(chunk.value, { stream: true });
      }
      expect(errSseText.startsWith(`retry: ${SSE_RETRY_MS}\n\n`)).toBe(true);
      expect(errSseText.indexOf("event: error")).toBeGreaterThan(0);
      expect(errSseText).toContain("\"status\":404");
      errAc.abort();
      await errReader.cancel().catch(() => {});

      const countAfterDisconnect = screenRequests;
      await Bun.sleep(280);
      expect(screenRequests).toBeLessThanOrEqual(countAfterDisconnect + 1);

      // SPA fallback on /pane/:id
      const spaRes = await fetch(`${srv.url}/pane/t15g?embed=1`);
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get("content-type")).toContain("text/html");
      expect(spaRes.headers.get("cache-control")).toBe(HTML_CACHE_CONTROL);
      const html = await spaRes.text();
      expect(html).toContain("<div id=\"root\">");
    } finally {
      srv.stop();
      fakeDaemon.stop(true);
    }
  });

  it("handles offline daemon.sock gracefully on /api/health and /api/panes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-chat-off-"));
    cleanupDirs.push(dir);
    const srv = startServer({ port: 0, sockPath: join(dir, "absent.sock") });
    try {
      const h = (await (await fetch(`${srv.url}/api/health`)).json()) as {
        ok: boolean;
        sock_connected: boolean;
      };
      expect(h.ok).toBe(true);
      expect(h.sock_connected).toBe(false);

      const p = (await (await fetch(`${srv.url}/api/panes`)).json()) as {
        sock_connected: boolean;
        panes: unknown[];
      };
      expect(p.sock_connected).toBe(false);
      expect(p.panes).toEqual([]);

      const cmdsOffRes = await fetch(`${srv.url}/api/panes/t1/commands`);
      expect(cmdsOffRes.status).toBe(503);

      const modelsOffRes = await fetch(`${srv.url}/api/panes/t1/models`);
      expect(modelsOffRes.status).toBe(503);

      const modelPostOffRes = await fetch(`${srv.url}/api/panes/t1/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.4" }),
      });
      expect(modelPostOffRes.status).toBe(503);

      const uploadOffRes = await fetch(`${srv.url}/api/panes/t1/upload?name=test.png`, {
        method: "POST",
        body: new Uint8Array([1, 2, 3]),
      });
      expect(uploadOffRes.status).toBe(503);
    } finally {
      srv.stop();
    }
  });

  it("tears down PaneWatcher and stops polling when SSE enqueue throws or signal is already aborted", async () => {
    let calls = 0;
    let messageText = "initial";
    const makeChat = (): ChatResponse => ({
      pane: {
        id: "p1",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "workstation-a",
        cwd: "/tmp/demo",
        cwd_label: "demo",
        active: true,
        agent: { id: "claude", name: "Claude" },
        status: "idle",
        has_transcript: true,
      },
      from: "record",
      conversation: "conv-1",
      fresh: true,
      before: null,
      after: null,
      entries: [{ type: "text", id: "e1", at: 1, text: messageText }],
      question: null,
      updated_at: Date.now(),
    });

    const hub = createPaneWatcherHub(
      {
        async getPaneChat() {
          calls++;
          return makeChat();
        },
      },
      30,
    );

    try {
      // 1. Already-aborted signal at subscription start: closes sink, creates no watcher, makes 0 polls
      let abortedClosed = false;
      hub.attachSubscriber(
        "p1",
        {
          enqueue() {
            throw new Error("should not enqueue when already aborted");
          },
          close() {
            abortedClosed = true;
          },
        },
        AbortSignal.abort(),
      );
      expect(abortedClosed).toBe(true);
      expect(hub.activeWatcherCount()).toBe(0);
      await Bun.sleep(90);
      expect(calls).toBe(0);

      // 2. Enqueue error immediately on retry directive: closes sink synchronously without creating watcher or polling
      const acRetry = new AbortController();
      let closedOnRetryError = false;
      hub.attachSubscriber(
        "p1",
        {
          enqueue() {
            throw new TypeError("Controller is already closed");
          },
          close() {
            closedOnRetryError = true;
          },
        },
        acRetry.signal,
      );
      expect(closedOnRetryError).toBe(true);
      expect(hub.activeWatcherCount()).toBe(0);
      await Bun.sleep(90);
      expect(calls).toBe(0);

      // 3. Enqueue succeeds on retry directive, then throws on initial snapshot: cleans up subscriber & stops polling
      const ac1 = new AbortController();
      let initialChunks: string[] = [];
      let closedOnInitialError = false;
      hub.attachSubscriber(
        "p1",
        {
          enqueue(chunk) {
            const text = new TextDecoder().decode(chunk);
            initialChunks.push(text);
            if (initialChunks.length > 1) {
              throw new TypeError("Controller is already closed");
            }
          },
          close() {
            closedOnInitialError = true;
          },
        },
        ac1.signal,
      );
      expect(initialChunks).toEqual([`retry: ${SSE_RETRY_MS}\n\n`]);
      expect(hub.activeWatcherCount()).toBe(1);
      await Bun.sleep(20);
      expect(closedOnInitialError).toBe(true);
      expect(hub.activeWatcherCount()).toBe(0);
      const callsAfterInitialError = calls;
      expect(callsAfterInitialError).toBe(1);
      await Bun.sleep(100);
      expect(calls).toBe(callsAfterInitialError);

      // 4. Enqueue succeeds on retry + initial snapshot, then throws on a subsequent poll broadcast: cleans up watcher & stops polling
      const ac2 = new AbortController();
      const pollChunks: string[] = [];
      let closedOnPollError = false;
      hub.attachSubscriber(
        "p1",
        {
          enqueue(chunk) {
            pollChunks.push(new TextDecoder().decode(chunk));
            if (pollChunks.length > 2) {
              throw new TypeError("Broken pipe");
            }
          },
          close() {
            closedOnPollError = true;
          },
        },
        ac2.signal,
      );
      await Bun.sleep(20);
      expect(pollChunks).toHaveLength(2);
      expect(pollChunks[0]).toBe(`retry: ${SSE_RETRY_MS}\n\n`);
      expect(pollChunks[1]).toContain("event: chat\n");
      expect(hub.activeWatcherCount()).toBe(1);

      messageText = "updated reply";
      await Bun.sleep(70);
      expect(pollChunks).toHaveLength(3);
      expect(closedOnPollError).toBe(true);
      expect(hub.activeWatcherCount()).toBe(0);

      const callsAfterPollError = calls;
      await Bun.sleep(100);
      expect(calls).toBe(callsAfterPollError);
    } finally {
      hub.stopAll();
    }
  });

  it("serves GET /api/panes/:id/models and POST /api/panes/:id/model with 200, 400, 404, 405, and 409", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-chat-models-srv-"));
    cleanupDirs.push(dir);
    const sockPath = join(dir, "daemon.sock");

    const mockModels = [
      { id: "gemini-4-neon", name: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"], usual: "high" },
      { id: "gemini-4-carbon", name: "Gemini Carbon", efforts: ["low", "medium", "high"], usual: "medium" },
    ];

    let screen = "Gemini Neon · high";
    const tabs: MuxerTab[] = [
      {
        id: "m1",
        title: "agy",
        app: "agy",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: dir,
        cwd_label: "demo",
        active: true,
        status: { state: "idle" },
        foreground: { pid: 301, name: "agy", argv: ["agy"], cwd: dir },
      },
      {
        id: "m-busy",
        title: "agy",
        app: "agy",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: dir,
        cwd_label: "demo",
        active: false,
        status: { state: "working" },
        foreground: { pid: 302, name: "agy", argv: ["agy"], cwd: dir },
      },
    ];

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "fake-mux", tabs });
        }
        if (url.pathname === "/ext/app/v1/muxer/tabs/m1/screen") {
          return Response.json({ id: "m1", ansi: true, screen });
        }
        if (url.pathname === "/ext/app/v1/muxer/tabs/m-busy/screen") {
          return Response.json({ id: "m-busy", ansi: true, screen: "" });
        }
        if (url.pathname === "/ext/app/v1/muxer/tabs/m1/input" && req.method === "POST") {
          const body = (await req.json()) as MuxerInputRequest;
          if (body.text?.includes("/effort xhigh")) {
            screen = "⎿ Effort set to xhigh\nGemini Neon · xhigh";
          }
          return Response.json({ ok: true });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const stubAgent: Agent = {
      id: "agy",
      name: "Antigravity",
      runs: (scr) =>
        scr.includes("xhigh")
          ? { model: { id: "gemini-4-neon", name: "Gemini Neon" }, effort: "xhigh" }
          : { model: { id: "gemini-4-neon", name: "Gemini Neon" }, effort: "high" },
      models: {
        list: async () => mockModels,
        keeps: true,
        change: (to) =>
          "effort" in to
            ? { words: `/effort ${to.effort}`, done: new RegExp(`Effort set to ${to.effort}`) }
            : { words: `/model ${to.model}`, done: new RegExp(`Model set to ${to.model}`) },
      },
    };

    const { MuxerClient } = await import("../src/muxer-client.ts");
    const service = new ChatService(new MuxerClient({ sockPath }), {
      modelPollMs: 5,
      modelPollMax: 5,
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgent }),
    });

    const srv = startServer({ port: 0, service });
    try {
      // GET /models -> 200
      const listRes = await fetch(`${srv.url}/api/panes/m1/models`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { supported: boolean; keeps?: boolean; models: unknown[] };
      expect(listJson.supported).toBe(true);
      expect(listJson.keeps).toBe(true);
      expect(listJson.models).toHaveLength(2);

      // POST /models -> 405
      const badListMethod = await fetch(`${srv.url}/api/panes/m1/models`, { method: "POST" });
      expect(badListMethod.status).toBe(405);
      expect(badListMethod.headers.get("allow")).toBe("GET");

      // GET /models on unknown pane -> 404
      const missingList = await fetch(`${srv.url}/api/panes/nope/models`);
      expect(missingList.status).toBe(404);

      // GET /model -> 405
      const badPostMethod = await fetch(`${srv.url}/api/panes/m1/model`);
      expect(badPostMethod.status).toBe(405);
      expect(badPostMethod.headers.get("allow")).toBe("POST");

      // POST /model invalid body -> 400
      const emptyBody = await fetch(`${srv.url}/api/panes/m1/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(emptyBody.status).toBe(400);

      // POST /model unknown pane -> 404
      const missingPost = await fetch(`${srv.url}/api/panes/nope/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ effort: "xhigh" }),
      });
      expect(missingPost.status).toBe(404);

      // POST /model busy pane -> 409
      const busyPost = await fetch(`${srv.url}/api/panes/m-busy/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ effort: "xhigh" }),
      });
      expect(busyPost.status).toBe(409);

      // POST /model valid effort -> 200 with confirmed runs
      const okPost = await fetch(`${srv.url}/api/panes/m1/model`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ effort: "xhigh" }),
      });
      expect(okPost.status).toBe(200);
      const okJson = (await okPost.json()) as { ok: boolean; confirmed: boolean; runs?: { effort?: string } };
      expect(okJson.ok).toBe(true);
      expect(okJson.confirmed).toBe(true);
      expect(okJson.runs?.effort).toBe("xhigh");
    } finally {
      srv.stop();
      fakeDaemon.stop(true);
    }
  });

  it("serves POST /api/panes/:id/upload with safe paths, permissions, agent.names formatting, and 400/404/405/413 checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-chat-upload-srv-"));
    cleanupDirs.push(dir);
    const sockPath = join(dir, "daemon.sock");
    const uploadRoot = join(dir, "uploads");

    const tabs: MuxerTab[] = [
      {
        id: "u-claude",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: dir,
        cwd_label: "demo",
        active: true,
        status: { state: "idle" },
        foreground: { pid: 401, name: "claude", argv: ["claude"], cwd: dir },
      },
      {
        id: "u-custom",
        title: "custom",
        app: "custom",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: dir,
        cwd_label: "demo",
        active: false,
        status: { state: "idle" },
        foreground: { pid: 402, name: "custom", argv: ["custom"], cwd: dir },
      },
    ];

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "fake-mux", tabs });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const customAgent: Agent = {
      id: "custom",
      name: "Custom",
      names: (p) => `FILE:${p}`,
    };

    const { MuxerClient } = await import("../src/muxer-client.ts");
    const fixedNow = new Date(2027, 0, 5, 9, 8, 7);
    const expectedDatedDir = join(uploadRoot, "2027-01-05");
    const service = new ChatService(new MuxerClient({ sockPath }), {
      uploadRootDir: uploadRoot,
      now: () => fixedNow,
      resolveAgent: (tab) =>
        tab.id === "u-custom"
          ? { info: { id: "custom", name: "Custom" }, agent: customAgent }
          : { info: { id: "claude", name: "Claude Code" }, agent: undefined },
    });

    const srv = startServer({ port: 0, service });
    try {
      // Wrong method -> 405
      const badMethod = await fetch(`${srv.url}/api/panes/u-claude/upload?name=a.png`);
      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get("allow")).toBe("POST");

      // Empty body -> 400
      const emptyRes = await fetch(`${srv.url}/api/panes/u-claude/upload?name=a.png`, {
        method: "POST",
        body: new Uint8Array(0),
      });
      expect(emptyRes.status).toBe(400);

      // Missing pane -> 404
      const missingRes = await fetch(`${srv.url}/api/panes/missing-pane/upload?name=a.png`, {
        method: "POST",
        body: new Uint8Array([1, 2, 3, 4]),
      });
      expect(missingRes.status).toBe(404);

      // Oversize body (> 20 MiB) -> 413
      const oversizeRes = await fetch(`${srv.url}/api/panes/u-claude/upload?name=big.bin`, {
        method: "POST",
        body: new Uint8Array(MAX_UPLOAD_BYTES + 1),
      });
      expect(oversizeRes.status).toBe(413);

      // Valid upload using fallback behindAt formatting (including space quoting)
      const payload = new TextEncoder().encode("PNG-FAKE-BYTES");
      const okRes = await fetch(
        `${srv.url}/api/panes/u-claude/upload?name=${encodeURIComponent("my screenshot.png")}`,
        {
          method: "POST",
          body: payload,
        },
      );
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as {
        path: string;
        name: string;
        reference: string;
        size: number;
      };
      expect(okJson.name).toBe("my screenshot.png");
      expect(okJson.size).toBe(payload.byteLength);
      expect(okJson.path).toBe(join(expectedDatedDir, "my screenshot.png"));
      expect(okJson.reference).toBe(`@"${okJson.path}"`);
      expect(readFileSync(okJson.path)).toEqual(Buffer.from(payload));
      expect(statSync(okJson.path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(okJson.path)).mode & 0o777).toBe(0o700);

      // Second upload with same name resolves collision with -HHMMSS suffix preserving extension
      const dupPayload = new TextEncoder().encode("SECOND-PNG");
      const dupRes = await fetch(
        `${srv.url}/api/panes/u-claude/upload?name=${encodeURIComponent("my screenshot.png")}`,
        {
          method: "POST",
          body: dupPayload,
        },
      );
      expect(dupRes.status).toBe(200);
      const dupJson = (await dupRes.json()) as { path: string; name: string };
      expect(dupJson.name).toBe("my screenshot-090807.png");
      expect(dupJson.path).toBe(join(expectedDatedDir, "my screenshot-090807.png"));
      expect(readFileSync(dupJson.path)).toEqual(Buffer.from(dupPayload));
      expect(readFileSync(okJson.path)).toEqual(Buffer.from(payload));

      // Agent-specific names() formatter
      const customRes = await fetch(`${srv.url}/api/panes/u-custom/upload?name=spec.txt`, {
        method: "POST",
        body: "hello",
      });
      expect(customRes.status).toBe(200);
      const customJson = (await customRes.json()) as { path: string; reference: string };
      expect(customJson.path).toBe(join(expectedDatedDir, "spec.txt"));
      expect(customJson.reference).toBe(`FILE:${customJson.path}`);

      // Path traversal filenames are neutralized strictly inside dated upload directory
      const traversalRes = await fetch(
        `${srv.url}/api/panes/u-claude/upload?name=${encodeURIComponent("../../etc/passwd")}`,
        {
          method: "POST",
          body: "safe-content",
        },
      );
      expect(traversalRes.status).toBe(200);
      const traversalJson = (await traversalRes.json()) as { path: string; name: string };
      expect(traversalJson.name).toBe("passwd");
      expect(traversalJson.path).toBe(join(expectedDatedDir, "passwd"));
      expect(traversalJson.path.startsWith(expectedDatedDir + "/")).toBe(true);
      expect(traversalJson.path).not.toContain("..");

      const dotDotRes = await fetch(
        `${srv.url}/api/panes/u-claude/upload?name=${encodeURIComponent("../..")}`,
        {
          method: "POST",
          body: "safe-dotdot",
        },
      );
      expect(dotDotRes.status).toBe(200);
      const dotDotJson = (await dotDotRes.json()) as { path: string; name: string };
      expect(dotDotJson.name).toBe("attachment");
      expect(dotDotJson.path).toBe(join(expectedDatedDir, "attachment"));
      expect(dotDotJson.path.startsWith(expectedDatedDir + "/")).toBe(true);
    } finally {
      srv.stop();
      fakeDaemon.stop(true);
    }
  });

  it("rejects chunked ReadableStream oversize upload with 413 when Content-Length is omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-chat-upload-stream-"));
    cleanupDirs.push(dir);
    const sockPath = join(dir, "daemon.sock");
    const uploadRoot = join(dir, "uploads");

    const tabs: MuxerTab[] = [
      {
        id: "u-stream",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: dir,
        cwd_label: "demo",
        active: true,
        status: { state: "idle" },
        foreground: { pid: 405, name: "claude", argv: ["claude"], cwd: dir },
      },
    ];

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "fake-mux", tabs });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const { MuxerClient } = await import("../src/muxer-client.ts");
    const service = new ChatService(new MuxerClient({ sockPath }), {
      uploadRootDir: uploadRoot,
    });
    const srv = startServer({ port: 0, service });

    try {
      const chunkSize = 1024 * 1024;
      const chunk = new Uint8Array(chunkSize);
      const totalChunks = Math.ceil(MAX_UPLOAD_BYTES / chunkSize) + 2;
      let emitted = 0;

      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (emitted >= totalChunks) {
            controller.close();
            return;
          }
          emitted++;
          controller.enqueue(chunk);
        },
      });

      const req = new Request(`${srv.url}/api/panes/u-stream/upload?name=streamed.bin`, {
        method: "POST",
        body: stream,
      });
      expect(req.headers.get("content-length")).toBeNull();

      const res = await fetch(req);
      expect(res.status).toBe(413);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toContain("limit");
      expect(existsSync(uploadRoot)).toBe(false);
    } finally {
      srv.stop();
      fakeDaemon.stop(true);
    }
  });

  it("sets Cache-Control headers for index.html, SPA fallback, hashed JS/CSS, and unhashed assets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-chat-cache-"));
    cleanupDirs.push(dir);
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });

    writeFileSync(
      join(distDir, "index.html"),
      '<!doctype html><html><head><link rel="stylesheet" href="/app.0123456789.css" /></head><body><div id="root"></div><script type="module" src="/app.abcdef0123.js"></script></body></html>',
    );
    writeFileSync(join(distDir, "app.abcdef0123.js"), "console.log('hashed');");
    writeFileSync(join(distDir, "app.0123456789.css"), "body{margin:0}");
    writeFileSync(join(distDir, "chunk.DEADBEEF.js"), "export const x = 1;");
    writeFileSync(join(distDir, "app.js"), "console.log('unhashed');");
    writeFileSync(join(distDir, "app.css"), "body{color:inherit}");
    writeFileSync(join(distDir, "app.1234567.js"), "console.log('short-hash');");
    writeFileSync(join(distDir, "app.zzzzzzzz.js"), "console.log('non-hex');");
    writeFileSync(join(distDir, "favicon.ico"), "ico");

    const srv = startServer({
      port: 0,
      sockPath: join(dir, "absent.sock"),
      distDir,
    });

    try {
      // HTML entry / SPA fallback must never be served stale
      for (const route of ["/", "/pane/t15g", "/pane/t15g?embed=1", "/index.html"]) {
        const res = await fetch(`${srv.url}${route}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.get("cache-control")).toBe(HTML_CACHE_CONTROL);
      }

      // Content-hashed JS/CSS assets are cached immutably for 1 year
      for (const assetPath of ["/app.abcdef0123.js", "/app.0123456789.css", "/chunk.DEADBEEF.js"]) {
        const res = await fetch(`${srv.url}${assetPath}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
      }

      // Unhashed or non-matching static assets always revalidate with no-cache
      for (const assetPath of [
        "/app.js",
        "/app.css",
        "/app.1234567.js",
        "/app.zzzzzzzz.js",
        "/favicon.ico",
      ]) {
        const res = await fetch(`${srv.url}${assetPath}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe(UNHASHED_ASSET_CACHE_CONTROL);
      }

      // Helper edge cases
      expect(staticAssetCacheControl("/sub/index.html")).toBe(HTML_CACHE_CONTROL);
      expect(staticAssetCacheControl("/.deadbeef.js")).toBe(UNHASHED_ASSET_CACHE_CONTROL);
    } finally {
      srv.stop();
    }
  });
});
