import { afterEach, describe, expect, it } from "bun:test";
import { createParser } from "eventsource-parser";
import { ChatService } from "../src/chat-service.ts";
import type {
  MuxerClientLike,
  MuxerInputRequest,
  MuxerInputResponse,
  MuxerScreenResponse,
  MuxerTab,
  MuxerTabsResponse,
} from "../src/muxer-client.ts";
import {
  createPaneWatcherHub,
  PICTURE_CACHE_CONTROL,
  startServer,
} from "../src/server.ts";
import type { ChatResponse, ToolDetail, WritingEvent } from "../src/types.ts";
import type { Agent, Picture, Records, Stretch, Written } from "../vendor/ovis/packages/agents/agent.ts";
import type { Detail, Entry, Page, Runs } from "../vendor/ovis/packages/wire/v1.ts";

class StubMuxer implements MuxerClientLike {
  readonly sockPath = "/tmp/stub.sock";
  tabs: MuxerTab[];
  screens: Record<string, string>;

  constructor(tabs: MuxerTab[], screens: Record<string, string>) {
    this.tabs = tabs;
    this.screens = screens;
  }

  async listTabs(): Promise<MuxerTabsResponse> {
    return { muxer: "stub", tabs: this.tabs };
  }

  async getScreen(tabId: string): Promise<MuxerScreenResponse> {
    return { id: tabId, ansi: true, screen: this.screens[tabId] ?? "" };
  }

  async sendInput(_tabId: string, _req: MuxerInputRequest): Promise<MuxerInputResponse> {
    return { ok: true };
  }
}

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function makeTab(id = "p1", cwd = "/workspace/app"): MuxerTab {
  return {
    id,
    title: "claude",
    app: "claude",
    workspace: "ws-1",
    workspace_label: "workstation",
    cwd,
    cwd_label: "app",
    active: true,
    status: { state: "idle" },
    foreground: { pid: 1001, name: "claude", argv: ["claude"], cwd },
  };
}

let activeServer: ReturnType<typeof startServer> | null = null;

afterEach(() => {
  activeServer?.stop();
  activeServer = null;
});

