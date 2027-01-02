import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, useSyncExternalStore } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatEntry, ChatResponse, PaneSummary, WritingEvent } from "../src/types.ts";
import {
  type ChatFetchFn,
  type ChatFetchResponseLike,
  type ChatSnapshotEvent,
  createChatReader,
  normalizeUniqueChatEntries,
} from "../web/src/chat-reader.ts";
import { MAX_PANE_CACHE_SIZE } from "../web/src/pane-cache.ts";
import {
  EVENT_SOURCE_CLOSED,
  EVENT_SOURCE_CONNECTING,
  EVENT_SOURCE_OPEN,
  type EventSourceLike,
  SSE_RECONNECT_GRACE_MS,
  type SseEventLike,
  type SsePageShowEventLike,
  type SseTimerApi,
  type SseVisibilityTarget,
  type SseWindowTarget,
} from "../web/src/sse-lifecycle.ts";

function makePane(id: string, status: PaneSummary["status"] = "idle"): PaneSummary {
  return {
    id,
    title: `Pane ${id}`,
    app: "claude",
    workspace: "ws-1",
    workspace_label: "ws",
    cwd: `/repo/${id}`,
    cwd_label: id,
    active: true,
    agent: { id: "claude", name: "Claude Code" },
    status,
    has_transcript: true,
  };
}

function makeTextEntry(id: string, text: string, at: number | null = 1_000): ChatEntry {
  return { type: "text", id, at, text };
}

function makeUserEntry(id: string, text: string, at: number | null = 1_000): ChatEntry {
  return { type: "user", id, at, text, files: [] };
}

function makeChat(
  paneId: string,
  overrides: Partial<ChatResponse> = {},
): ChatResponse {
  return {
    pane: makePane(paneId),
    from: "record",
    conversation: `conv-${paneId}-1`,
    fresh: true,
    before: null,
    after: "cur-1",
    entries: [makeUserEntry("u1", "hi"), makeTextEntry("t1", "hello")],
    question: null,
    updated_at: 1_000,
    ...overrides,
  };
}

class FakeEventSource implements EventSourceLike {
  readyState: number = EVENT_SOURCE_CONNECTING;
  closed = false;
  readonly url: string;
  readonly listeners = new Map<string, Set<(event: SseEventLike) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: SseEventLike) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: SseEventLike) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.readyState = EVENT_SOURCE_CLOSED;
  }

  emit(type: string, data?: unknown): void {
    if (type === "open" && !this.closed) {
      this.readyState = EVENT_SOURCE_OPEN;
    }
    const evt: SseEventLike = data === undefined ? {} : { data };
    for (const l of [...(this.listeners.get(type) ?? [])]) {
      l(evt);
    }
  }
}

class FakeDoc implements SseVisibilityTarget {
  visibilityState: string = "visible";
  readonly listeners = new Set<() => void>();

  addEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.delete(listener);
  }

  setVisibility(next: "visible" | "hidden"): void {
    this.visibilityState = next;
    for (const l of [...this.listeners]) l();
  }
}

class FakeWin implements SseWindowTarget {
  readonly pageShowListeners = new Set<(event: SsePageShowEventLike) => void>();
  readonly onlineListeners = new Set<() => void>();

  addEventListener(
    type: "pageshow" | "online",
    listener: ((event: SsePageShowEventLike) => void) | (() => void),
  ): void {
    if (type === "pageshow") {
      this.pageShowListeners.add(listener as (event: SsePageShowEventLike) => void);
    } else {
      this.onlineListeners.add(listener as () => void);
    }
  }

  removeEventListener(
    type: "pageshow" | "online",
    listener: ((event: SsePageShowEventLike) => void) | (() => void),
  ): void {
    if (type === "pageshow") {
      this.pageShowListeners.delete(listener as (event: SsePageShowEventLike) => void);
    } else {
      this.onlineListeners.delete(listener as () => void);
    }
  }

