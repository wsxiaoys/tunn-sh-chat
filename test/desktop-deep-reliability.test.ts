import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  foldAgyTranscriptOffsets,
  invalidateAgyFoldCache,
} from "../src/agy-dedup.ts";
import { ChatService, ChatServiceError } from "../src/chat-service.ts";
import { MuxerClient, type MuxerClientLike, type MuxerTab } from "../src/muxer-client.ts";
import {
  createPaneWatcherHub,
  startServer,
  type SseSink,
  type WatcherChatService,
} from "../src/server.ts";
import type { ChatResponse, PaneSummary } from "../src/types.ts";
import type { Agent, Written } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import {
  getPaneAttachments,
  type PaneAttachmentsMap,
  updatePaneAttachmentsMap,
} from "../web/src/Composer.tsx";
import { BoundedLruCache } from "../web/src/pane-cache.ts";
import { shouldStopSubagentPolling } from "../web/src/SubagentView.tsx";
import {
  purgePaneImperativeState,
  resolveNewPaneId,
  resolvePostCloseTarget,
  shouldIgnorePaneSseError,
} from "../web/src/tab-lifecycle.ts";

const agyAgent = agentOf("agy")!;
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

function makeChat(paneId: string, overrides: Partial<ChatResponse> = {}): ChatResponse {
  return {
    pane: makePane({ id: paneId }),
    from: "record",
    before: null,
    question: null,
    conversation: "conv-1",
    entries: [{ id: "1.0", type: "text", at: null, text: "hello" }],
    after: "100",
    fresh: true,
    updated_at: 1_700_000_000_000,
    ...overrides,
  };
}

function createCollectorSink(): {
  sink: SseSink;
  events: Array<{ event: string; data: string }>;
  closed: () => boolean;
} {
  const decoder = new TextDecoder();
  let buffer = "";
  let isClosed = false;
  const events: Array<{ event: string; data: string }> = [];

  const sink: SseSink = {
    enqueue(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        let event = "";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data = line.slice(6);
        }
        if (event) events.push({ event, data });
      }
    },
    close() {
      isClosed = true;
    },
  };

  return { sink, events, closed: () => isClosed };
}