describe("Chat read path: pagination, incremental sync, lazy tool details, images, streaming, metadata", () => {
  it("supports upward pagination, incremental after sync, rewind reset, lazy tool details (+ goesOn), pictures, and restrained metadata", async () => {
    const recordPath = "/tmp/sessions/conv-alpha.jsonl";
    let currentRecord = recordPath;
    let currentMark = "m1";
    let rewound = false;
    let detailCalls = 0;
    let readCalls = 0;

    const olderEntries: Entry[] = [
      { type: "user", id: "10.0", at: 1000, text: "First prompt", files: [], pictures: 1 },
      { type: "text", id: "20.0", at: 1005, text: "Earlier response" },
    ];
    let latestEntries: Entry[] = [
      { type: "user", id: "30.0", at: 2000, text: "Inspect build", files: [] },
      {
        type: "tool",
        id: "40.0",
        at: 2005,
        name: "Bash",
        summary: "Running unit tests for auth module",
        says: true,
        ok: null,
        detail: true,
        pictures: 1,
      },
      {
        type: "text",
        id: "50.0",
        at: 2010,
        text: "Shared report [report.md](</workspace/app/report.md>)",
        hands: true,
      },
      {
        type: "text",
        id: "55.0",
        at: 2012,
        text: "Should I also update the migration script?",
        asks: true,
      },
      {
        type: "note",
        id: "60.0",
        at: 2015,
        text: "Weekly allowance reached.",
        limit: { opens: 1_800_000_000_000 },
      },
    ];
    let deltaEntries: Entry[] = [];
    let toolDetailState: Detail = {
      given: { command: "bun test test/auth.test.ts", file_path: "/workspace/app/src/auth.ts" },
      answer: "running…",
      goesOn: true,
    };

    const pictures = new Map<string, Picture>([
      ["10.0:0", { type: "image/png", data: PNG_1X1_BASE64 }],
      ["40.0:0", { type: "image/webp", data: "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=" }],
      ["bad:0", { type: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") }],
    ]);

    const pagesList: Page[] = [
      { url: "https://claude.ai/artifact/abc123", title: "Architecture Diagram", at: 2014 },
      { url: "javascript:alert(1)", title: "Unsafe link", at: 2013 },
    ];

    const records: Records = {
      of: async () => [currentRecord],
      own: async () => currentRecord,
      mark: async () => currentMark,
      read: async (rec, from) => {
        readCalls++;
        if (rec !== currentRecord) return null;
        if (from && "before" in from && from.before === "cursor-older") {
          return {
            entries: olderEntries,
            shown: ["Earlier response"],
            before: null,
            after: "30",
          };
        }
        if (from && "after" in from) {
          if (rewound) return null;
          return {
            entries: deltaEntries,
            shown: [],
            before: null,
            after: deltaEntries.length > 0 ? "cursor-after-2" : from.after,
          };
        }
        return {
          entries: latestEntries,
          shown: ["Should I also update the migration script?"],
          before: "cursor-older",
          after: "cursor-after-1",
          runs: {
            model: { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
            effort: "high",
            context: { used: 42_000, window: 200_000 },
          },
        } satisfies Stretch;
      },
      detail: async (_rec, entryId) => {
        detailCalls++;
        if (entryId === "40.0") return toolDetailState;
        return null;
      },
      picture: async (_rec, entryId, n) => pictures.get(`${entryId}:${n}`) ?? null,
      pages: async () => pagesList,
      work: async () => ({
        goesOn: () => ({}),
        tasks: () => [],
        plan: [],
        made: new Set<string>(),
        titles: new Map<string, string>(),
        calls: new Map<string, string>(),
        queue: () => [],
        rings: () => false,
        goal: { text: "Keep auth tests green overnight", state: "active" },
        worked: 185_000,
        whole: true,
        activity: { type: "activity", working: false, at: 2015, prompt: 2000 },
      }),
      about: async () => null,
    };

    const stubAgent: Agent = {
      id: "claude",
      name: "Claude Code",
      records,
      runs: (_screen, recorded): Runs => ({
        ...(recorded ?? {}),
        recap: "Completed auth test audit; waiting on migration decision.",
      }),
    };

    const muxer = new StubMuxer([makeTab("p1")], { p1: "screen content" });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "claude", name: "Claude Code" }, agent: stubAgent }),
    });
    activeServer = startServer({ port: 0, service, ssePollMs: 50 });

    // 1. Initial GET /chat does NOT call records.detail() eagerly and exposes cursors + metadata
    const chatRes = await fetch(`${activeServer.url}/api/panes/p1/chat`);
    expect(chatRes.status).toBe(200);
    const chat = (await chatRes.json()) as ChatResponse;
    expect(detailCalls).toBe(0);
    expect(chat.fresh).toBe(true);
    expect(chat.before).toBe("cursor-older");
    expect(chat.after).toBe("cursor-after-1");
    expect(chat.conversation).toBe("conv-alpha.jsonl");
    expect(chat.goal).toEqual({ text: "Keep auth tests green overnight", state: "active" });
    expect(chat.worked).toBe(185_000);
    expect(chat.worked_whole).toBe(true);
    expect(chat.pages).toEqual([
      { url: "https://claude.ai/artifact/abc123", title: "Architecture Diagram", at: 2014 },
    ]);
    expect(chat.runs?.recap).toBe("Completed auth test audit; waiting on migration decision.");

    const tool = chat.entries.find((e) => e.type === "tool");
    expect(tool).toMatchObject({
      id: "40.0",
      says: true,
      summary: "Running unit tests for auth module",
      detail: true,
      pictures: 1,
    });
    expect(tool?.type === "tool" ? tool.tool_detail : "unexpected").toBeUndefined();

    const handsEntry = chat.entries.find((e) => e.id === "50.0");
    expect(handsEntry).toMatchObject({ type: "text", hands: true });
    const asksEntry = chat.entries.find((e) => e.id === "55.0");
    expect(asksEntry).toMatchObject({ type: "text", asks: true });
    const limitEntry = chat.entries.find((e) => e.id === "60.0");
    expect(limitEntry).toMatchObject({ type: "note", limit: { opens: 1_800_000_000_000 } });

    // 2. Lazy tool detail endpoint (+ goesOn refresh & conversation mismatch 409)
    const detailRes1 = await fetch(
      `${activeServer.url}/api/panes/p1/chat/40.0?conversation=conv-alpha.jsonl`,
    );
    expect(detailRes1.status).toBe(200);
    const detail1 = (await detailRes1.json()) as ToolDetail;
    expect(detailCalls).toBe(1);
    expect(detail1.command).toBe("bun test test/auth.test.ts");
    expect(detail1.path).toBe("src/auth.ts");
    expect(detail1.output).toBe("running…");
    expect(detail1.goesOn).toBe(true);

    // Tool finishes and goesOn clears
    toolDetailState = {
      given: { command: "bun test test/auth.test.ts" },
      answer: "14 pass, 0 fail",
    };
    const detailRes2 = await fetch(
      `${activeServer.url}/api/panes/p1/chat/40.0?conversation=conv-alpha.jsonl`,
    );
    expect(detailRes2.status).toBe(200);
    const detail2 = (await detailRes2.json()) as ToolDetail;
    expect(detail2.output).toBe("14 pass, 0 fail");
    expect(detail2.goesOn).toBeUndefined();

    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat/40.0?conversation=other.jsonl`)).status,
    ).toBe(409);
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat/missing?conversation=conv-alpha.jsonl`))
        .status,
    ).toBe(404);
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat/40.0`, { method: "POST" })).status,
    ).toBe(405);

    // 3. Upward pagination via ?before=&conversation=
    const olderRes = await fetch(
      `${activeServer.url}/api/panes/p1/chat?before=cursor-older&conversation=conv-alpha.jsonl`,
    );
    expect(olderRes.status).toBe(200);
    const older = (await olderRes.json()) as ChatResponse;
    expect(older.fresh).toBe(false);
    expect(older.before).toBeNull();
    expect(older.after).toBeNull();
    expect(older.entries.map((e) => e.id)).toEqual(["10.0", "20.0"]);
    expect(older.entries[0]).toMatchObject({ type: "user", pictures: 1 });

    // Conversation mismatch on ?before= returns 409; both before+after returns 400
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat?before=cursor-older&conversation=wrong`))
        .status,
    ).toBe(409);
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat?before=a&after=b`)).status,
    ).toBe(400);

    // 4. Incremental ?after= sync & rewind fallback to fresh: true
    deltaEntries = [
      { type: "text", id: "70.0", at: 2020, text: "Delta entry appended." },
    ];
    const deltaRes = await fetch(
      `${activeServer.url}/api/panes/p1/chat?after=cursor-after-1&conversation=conv-alpha.jsonl`,
    );
    expect(deltaRes.status).toBe(200);
    const delta = (await deltaRes.json()) as ChatResponse;
    expect(delta.fresh).toBe(false);
    expect(delta.before).toBeNull();
    expect(delta.after).toBe("cursor-after-2");
    expect(delta.entries.map((e) => e.id)).toEqual(["70.0"]);
    expect(delta.runs?.model?.name).toBe("Claude Sonnet 4.6");

    // Rewind -> records.read({ after }) returns null -> falls back to fresh: true
    rewound = true;
    const rewindRes = await fetch(
      `${activeServer.url}/api/panes/p1/chat?after=cursor-after-2&conversation=conv-alpha.jsonl`,
    );
    expect(rewindRes.status).toBe(200);
    const rewindJson = (await rewindRes.json()) as ChatResponse;
    expect(rewindJson.fresh).toBe(true);
    expect(rewindJson.before).toBe("cursor-older");

    // 5. Inline picture endpoint GET /api/panes/:id/chat/:entry/:n
    const pngRes = await fetch(
      `${activeServer.url}/api/panes/p1/chat/10.0/0?conversation=conv-alpha.jsonl`,
    );
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(pngRes.headers.get("cache-control")).toBe(PICTURE_CACHE_CONTROL);
    expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
    const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
    expect(pngBytes[0]).toBe(0x89);
    expect(pngBytes[1]).toBe(0x50); // 'P'

    const webpRes = await fetch(
      `${activeServer.url}/api/panes/p1/chat/40.0/0?conversation=conv-alpha.jsonl`,
    );
    expect(webpRes.status).toBe(200);
    expect(webpRes.headers.get("content-type")).toBe("image/webp");

    // Invalid index, unsupported MIME (SVG), missing picture, wrong conversation, wrong method
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat/10.0/notanumber`)).status,
    ).toBe(400);
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat/bad/0?conversation=conv-alpha.jsonl`))
        .status,
    ).toBe(415);
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat/10.0/9?conversation=conv-alpha.jsonl`))
        .status,
    ).toBe(404);
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat/10.0/0?conversation=wrong.jsonl`))
        .status,
    ).toBe(409);
    expect(
      (await fetch(`${activeServer.url}/api/panes/p1/chat/10.0/0`, { method: "POST" })).status,
    ).toBe(405);

    // Confirm detail was never called by any /chat or /picture route
    expect(detailCalls).toBe(3);
    expect(readCalls).toBeGreaterThan(0);
  });

  it("uses records.mark() fast-path in SSE watcher, streams writes() + compacts(), and sends fresh: true to late subscribers", async () => {
    const recordPath = "/tmp/sessions/conv-stream.jsonl";
    let mark = "v1";
    let readCount = 0;
    let detailCount = 0;
    let screenText = "idle";
    let entries: Entry[] = [
      { type: "user", id: "u1", at: 1000, text: "Explain incremental sync", files: [] },
    ];
    let delta: Entry[] = [];

    const records: Records = {
      of: async () => [recordPath],
      own: async () => recordPath,
      mark: async () => mark,
      read: async (_rec, from) => {
        readCount++;
        if (from && "after" in from) {
          return {
            entries: delta,
            shown: [],
            before: null,
            after: delta.length > 0 ? "a2" : from.after,
          };
        }
        return {
          entries,
          shown: ["Explain incremental sync"],
          before: "b0",
          after: "a1",
        };
      },
      detail: async () => {
        detailCount++;
        return null;
      },
      about: async () => null,
    };

    const stubAgent: Agent = {
      id: "claude",
      name: "Claude Code",
      records,
      compacts: (scr) => scr.includes("Compacting conversation…"),
      writes: () => (scr): Written | null => {
        if (scr.startsWith("STREAM:")) {
          return { part: 1, text: scr.slice("STREAM:".length) };
        }
        return null;
      },
    };

    const muxer = new StubMuxer([makeTab("p1")], { p1: screenText });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "claude", name: "Claude Code" }, agent: stubAgent }),
    });
    const hub = createPaneWatcherHub(service, 25);

    const events1: Array<{ event: string; data: unknown }> = [];
    const decoder1 = new TextDecoder();
    const parser1 = createParser({
      onEvent(evt) {
        events1.push({ event: evt.event ?? "message", data: JSON.parse(evt.data) });
      },
    });
    const ac1 = new AbortController();

    try {
      hub.attachSubscriber(
        "p1",
        {
          enqueue(chunk) {
            parser1.feed(decoder1.decode(chunk, { stream: true }));
          },
          close() {},
        },
        ac1.signal,
      );

      // Wait for initial snapshot + 3 idle poll ticks
      await Bun.sleep(110);
      expect(readCount).toBe(1); // mark fast-path skipped disk reads on idle ticks!
      expect(detailCount).toBe(0);
      expect(events1.filter((e) => e.event === "chat")).toHaveLength(1);
      const firstChat = events1[0]!.data as ChatResponse;
      expect(firstChat.fresh).toBe(true);
      expect(firstChat.before).toBe("b0");

      // Stream live assistant text via writes() while transcript mark stays unchanged
      muxer.screens["p1"] = "STREAM:Incremental sync avoids full reloads";
      await Bun.sleep(60);
      expect(readCount).toBe(1); // Still zero extra disk reads!
      const writingEvents = events1.filter((e) => e.event === "writing");
      expect(writingEvents.length).toBeGreaterThanOrEqual(1);
      const latestWrite = writingEvents.at(-1)!.data as WritingEvent;
      expect(latestWrite).toEqual({
        conversation: "conv-stream.jsonl",
        after: "u1",
        text: "Incremental sync avoids full reloads",
      });

      // Second subscriber joins mid-stream -> receives complete fresh: true snapshot + active writing immediately!
      const events2: Array<{ event: string; data: unknown }> = [];
      const decoder2 = new TextDecoder();
      const parser2 = createParser({
        onEvent(evt) {
          events2.push({ event: evt.event ?? "message", data: JSON.parse(evt.data) });
        },
      });
      const ac2 = new AbortController();
      hub.attachSubscriber(
        "p1",
        {
          enqueue(chunk) {
            parser2.feed(decoder2.decode(chunk, { stream: true }));
          },
          close() {},
        },
        ac2.signal,
      );
      expect(events2[0]?.event).toBe("chat");
      expect((events2[0]?.data as ChatResponse).fresh).toBe(true);
      expect((events2[0]?.data as ChatResponse).entries.map((e) => e.id)).toEqual(["u1"]);
      expect(events2[1]?.event).toBe("writing");
      expect((events2[1]?.data as WritingEvent).text).toBe(
        "Incremental sync avoids full reloads",
      );

      // Transcript advances -> emits incremental delta (fresh: false) and clears writing
      delta = [{ type: "text", id: "a1", at: 1050, text: "Incremental sync avoids full reloads." }];
      entries = [...entries, ...delta];
      mark = "v2";
      await Bun.sleep(60);
      expect(readCount).toBe(2);
      const chatEvents1 = events1.filter((e) => e.event === "chat");
      expect(chatEvents1.length).toBeGreaterThanOrEqual(2);
      const deltaChat = chatEvents1.at(-1)!.data as ChatResponse;
      expect(deltaChat.fresh).toBe(false);
      expect(deltaChat.entries.map((e) => e.id)).toEqual(["a1"]);

      const clearedWrite = events1.filter((e) => e.event === "writing").at(-1)!.data as WritingEvent;
      expect(clearedWrite.text).toBe("");

      // Compacting screen state emits compacts: true, then clears when screen recovers
      muxer.screens["p1"] = "✢ Compacting conversation…";
      await Bun.sleep(60);
      const compactStart = events1.filter((e) => e.event === "writing").at(-1)!.data as WritingEvent;
      expect(compactStart.compacts).toBe(true);

      muxer.screens["p1"] = "idle";
      await Bun.sleep(60);
      const compactEnd = events1.filter((e) => e.event === "writing").at(-1)!.data as WritingEvent;
      expect(compactEnd.compacts).toBeUndefined();

      ac2.abort();
      ac1.abort();
      expect(hub.activeWatcherCount()).toBe(0);
    } finally {
      hub.stopAll();
    }
  });

  it("streams live chunks asynchronously via agent.tells() and cleans up listener when watcher stops", async () => {
    const recordPath = "/tmp/sessions/rollout-1.jsonl";
    let hearFn: ((written: Written | null) => void) | null = null;
    let tellsStopped = false;

    const records: Records = {
      of: async () => [recordPath],
      own: async () => recordPath,
      mark: async () => "m1",
      read: async () => ({
        entries: [{ type: "user", id: "u1", at: 1000, text: "Hello Codex", files: [] }],
        shown: ["Hello Codex"],
        before: null,
        after: "a1",
      }),
      detail: async () => null,
      about: async () => null,
    };

    const codexStub: Agent = {
      id: "codex",
      name: "Codex",
      records,
      tells: (_rec, hear) => {
        hearFn = hear;
        return () => {
          tellsStopped = true;
        };
      },
    };

    const muxer = new StubMuxer([makeTab("c1")], { c1: "Hello Codex" });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "codex", name: "Codex" }, agent: codexStub }),
    });
    const hub = createPaneWatcherHub(service, 500);

    const events: Array<{ event: string; data: unknown }> = [];
    const decoder = new TextDecoder();
    const parser = createParser({
      onEvent(evt) {
        events.push({ event: evt.event ?? "message", data: JSON.parse(evt.data) });
      },
    });
    const ac = new AbortController();

    try {
      hub.attachSubscriber(
        "c1",
        {
          enqueue(chunk) {
            parser.feed(decoder.decode(chunk, { stream: true }));
          },
          close() {},
        },
        ac.signal,
      );

      await Bun.sleep(40);
      expect(hearFn).not.toBeNull();

      // Emit live streaming tokens between polls (poll interval is 500ms!)
      hearFn!({ part: 1, text: "Hello" });
      await Bun.sleep(10);
      expect(events.some((e) => e.event === "writing" && (e.data as WritingEvent).text === "Hello")).toBe(
        true,
      );

      hearFn!({ part: 1, text: "Hello from Codex!", over: true });
      await Bun.sleep(10);
      expect(
        events
          .filter((e) => e.event === "writing")
          .at(-1)?.data,
      ).toEqual({
        conversation: "rollout-1.jsonl",
        after: "u1",
        text: "Hello from Codex!",
      });

      // Turn completes -> hear(null) clears writing immediately
      hearFn!(null);
      await Bun.sleep(10);
      expect(
        (events.filter((e) => e.event === "writing").at(-1)?.data as WritingEvent).text,
      ).toBe("");

      // Disconnecting last subscriber disposes tells() cleanly
      ac.abort();
      expect(tellsStopped).toBe(true);
      expect(hub.activeWatcherCount()).toBe(0);
    } finally {
      hub.stopAll();
    }
  });
});