  emitOnline(): void {
    for (const l of [...this.onlineListeners]) l();
  }
}

class FakeTimers implements SseTimerApi {
  private nextId = 1;
  nowMs = 10_000;
  readonly active = new Map<number, { cb: () => void; dueAt: number }>();

  setTimeout(cb: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.active.set(id, { cb, dueAt: this.nowMs + Math.max(0, delayMs) });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.active.delete(handle as number);
  }

  advance(ms: number): void {
    this.nowMs += ms;
    while (true) {
      let nextDue: [number, { cb: () => void; dueAt: number }] | null = null;
      for (const entry of this.active.entries()) {
        if (entry[1].dueAt <= this.nowMs) {
          if (!nextDue || entry[1].dueAt < nextDue[1].dueAt) {
            nextDue = entry;
          }
        }
      }
      if (!nextDue) break;
      this.active.delete(nextDue[0]);
      nextDue[1].cb();
    }
  }
}

interface PendingFetch {
  readonly url: string;
  readonly signal: AbortSignal | undefined;
  resolveJson(body: unknown, status?: number): void;
  reject(error: unknown): void;
}

function createTestHarness(opts: {
  maxCacheSize?: number;
  refreshTimeoutMs?: number;
  fetchOnSelect?: boolean;
  shouldIgnoreError?: (info: { paneId: string; status?: number }) => boolean;
} = {}) {
  const fetches: PendingFetch[] = [];
  const sources: FakeEventSource[] = [];
  const doc = new FakeDoc();
  const win = new FakeWin();
  const timers = new FakeTimers();
  const appliedEvents: ChatSnapshotEvent[] = [];
  const notFoundPanes: string[] = [];

  const fetch: ChatFetchFn = (url, init) => {
    return new Promise<ChatFetchResponseLike>((resolve, reject) => {
      fetches.push({
        url,
        signal: init?.signal ?? undefined,
        resolveJson(body: unknown, status = 200) {
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => body,
          });
        },
        reject,
      });
    });
  };

  const reader = createChatReader({
    fetch,
    createEventSource: (url) => {
      const es = new FakeEventSource(url);
      sources.push(es);
      return es;
    },
    doc,
    win,
    timers,
    now: () => timers.nowMs,
    maxCacheSize: opts.maxCacheSize,
    refreshTimeoutMs: opts.refreshTimeoutMs,
    fetchOnSelect: opts.fetchOnSelect,
    shouldIgnoreError: opts.shouldIgnoreError,
    onSnapshotApplied: (evt) => appliedEvents.push(evt),
    onPaneNotFound: (paneId) => notFoundPanes.push(paneId),
  });

  return { reader, fetches, sources, doc, win, timers, appliedEvents, notFoundPanes };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("ChatReader contract & React 19 useSyncExternalStore compatibility", () => {
  it("web/src/chat-reader.ts has ZERO React imports and App.tsx delegates conversation state via useSyncExternalStore", () => {
    const readerSrc = readFileSync(
      join(import.meta.dir, "../web/src/chat-reader.ts"),
      "utf8",
    );
    expect(readerSrc).not.toMatch(/from\s+["']react(?:-dom)?(?:\/[^"']*)?["']/);
    expect(readerSrc).not.toContain("useState");
    expect(readerSrc).not.toContain("useEffect");

    const appSrc = readFileSync(
      join(import.meta.dir, "../web/src/App.tsx"),
      "utf8",
    );
    expect(appSrc).toContain("useSyncExternalStore(reader.subscribe, reader.getSnapshot)");
    expect(appSrc).toContain("createChatReader(");
    expect(appSrc).not.toContain("chatCacheRef");
    expect(appSrc).not.toContain("loadEarlierAbortRef");
    expect(appSrc).not.toContain("createPaneSseController");
    expect(appSrc).not.toContain("setRefreshReq");
  });

  it("exposes referentially stable subscribe/getSnapshot and renders cleanly with React 19 useSyncExternalStore", () => {
    const { reader } = createTestHarness();
    const snap1 = reader.getSnapshot();
    const snap2 = reader.getSnapshot();
    expect(Object.is(snap1, snap2)).toBe(true);

    let notifications = 0;
    const unsub = reader.subscribe(() => {
      notifications++;
    });

    // Redundant selectPane(null) is a no-op with identical snapshot reference
    reader.selectPane(null);
    expect(Object.is(reader.getSnapshot(), snap1)).toBe(true);
    expect(notifications).toBe(0);

    reader.selectPane("p1");
    expect(notifications).toBe(1);
    const snapP1 = reader.getSnapshot();
    expect(snapP1.paneId).toBe("p1");
    expect(snapP1.chatLoading).toBe(true);

    // Redundant selectPane("p1") does not churn or notify
    reader.selectPane("p1");
    expect(Object.is(reader.getSnapshot(), snapP1)).toBe(true);
    expect(notifications).toBe(1);

    // Render a React 19 component consuming reader via useSyncExternalStore
    function Probe() {
      const state = useSyncExternalStore(
        reader.subscribe,
        reader.getSnapshot,
        reader.getSnapshot,
      );
      return createElement("div", null, `${state.paneId}:${state.chatLoading ? "loading" : "ready"}`);
    }
    expect(renderToStaticMarkup(createElement(Probe))).toBe("<div>p1:loading</div>");

    unsub();
    reader.selectPane("p2");
    expect(notifications).toBe(1);
    reader.dispose();
  });
});