describe("T-644 Fix 1: agy dedup trailing EOF line without newline", () => {
  it("includes short single-chunk and >64KB multi-chunk EOF lines without trailing newline in activeOffsets", async () => {
    const dir = makeTempDir("tunn-chat-agy-eof-");
    const shortPath = join(dir, "short.jsonl");

    const line0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2027-01-02T00:00:00Z",
      content: "<USER_REQUEST>Ship it</USER_REQUEST>",
    });
    const line1 = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2027-01-02T00:00:01Z",
      content: "Final message without trailing newline",
    });

    // Short single-chunk file with no trailing '\n'
    writeFileSync(shortPath, `${line0}\n${line1}`);
    const line1Offset = Buffer.byteLength(`${line0}\n`, "utf8");
    const foldedShort = await foldAgyTranscriptOffsets(shortPath);
    expect(foldedShort).not.toBeNull();
    expect([...foldedShort!.activeOffsets].sort((a, b) => a - b)).toEqual([0, line1Offset]);
    expect(foldedShort!.maxStepIndex).toBe(1);

    // >64KB multi-chunk trailing line with no trailing '\n'
    const longPath = join(dir, "long.jsonl");
    const bigPayload = "X".repeat(72 * 1024);
    const bigLine1 = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2027-01-02T00:00:02Z",
      content: bigPayload,
    });
    writeFileSync(longPath, `${line0}\n${bigLine1}`);
    const foldedLong = await foldAgyTranscriptOffsets(longPath);
    expect(foldedLong).not.toBeNull();
    expect([...foldedLong!.activeOffsets].sort((a, b) => a - b)).toEqual([0, line1Offset]);
    expect(foldedLong!.maxStepIndex).toBe(1);
  });

  it("folds duplicate and replacement step_index on trailing non-newline lines and ignores truncated JSON", async () => {
    const dir = makeTempDir("tunn-chat-agy-eof-dup-");
    const filePath = join(dir, "transcript_full.jsonl");

    const line0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2027-01-02T00:00:00Z",
      content: "<USER_REQUEST>Check dedup</USER_REQUEST>",
    });
    const line1 = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2027-01-02T00:00:01Z",
      content: "Original response",
    });
    const line1Replacement = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2027-01-02T00:00:02Z",
      content: "Replacement response without newline",
    });

    const line1Offset = Buffer.byteLength(`${line0}\n`, "utf8");
    const line2Offset = Buffer.byteLength(`${line0}\n${line1}\n`, "utf8");

    // Byte-identical duplicate on trailing non-newline line keeps first occurrence
    writeFileSync(filePath, `${line0}\n${line1}\n${line1}`);
    const foldedDup = await foldAgyTranscriptOffsets(filePath);
    expect(foldedDup).not.toBeNull();
    expect([...foldedDup!.activeOffsets].sort((a, b) => a - b)).toEqual([0, line1Offset]);
    expect(foldedDup!.hadNonMonotonicAfter(line2Offset)).toBe(true);

    // Replacement on trailing non-newline line pops earlier step_index=1 and keeps trailing offset
    writeFileSync(filePath, `${line0}\n${line1}\n${line1Replacement}`);
    invalidateAgyFoldCache(filePath);
    const foldedReplace = await foldAgyTranscriptOffsets(filePath);
    expect(foldedReplace).not.toBeNull();
    expect([...foldedReplace!.activeOffsets].sort((a, b) => a - b)).toEqual([0, line2Offset]);
    expect(foldedReplace!.hadNonMonotonicAfter(line2Offset)).toBe(true);

    // Truncated incomplete JSON at EOF without newline is safely ignored
    writeFileSync(filePath, `${line0}\n${line1}\n{"step_index":2,"type":"PLANNER`);
    invalidateAgyFoldCache(filePath);
    const foldedTruncated = await foldAgyTranscriptOffsets(filePath);
    expect(foldedTruncated).not.toBeNull();
    expect([...foldedTruncated!.activeOffsets].sort((a, b) => a - b)).toEqual([0, line1Offset]);
  });

  it("preserves the newest agy assistant entry in ChatService.getPaneChat when transcript lacks trailing newline", async () => {
    const dir = makeTempDir("tunn-chat-agy-eof-e2e-");
    const logDir = join(dir, "brain", "conv-eof", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const transcriptPath = join(logDir, "transcript_full.jsonl");

    const line0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2027-01-02T00:00:00Z",
      content: "<USER_REQUEST>Say hi</USER_REQUEST>",
    });
    const line1 = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2027-01-02T00:00:01Z",
      content: "Hello without newline at EOF",
    });
    const raw = `${line0}\n${line1}`;
    const line1Offset = Buffer.byteLength(`${line0}\n`, "utf8");
    const totalBytes = Buffer.byteLength(raw, "utf8");
    writeFileSync(transcriptPath, raw);

    const tab: MuxerTab = {
      id: "agy-eof",
      title: "agy",
      app: "agy",
      workspace: "ws-1",
      workspace_label: "work",
      cwd: dir,
      cwd_label: "demo",
      active: true,
      status: { state: "idle" },
      foreground: { pid: 1001, name: "agy", argv: ["agy"], cwd: dir },
    };
    const muxer: MuxerClientLike = {
      sockPath: "/tmp/eof.sock",
      async listTabs() {
        return { muxer: "fake", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: "> " };
      },
      async sendInput() {
        return { ok: true };
      },
    };
    const agyWithFixedRecord: Agent = {
      ...agyAgent,
      records: {
        ...agyAgent.records!,
        of: async () => [transcriptPath],
        own: async () => transcriptPath,
        read: async () => ({
          entries: [
            { id: "0.0", type: "user", at: 1_700_000_000_000, text: "Say hi", files: [] },
            {
              id: `${line1Offset}.0`,
              type: "text",
              at: 1_700_000_001_000,
              text: "Hello without newline at EOF",
            },
          ],
          shown: ["Hello without newline at EOF"],
          before: null,
          after: String(totalBytes),
        }),
      },
    };
    const service = new ChatService(muxer, {
      resolveAgent: () => ({
        info: { id: "agy", name: "Antigravity" },
        agent: agyWithFixedRecord,
      }),
    });

    const chat = await service.getPaneChat("agy-eof");
    const texts = chat.entries.filter((e) => e.type === "text");
    expect(texts).toHaveLength(1);
    expect(texts[0]?.id).toBe(`${line1Offset}.0`);
    expect(texts[0]?.text).toBe("Hello without newline at EOF");
  });
});

describe("T-644 Fix 2: SSE PaneWatcher dispose on DELETE and cleanup on 404", () => {
  it("DELETE /api/panes/:id disposes the active PaneWatcher without emitting a 404 SSE error", async () => {
    const dir = makeTempDir("tunn-chat-del-sse-");
    const sockPath = join(dir, "daemon.sock");
    let tabs: MuxerTab[] = [
      {
        id: "t-live",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: dir,
        cwd_label: "demo",
        active: true,
        status: { state: "idle" },
        foreground: { pid: 701, name: "claude", argv: ["claude"], cwd: dir },
      },
    ];

    let tellsStopped = 0;
    let tellsStarted = 0;
    const fakeAgent: Agent = {
      id: "claude",
      name: "Claude Code",
      records: {
        of: async () => [join(dir, "rec.jsonl")],
        own: async () => join(dir, "rec.jsonl"),
        read: async () => ({ entries: [], shown: [], before: null, after: "0" }),
        detail: async () => null,
        mark: async () => "m1",
        about: async () => null,
      },
      tells: () => {
        tellsStarted += 1;
        return () => {
          tellsStopped += 1;
        };
      },
    };

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({
            muxer: "hc",
            home: dir,
            harnesses: [{ id: "claude", label: "Claude Code" }],
            tabs,
          });
        }
        if (req.method === "GET" && url.pathname.endsWith("/screen")) {
          return Response.json({ id: "t-live", ansi: true, screen: "> " });
        }
        if (req.method === "DELETE" && url.pathname === "/ext/app/v1/muxer/tabs/t-live") {
          tabs = [];
          return Response.json({ ok: true, fallback_id: "" });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const service = new ChatService(new MuxerClient({ sockPath }), {
      resolveAgent: () => ({
        info: { id: "claude", name: "Claude Code" },
        agent: fakeAgent,
      }),
    });
    const srv = startServer({ port: 0, service, ssePollMs: 25 });
    const abortController = new AbortController();

    try {
      const sseRes = await fetch(`${srv.url}/api/panes/t-live/events`, {
        signal: abortController.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";

      // Wait for initial chat event and tells subscription
      const readLoop = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            received += decoder.decode(value, { stream: true });
          }
        } catch {
          // aborted at cleanup
        }
      })();

      const deadline = Date.now() + 1_500;
      while (!received.includes("event: chat") && Date.now() < deadline) {
        await Bun.sleep(15);
      }
      expect(received).toContain("event: chat");
      expect(tellsStarted).toBeGreaterThanOrEqual(1);

      // Now DELETE /api/panes/t-live while SSE client is still connected
      const delRes = await fetch(`${srv.url}/api/panes/t-live`, { method: "DELETE" });
      expect(delRes.status).toBe(200);

      // Wait several poll intervals; tells must be stopped and NO 404 error event emitted
      await Bun.sleep(120);
      expect(tellsStopped).toBe(tellsStarted);
      expect(received).not.toContain("event: error");

      abortController.abort();
      await readLoop;
    } finally {
      abortController.abort();
      srv.stop();
      fakeDaemon.stop(true);
    }
  });

  it("pollPane 404 stops tells watcher and clears stale streaming/snapshot state on PaneWatcher", async () => {
    let tellsStopped = 0;
    let tellsCallback: ((written: Written | null) => void) | null = null;
    let mode: "live" | "gone" | "recreated" = "live";
    let firstRecreatedPrev: {
      recordPath: string | null;
      after: string | null;
      mark: string | null;
      fileStamp: unknown;
    } | null = null;

    const liveAgent: Agent = {
      id: "claude",
      name: "Claude Code",
      tells: (_path, cb) => {
        tellsCallback = cb;
        return () => {
          tellsStopped += 1;
        };
      },
    };

    const service: WatcherChatService = {
      async getPaneChat(tabId) {
        return makeChat(tabId);
      },
      async pollPaneState(tabId, prev) {
        if (mode === "gone") {
          throw new ChatServiceError(404, `Pane not found: ${tabId}`);
        }
        if (mode === "recreated") {
          if (firstRecreatedPrev === null) {
            firstRecreatedPrev = {
              recordPath: prev.recordPath,
              after: prev.after,
              mark: prev.mark,
              fileStamp: prev.fileStamp,
            };
          }
          return {
            chat: makeChat(tabId, {
              conversation: "conv-new",
              entries: [{ id: "2.0", type: "text", at: null, text: "reborn" }],
              after: "200",
              fresh: true,
            }),
            recordPath: "/tmp/rec-new.jsonl",
            mark: "mark-new",
            fileStamp: { dev: 1n, ino: 2n, afterByte: 200, prefixHash: "bbb" },
            agent: undefined,
            screen: "",
            compacts: false,
            unchangedTranscript: false,
          };
        }
        return {
          chat: makeChat(tabId),
          recordPath: "/tmp/rec-old.jsonl",
          mark: "mark-old",
          fileStamp: { dev: 1n, ino: 1n, afterByte: 100, prefixHash: "aaa" },
          agent: liveAgent,
          screen: "",
          compacts: true,
          unchangedTranscript: false,
        };
      },
    };

    const hub = createPaneWatcherHub(service, 25);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const sub1 = createCollectorSink();
    const sub2 = createCollectorSink();

    try {
      hub.attachSubscriber("p1", sub1.sink, ac1.signal);
      await Bun.sleep(45);
      expect(tellsCallback).not.toBeNull();
      tellsCallback!({ text: "streaming partial...", part: 1, over: false });
      await Bun.sleep(70);
      expect(sub1.events.some((e) => e.event === "writing")).toBe(true);

      // Pane vanishes -> 404 must stop tells and clear lastSnapshot / lastWriting / cursors
      mode = "gone";
      await Bun.sleep(60);
      expect(tellsStopped).toBe(1);
      expect(
        sub1.events.some(
          (e) => e.event === "error" && JSON.parse(e.data).status === 404,
        ),
      ).toBe(true);

      // A new subscriber attaching after 404 must NOT receive stale snapshot or stale writing
      hub.attachSubscriber("p1", sub2.sink, ac2.signal);
      expect(sub2.events.some((e) => e.event === "chat")).toBe(false);
      expect(sub2.events.some((e) => e.event === "writing")).toBe(false);

      // When the pane ID is later reused, the first pollPaneState receives fully reset cursor state
      mode = "recreated";
      await Bun.sleep(60);
      expect(firstRecreatedPrev as Record<string, unknown> | null).toEqual({
        recordPath: null,
        after: null,
        mark: null,
        fileStamp: null,
      });
      expect(
        sub2.events.some(
          (e) => e.event === "chat" && JSON.parse(e.data).conversation === "conv-new",
        ),
      ).toBe(true);
    } finally {
      ac1.abort();
      ac2.abort();
      hub.stopAll();
    }
  });

  it("shouldIgnorePaneSseError suppresses 404 only for the intentionally closing pane", () => {
    expect(
      shouldIgnorePaneSseError({ status: 404, paneId: "p1", closingPaneId: "p1" }),
    ).toBe(true);
    expect(
      shouldIgnorePaneSseError({ status: 404, paneId: "p1", closingPaneId: "p2" }),
    ).toBe(false);
    expect(
      shouldIgnorePaneSseError({ status: 404, paneId: "p1", closingPaneId: null }),
    ).toBe(false);
    expect(
      shouldIgnorePaneSseError({ status: 503, paneId: "p1", closingPaneId: "p1" }),
    ).toBe(false);
  });
});