describe("ChatReader pane switching, LRU caching, and generation gating", () => {
  it("hydrates from LRU cache synchronously on revisit and rejects late cross-pane responses", async () => {
    const { reader, fetches, sources } = createTestHarness();

    reader.selectPane("p1");
    expect(reader.getSnapshot().chatLoading).toBe(true);
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.url).toBe("/api/panes/p1/chat");

    const chatP1 = makeChat("p1", { entries: [makeTextEntry("p1-1", "from p1")] });
    fetches[0]!.resolveJson(chatP1);
    await flushMicrotasks();

    expect(reader.getSnapshot().chat?.pane.id).toBe("p1");
    expect(reader.getSnapshot().chatLoading).toBe(false);

    // Switch to p2
    reader.selectPane("p2");
    expect(reader.getSnapshot().paneId).toBe("p2");
    expect(reader.getSnapshot().chat).toBeNull();
    expect(reader.getSnapshot().chatLoading).toBe(true);
    expect(sources[0]!.closed).toBe(true);
    expect(fetches).toHaveLength(2);

    // Switch back to p1 BEFORE p2's fetch resolves -> p2's fetch is aborted
    reader.selectPane("p1");
    expect(fetches[1]!.signal?.aborted).toBe(true);
    // Instant frame-0 hydration from LRU cache
    expect(reader.getSnapshot().chat?.pane.id).toBe("p1");
    expect(reader.getSnapshot().chatLoading).toBe(false);

    // Even if p2's stale fetch resolves anyway (ignoring AbortSignal), it NEVER leaks into p1 or cache
    fetches[1]!.resolveJson(makeChat("p2", { entries: [makeTextEntry("p2-stale", "stale")] }));
    // And an old closed p1 EventSource emitting a payload is ignored
    sources[0]!.emit("chat", JSON.stringify(makeChat("p1", { entries: [makeTextEntry("old", "old")] })));
    await flushMicrotasks();

    expect(reader.getSnapshot().paneId).toBe("p1");
    expect(reader.getSnapshot().chat?.entries.map((e) => e.id)).toEqual(["p1-1"]);
    expect(reader.peekCachedChat("p2")).toBeUndefined();

    reader.dispose();
  });

  it("aborts in-flight initial HTTP fetch as soon as SSE delivers chat so slower HTTP cannot clobber newer SSE deltas", async () => {
    const { reader, fetches, sources } = createTestHarness();

    reader.selectPane("p1");
    expect(fetches).toHaveLength(1);
    const initialFetch = fetches[0]!;
    const es = sources[0]!;

    es.emit(
      "chat",
      JSON.stringify(
        makeChat("p1", {
          entries: [makeTextEntry("e1", "first")],
          after: "a1",
        }),
      ),
    );
    expect(initialFetch.signal?.aborted).toBe(true);

    // SSE pushes a delta
    es.emit(
      "chat",
      JSON.stringify(
        makeChat("p1", {
          fresh: false,
          entries: [makeTextEntry("e2", "second")],
          after: "a2",
        }),
      ),
    );
    expect(reader.getSnapshot().chat?.entries.map((e) => e.id)).toEqual(["e1", "e2"]);

    // Slower initial HTTP fetch resolves late (ignoring abort) -> must be ignored
    initialFetch.resolveJson(makeChat("p1", { entries: [makeTextEntry("e0", "stale")] }));
    await flushMicrotasks();
    expect(reader.getSnapshot().chat?.entries.map((e) => e.id)).toEqual(["e1", "e2"]);

    reader.dispose();
  });

  it("enforces bounded LRU cache size and deduplicates duplicate entry IDs on ingestion", () => {
    const { reader, sources } = createTestHarness({ maxCacheSize: 3, fetchOnSelect: false });

    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      reader.selectPane(id);
      sources.at(-1)!.emit(
        "chat",
        JSON.stringify(
          makeChat(id, {
            entries: [
              makeTextEntry("dup", "v1"),
              makeTextEntry("mid", "middle"),
              makeTextEntry("dup", "v2"),
            ],
          }),
        ),
      );
      expect(reader.getCacheSize()).toBeLessThanOrEqual(3);
    }

    expect(reader.getCacheKeys()).toEqual(["p3", "p4", "p5"]);
    expect(reader.getSnapshot().chat?.entries.map((e) => e.id)).toEqual(["dup", "mid"]);
    expect(reader.getSnapshot().chat?.entries[0]).toEqual(makeTextEntry("dup", "v2"));

    // Sanity check normalizeUniqueChatEntries fast-path returns same reference when unique
    const unique = makeChat("p5");
    expect(normalizeUniqueChatEntries(unique)).toBe(unique);
    expect(MAX_PANE_CACHE_SIZE).toBe(16);

    reader.dispose();
  });
});

describe("ChatReader loadEarlier pagination and atomic reset invariants", () => {
  it("prepends older pages via prependOlderPage and deduplicates overlapping entry IDs", async () => {
    const { reader, fetches, sources } = createTestHarness({ fetchOnSelect: false });

    reader.selectPane("p1");
    sources[0]!.emit(
      "chat",
      JSON.stringify(
        makeChat("p1", {
          before: "cursor-1",
          entries: [makeTextEntry("e2", "two"), makeTextEntry("e3", "three")],
        }),
      ),
    );

    reader.loadEarlier();
    expect(reader.getSnapshot().loadingEarlier).toBe(true);
    expect(reader.hasInFlightLoadEarlier()).toBe(true);
    expect(fetches).toHaveLength(1);
    expect(fetches[0]!.url).toBe("/api/panes/p1/chat?before=cursor-1&conversation=conv-p1-1");

    // Duplicate loadEarlier call while in-flight is ignored
    reader.loadEarlier();
    expect(fetches).toHaveLength(1);

    fetches[0]!.resolveJson(
      makeChat("p1", {
        before: null,
        entries: [makeTextEntry("e1", "one"), makeTextEntry("e2", "older-two")],
      }),
    );
    await flushMicrotasks();

    expect(reader.getSnapshot().loadingEarlier).toBe(false);
    expect(reader.hasInFlightLoadEarlier()).toBe(false);
    expect(reader.getSnapshot().chat?.before).toBeNull();
    expect(reader.getSnapshot().chat?.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3"]);
    // Existing newer e2 is preserved
    expect((reader.getSnapshot().chat?.entries[1] as Extract<ChatEntry, { type: "text" }>).text).toBe("two");

    reader.dispose();
  });

  it("atomically aborts in-flight loadEarlier and resets flags on conversationChanged and freshEmpty", async () => {
    const { reader, fetches, sources, appliedEvents } = createTestHarness({ fetchOnSelect: false });

    reader.selectPane("p1");
    const es = sources[0]!;
    es.emit(
      "chat",
      JSON.stringify(
        makeChat("p1", {
          conversation: "conv-1",
          before: "c-1",
          entries: [makeTextEntry("e2", "old conv")],
        }),
      ),
    );
    const writingEvt: WritingEvent = {
      conversation: "conv-1",
      after: "e2",
      text: "streaming old...",
      compacts: true,
    };
    es.emit("writing", JSON.stringify(writingEvt));
    expect(reader.getSnapshot().streamingText).toBe("streaming old...");
    expect(reader.getSnapshot().compacting).toBe(true);

    reader.loadEarlier();
    expect(reader.getSnapshot().loadingEarlier).toBe(true);
    const staleLoadEarlier = fetches[0]!;

    // conversationChanged arrives via SSE
    es.emit(
      "chat",
      JSON.stringify(
        makeChat("p1", {
          conversation: "conv-2",
          before: null,
          entries: [makeTextEntry("n1", "new conv")],
        }),
      ),
    );

    expect(staleLoadEarlier.signal?.aborted).toBe(true);
    expect(reader.getSnapshot().loadingEarlier).toBe(false);
    expect(reader.getSnapshot().writing).toBeNull();
    expect(reader.getSnapshot().streamingText).toBeNull();
    expect(reader.getSnapshot().compacting).toBe(false);
    expect(appliedEvents.at(-1)?.conversationChanged).toBe(true);

    // Late resolution of old loadEarlier (even if fetch ignored abort) must not corrupt conv-2
    staleLoadEarlier.resolveJson(
      makeChat("p1", {
        conversation: "conv-1",
        entries: [makeTextEntry("stale-old", "should not appear")],
      }),
    );
    await flushMicrotasks();
    expect(reader.getSnapshot().chat?.conversation).toBe("conv-2");
    expect(reader.getSnapshot().chat?.entries.map((e) => e.id)).toEqual(["n1"]);

    // Now test freshEmpty reset with in-flight loadEarlier
    es.emit(
      "chat",
      JSON.stringify(
        makeChat("p1", {
          conversation: "conv-2",
          before: "c-2",
          entries: [makeTextEntry("n1", "new conv")],
        }),
      ),
    );
    reader.loadEarlier();
    expect(reader.getSnapshot().loadingEarlier).toBe(true);
    const secondLoadEarlier = fetches[1]!;

    es.emit(
      "chat",
      JSON.stringify(
        makeChat("p1", {
          conversation: "conv-2",
          fresh: true,
          before: null,
          entries: [],
        }),
      ),
    );
    expect(secondLoadEarlier.signal?.aborted).toBe(true);
    expect(reader.getSnapshot().loadingEarlier).toBe(false);
    expect(appliedEvents.at(-1)?.freshEmpty).toBe(true);

    reader.dispose();
  });

  it("handles manual refresh(), timeout, SSE 404 recovery, and visibilitychange cleanly", async () => {
    const { reader, fetches, sources, doc, timers, notFoundPanes } = createTestHarness({
      fetchOnSelect: false,
      refreshTimeoutMs: 5_000,
    });

    reader.selectPane("p1");
    sources[0]!.emit("open");
    sources[0]!.emit("chat", JSON.stringify(makeChat("p1")));
    expect(reader.getSnapshot().sseState).toBe("open");

    // Manual refresh restarts SSE and issues GET /api/panes/p1/chat
    reader.refresh();
    expect(reader.getSnapshot().refreshing).toBe(true);
    expect(sources[0]!.closed).toBe(true);
    expect(sources).toHaveLength(2);
    expect(fetches).toHaveLength(1);

    // Timeout after 5_000ms clears refreshing & sets timeout error even if fetch never settles
    timers.advance(5_000);
    expect(fetches[0]!.signal?.aborted).toBe(true);
    expect(reader.getSnapshot().refreshing).toBe(false);
    expect(reader.getSnapshot().chatError).toBe("Request timed out");

    // Another manual refresh succeeds via HTTP and clears error
    reader.refresh();
    expect(reader.getSnapshot().refreshing).toBe(true);
    fetches[1]!.resolveJson(makeChat("p1", { entries: [makeTextEntry("fresh-1", "updated")] }));
    await flushMicrotasks();
    expect(reader.getSnapshot().refreshing).toBe(false);
    expect(reader.getSnapshot().chatError).toBeNull();
    expect(reader.getSnapshot().chat?.entries.map((e) => e.id)).toEqual(["fresh-1"]);

    // Hidden tab suppresses reconnect grace timer; visible tab reconnects after transport error
    doc.setVisibility("hidden");
    sources.at(-1)!.emit("error");
    timers.advance(SSE_RECONNECT_GRACE_MS + 1_000);
    expect(reader.getSnapshot().sseState).not.toBe("reconnecting");

    const sourcesBeforeResume = sources.length;
    doc.setVisibility("visible");
    expect(sources.length).toBe(sourcesBeforeResume + 1);

    // Structured SSE 404 clears cache, clears active chat, and triggers onPaneNotFound
    sources.at(-1)!.emit("error", JSON.stringify({ error: "Pane not found", status: 404 }));
    expect(reader.getSnapshot().chat).toBeNull();
    expect(reader.getSnapshot().chatError).toBe("Pane not found");
    expect(reader.peekCachedChat("p1")).toBeUndefined();
    expect(notFoundPanes).toEqual(["p1"]);

    reader.dispose();
  });

  it("supports applySnapshot, patchPaneRuns, invalidatePane, and idempotent dispose()", () => {
    const { reader, sources, doc, win } = createTestHarness({ fetchOnSelect: false });

    reader.selectPane("p1");
    reader.applySnapshot("p1", makeChat("p1"));
    expect(reader.getSnapshot().chat?.pane.id).toBe("p1");

    // Background applySnapshot populates cache without changing active pane
    reader.applySnapshot("p2", makeChat("p2"));
    expect(reader.getSnapshot().paneId).toBe("p1");
    expect(reader.peekCachedChat("p2")?.pane.id).toBe("p2");

    // patchPaneRuns updates active and cached runs cleanly
    reader.patchPaneRuns("p1", { model: { id: "opus", name: "Opus" }, effort: "high" });
    expect(reader.getSnapshot().chat?.runs?.model?.id).toBe("opus");
    expect(reader.peekCachedChat("p1")?.runs?.effort).toBe("high");

    // invalidatePane on background pane leaves active pane untouched
    expect(reader.invalidatePane("p2")).toBe(true);
    expect(reader.peekCachedChat("p2")).toBeUndefined();
    expect(reader.getSnapshot().chat?.pane.id).toBe("p1");

    // invalidatePane on active pane clears active chat & cache
    expect(reader.invalidatePane("p1")).toBe(true);
    expect(reader.getSnapshot().chat).toBeNull();

    // dispose tears down SSE, listeners, and cache
    reader.dispose();
    expect(sources[0]!.closed).toBe(true);
    expect(doc.listeners.size).toBe(0);
    expect(win.onlineListeners.size).toBe(0);
    expect(win.pageShowListeners.size).toBe(0);
    expect(reader.getCacheSize()).toBe(0);

    // Post-dispose actions are safe no-ops
    const disposedSnap = reader.getSnapshot();
    reader.selectPane("p1");
    reader.refresh();
    reader.loadEarlier();
    reader.applySnapshot("p1", makeChat("p1"));
    expect(Object.is(reader.getSnapshot(), disposedSnap)).toBe(true);
  });
});