describe("T-644 Fix 3: tab-lifecycle async races (zellij pre-POST diff & in-flight DELETE switch)", () => {
  it("resolves zellij empty-id tab using pre-POST previousPaneIds even when a poll lands mid-POST", () => {
    const p1 = makePane({ id: "p1" });
    const pNew = makePane({ id: "p-zellij-2", active: true });

    // Pre-POST snapshot contains only p1; during POST, 4s poll updates panesState to [p1, pNew]
    const prePostSnapshot = new Set([p1.id]);
    const postPollPanes = [p1, pNew];

    expect(
      resolveNewPaneId({
        createdId: "",
        previousPaneIds: prePostSnapshot,
        nextPanes: postPollPanes,
      }),
    ).toBe("p-zellij-2");

    // Verify NewPaneModal snapshots previousPaneIds before fetch and passes it to onCreated
    const modalSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "NewPaneModal.tsx"),
      "utf8",
    );
    const snapIdx = modalSrc.indexOf("const previousPaneIds = new Set(panes.map((p) => p.id));");
    const fetchIdx = modalSrc.indexOf('await fetch("/api/panes"');
    expect(snapIdx).toBeGreaterThan(-1);
    expect(fetchIdx).toBeGreaterThan(snapIdx);
    expect(modalSrc).toContain("await onCreated(data, previousPaneIds);");
  });

  it("in-flight DELETE respects mid-request switch to another live pane instead of hijacking active pane", () => {
    const p2 = makePane({ id: "p2" });
    const p3 = makePane({ id: "p3" });

    // User closed active p1, then clicked p3 before DELETE resolved -> activePaneId is now p3
    expect(
      resolvePostCloseTarget({
        closedPaneId: "p1",
        activePaneId: "p3",
        fallbackId: "p2",
        previousOrderedIds: ["p1", "p2", "p3"],
        nextPanes: [p2, p3],
      }),
    ).toEqual({ action: "keep" });

    // Verify App.tsx passes live activePaneIdRef.current (not stale pre-DELETE wasActive)
    const appSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "App.tsx"),
      "utf8",
    );
    expect(appSrc).not.toContain("const wasActive = activePaneIdRef.current === paneId");
    expect(appSrc).toContain("activePaneId: activePaneIdRef.current,");
  });
});

describe("T-644 Fix 4: purge Composer attachments and full client state on closed panes", () => {
  it("purges closed pane attachments without affecting siblings and drops stale in-flight completions", () => {
    let map: PaneAttachmentsMap = {
      p1: [
        { id: "a1", name: "shot.png", status: "ready", reference: "@/tmp/shot.png" },
        { id: "a2", name: "in-flight.png", status: "uploading" },
      ],
      p2: [{ id: "b1", name: "keep.txt", status: "ready", reference: "@/tmp/keep.txt" }],
    };

    const draftsMemory = new Map<string, string>([
      ["p1", "draft 1"],
      ["p2", "draft 2"],
    ]);
    const removedKeys: string[] = [];
    const chatCache = new BoundedLruCache<string, string>(8);
    const commandsCache = new BoundedLruCache<string, string>(8);
    const modelsCache = new BoundedLruCache<string, string>(8);
    chatCache.set("p1", "c1");
    commandsCache.set("p1:claude", "cmd1");
    modelsCache.set("p1:claude", "mod1");

    purgePaneImperativeState("p1", {
      draftsMemory,
      storage: {
        removeItem(key) {
          removedKeys.push(key);
        },
      },
      draftStoragePrefix: "tunn-chat-draft:",
      chatCache,
      commandsCache,
      modelsCache,
      clearAttachments: (paneId) => {
        map = updatePaneAttachmentsMap(map, paneId, () => []);
      },
    });

    expect(getPaneAttachments(map, "p1")).toEqual([]);
    expect("p1" in map).toBe(false);
    expect(getPaneAttachments(map, "p2")).toHaveLength(1);
    expect(draftsMemory.has("p1")).toBe(false);
    expect(removedKeys).toEqual(["tunn-chat-draft:p1"]);
    expect(chatCache.peek("p1")).toBeUndefined();
    expect(commandsCache.peek("p1:claude")).toBeUndefined();
    expect(modelsCache.peek("p1:claude")).toBeUndefined();

    // Simulated late completion of in-flight upload a2 for closed p1 does not resurrect p1 in map
    const afterLateUpload = updatePaneAttachmentsMap(map, "p1", (prev) =>
      prev.map((item) => (item.id === "a2" ? { ...item, status: "ready" } : item)),
    );
    expect(afterLateUpload).toBe(map);
    expect("p1" in afterLateUpload).toBe(false);
  });

  it("wires clearAttachmentsRef in Composer and calls purgeClosedPaneState on both explicit DELETE and external disappearance in App", () => {
    const composerSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "Composer.tsx"),
      "utf8",
    );
    const appSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "App.tsx"),
      "utf8",
    );

    expect(composerSrc).toContain(
      "clearAttachmentsRef?: React.MutableRefObject<((paneId: string) => void) | null>;",
    );
    expect(composerSrc).toContain("clearAttachmentsRef.current = clearPaneAttachments;");

    expect(appSrc).toContain("clearAttachmentsRef={composerClearAttachmentsRef}");
    expect(appSrc).toContain("clearAttachments: composerClearAttachmentsRef.current");
    // Called both in loadPanes (external disappearance) and handleConfirmClosePane (explicit DELETE)
    const purgeCalls = appSrc.match(/purgeClosedPaneState\(/g) ?? [];
    expect(purgeCalls.length).toBeGreaterThanOrEqual(4);
  });
});

describe("T-644 Fix 5: dual-modal stacking, Escape layering, stale helper polling, drop guard, and modal padding", () => {
  it("stops SubagentView polling strictly on terminal 404 (not on transient 5xx)", () => {
    expect(shouldStopSubagentPolling(404)).toBe(true);
    expect(shouldStopSubagentPolling(500)).toBe(false);
    expect(shouldStopSubagentPolling(502)).toBe(false);
    expect(shouldStopSubagentPolling(503)).toBe(false);
    expect(shouldStopSubagentPolling(429)).toBe(false);

    const subagentSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "SubagentView.tsx"),
      "utf8",
    );
    expect(subagentSrc).toContain("if (shouldStopSubagentPolling(res.status))");
    expect(subagentSrc).toContain("stopPolling();");
  });

  it("clears activeHelper when opening NewPaneModal or changing conversation, blocks main drop on newPaneOpen, and balances desktop modal padding", () => {
    const appSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "App.tsx"),
      "utf8",
    );
    const css = readFileSync(
      join(import.meta.dir, "..", "web", "src", "styles.css"),
      "utf8",
    );

    // handleOpenNewPaneModal clears activeHelper
    const openModalMatch = appSrc.match(
      /const handleOpenNewPaneModal = useCallback\(\(\) => \{[\s\S]*?\}, \[canManageTabs\]\);/,
    );
    expect(openModalMatch?.[0]).toContain("setActiveHelper(null);");

    // applyChatSnapshot clears activeHelper when conversationChanged
    const convChangedMatch = appSrc.match(/if \(conversationChanged\) \{[\s\S]*?\}/);
    expect(convChangedMatch?.[0]).toContain("setActiveHelper(null);");

    // mainDropDisabled includes newPaneOpen
    expect(appSrc).toMatch(
      /const mainDropDisabled =\s*!route\.paneId \|\| !paneHasAgent \|\| Boolean\(currentHelperTask\) \|\| newPaneOpen;/,
    );

    // Desktop .subagent-modal-body compensates for scrollbar-gutter while embed & <=768px stay unchanged
    const baseModalBody = css.match(/\.subagent-modal-body\s*\{[^}]+\}/)?.[0] ?? "";
    expect(baseModalBody).toContain(
      "padding: 18px 24px 20px calc(24px + var(--scrollbar-gutter, 0px));",
    );
    expect(css).toContain(
      '.subagent-modal[data-embed="true"] .subagent-modal-body {\n  padding: 14px 14px 18px;\n}',
    );
  });
});

describe("T-644 Fix 6: uploadFile no_agent guard", () => {
  it("rejects POST /api/panes/:id/upload on plain-shell pane with 409 { code: 'no_agent' } and writes zero files to disk", async () => {
    const dir = makeTempDir("tunn-chat-upload-no-agent-");
    const sockPath = join(dir, "daemon.sock");
    const uploadRoot = join(dir, "uploads");

    const tabs: MuxerTab[] = [
      {
        id: "t-shell",
        title: "zsh",
        app: "",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: dir,
        cwd_label: "demo",
        active: true,
        status: { state: "idle" },
        foreground: { pid: 901, name: "zsh", argv: ["-zsh"], cwd: dir },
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

    const service = new ChatService(new MuxerClient({ sockPath }), {
      uploadRootDir: uploadRoot,
    });
    const srv = startServer({ port: 0, service });

    try {
      // Direct ChatService call throws 409 { code: "no_agent" }
      await expect(
        service.uploadFile("t-shell", "secret.png", new TextEncoder().encode("bytes")),
      ).rejects.toMatchObject({
        status: 409,
        code: "no_agent",
      });
      expect(existsSync(uploadRoot)).toBe(false);

      // HTTP endpoint returns 409 { code: "no_agent" } without touching disk
      const res = await fetch(`${srv.url}/api/panes/t-shell/upload?name=secret.png`, {
        method: "POST",
        body: new TextEncoder().encode("payload"),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error?: string; code?: string };
      expect(body.code).toBe("no_agent");
      expect(body.error).toContain("No coding agent");
      expect(existsSync(uploadRoot)).toBe(false);
    } finally {
      srv.stop();
      fakeDaemon.stop(true);
    }
  });
});
