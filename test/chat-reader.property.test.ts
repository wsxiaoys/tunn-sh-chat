import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { isCompactingActive, shouldShowStreamingText } from "../src/chat-merge.ts";
import type { ChatEntry, ChatResponse, PaneSummary, WritingEvent } from "../src/types.ts";
import {
  type ChatFetchFn,
  type ChatFetchResponseLike,
  createChatReader,
} from "../web/src/chat-reader.ts";
import {
  EVENT_SOURCE_CLOSED,
  EVENT_SOURCE_CONNECTING,
  EVENT_SOURCE_OPEN,
  type EventSourceLike,
  type SseEventLike,
  type SsePageShowEventLike,
  type SseTimerApi,
  type SseVisibilityTarget,
  type SseWindowTarget,
} from "../web/src/sse-lifecycle.ts";

const SEED = 672_001;
const NUM_RUNS = 180;
const PANE_IDS = ["pA", "pB", "pC", "pD", "pE"] as const;
const MAX_CACHE_SIZE = 3;

function makePane(id: string): PaneSummary {
  return {
    id,
    title: `Pane ${id}`,
    app: "claude",
    workspace: "ws",
    workspace_label: "ws",
    cwd: `/repo/${id}`,
    cwd_label: id,
    active: true,
    agent: { id: "claude", name: "Claude" },
    status: "idle",
    has_transcript: true,
  };
}

function makeEntries(ids: readonly string[], prefix: string): ChatEntry[] {
  return ids.map((id, idx) =>
    idx % 2 === 0
      ? { type: "user", id, at: 1_000 + idx, text: `${prefix}-${id}`, files: [] }
      : { type: "text", id, at: 1_000 + idx, text: `${prefix}-${id}` },
  );
}

function makeChat(params: {
  paneId: string;
  conversation: string;
  fresh: boolean;
  before: string | null;
  entryIds: readonly string[];
  tag: string;
}): ChatResponse {
  return {
    pane: makePane(params.paneId),
    from: "record",
    conversation: params.conversation,
    fresh: params.fresh,
    before: params.before,
    after: params.entryIds.at(-1) ?? null,
    entries: makeEntries(params.entryIds, params.tag),
    question: null,
    updated_at: 2_000,
  };
}

class FakeEventSource implements EventSourceLike {
  readyState: number = EVENT_SOURCE_CONNECTING;
  closed = false;
  readonly paneId: string;
  readonly url: string;
  readonly listeners = new Map<string, Set<(event: SseEventLike) => void>>();

  constructor(url: string) {
    this.url = url;
    const match = /^\/api\/panes\/([^/]+)\/events$/.exec(url);
    this.paneId = match ? decodeURIComponent(match[1]!) : "";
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
  nowMs = 1_000;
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

interface PendingReq {
  readonly id: number;
  readonly kind: "chat" | "loadEarlier";
  readonly paneId: string;
  readonly conversation: string | null;
  readonly signal: AbortSignal | undefined;
  settled: boolean;
  resolve(res: ChatFetchResponseLike): void;
  reject(err: unknown): void;
}

type SseSnapshotVariant =
  | "delta"
  | "fresh"
  | "conversationChanged"
  | "freshEmpty"
  | "dupEntries"
  | "wrongPane";

type FetchResolveVariant =
  | "ok"
  | "freshEmpty"
  | "conversationChanged"
  | "dupEntries"
  | "wrongPane"
  | "http404"
  | "http500";

type LoadEarlierVariant =
  | "ok"
  | "overlapIds"
  | "wrongConversation"
  | "wrongPane"
  | "http500";

type Action =
  | { type: "selectPane"; paneId: string | null }
  | { type: "resolveFetch"; pick: number; variant: FetchResolveVariant; hasBefore: boolean }
  | { type: "rejectFetch"; pick: number }
  | { type: "loadEarlier" }
  | { type: "resolveLoadEarlier"; pick: number; variant: LoadEarlierVariant; hasBefore: boolean }
  | { type: "rejectLoadEarlier"; pick: number }
  | { type: "refresh" }
  | { type: "sseOpen"; pick: number }
  | { type: "sseSnapshot"; pick: number; variant: SseSnapshotVariant; hasBefore: boolean }
  | { type: "sseWriting"; pick: number; text: string; compacts: boolean }
  | { type: "sseError"; pick: number; kind: "transport" | "404" | "500" }
  | { type: "visibilityChange"; state: "hidden" | "visible" }
  | { type: "advanceTime"; ms: number }
  | { type: "applySnapshot"; paneId: string; freshEmpty: boolean; convBump: boolean }
  | { type: "invalidatePane"; paneId: string }
  | { type: "dispose" };

const paneIdArb = fc.constantFrom<string>(...PANE_IDS);
const nullablePaneIdArb = fc.oneof(
  { weight: 5, arbitrary: paneIdArb },
  { weight: 1, arbitrary: fc.constant(null) },
);

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("selectPane" as const),
      paneId: nullablePaneIdArb,
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("resolveFetch" as const),
      pick: fc.nat(20),
      variant: fc.constantFrom<FetchResolveVariant>(
        "ok",
        "freshEmpty",
        "conversationChanged",
        "dupEntries",
        "wrongPane",
        "http404",
        "http500",
      ),
      hasBefore: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("rejectFetch" as const),
      pick: fc.nat(20),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({ type: fc.constant("loadEarlier" as const) }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("resolveLoadEarlier" as const),
      pick: fc.nat(20),
      variant: fc.constantFrom<LoadEarlierVariant>(
        "ok",
        "overlapIds",
        "wrongConversation",
        "wrongPane",
        "http500",
      ),
      hasBefore: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("rejectLoadEarlier" as const),
      pick: fc.nat(20),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ type: fc.constant("refresh" as const) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("sseOpen" as const),
      pick: fc.nat(20),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant("sseSnapshot" as const),
      pick: fc.nat(20),
      variant: fc.constantFrom<SseSnapshotVariant>(
        "delta",
        "fresh",
        "conversationChanged",
        "freshEmpty",
        "dupEntries",
        "wrongPane",
      ),
      hasBefore: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("sseWriting" as const),
      pick: fc.nat(20),
      text: fc.constantFrom("", "streaming token...", "finalizing reply"),
      compacts: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("sseError" as const),
      pick: fc.nat(20),
      kind: fc.constantFrom<"transport" | "404" | "500">("transport", "404", "500"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("visibilityChange" as const),
      state: fc.constantFrom<"hidden" | "visible">("hidden", "visible"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("advanceTime" as const),
      ms: fc.constantFrom(500, 3_000, 10_500, 25_000),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("applySnapshot" as const),
      paneId: paneIdArb,
      freshEmpty: fc.boolean(),
      convBump: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("invalidatePane" as const),
      paneId: paneIdArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant("dispose" as const) }),
  },
);

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function assertUniqueEntryIds(chat: ChatResponse): void {
  const ids = chat.entries.map((e) => e.id);
  expect(new Set(ids).size).toBe(ids.length);
}

describe("ChatReader stateful model-checking property invariants", () => {
  it("preserves pane ownership, zero duplicate IDs, bounded LRU cache, no stuck spinners, and generation isolation across arbitrary interleaved sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(actionArb, { minLength: 10, maxLength: 75 }),
        async (actions) => {
          const reqs: PendingReq[] = [];
          const sources: FakeEventSource[] = [];
          const doc = new FakeDoc();
          const win = new FakeWin();
          const timers = new FakeTimers();
          let nextReqId = 1;
          let seqCounter = 1;
          const convSeqByPane = new Map<string, number>();

          const getConv = (paneId: string, bump = false): string => {
            const cur = convSeqByPane.get(paneId) ?? 1;
            const next = bump ? cur + 1 : cur;
            convSeqByPane.set(paneId, next);
            return `${paneId}-conv-${next}`;
          };

          const fetchFn: ChatFetchFn = (url, init) => {
            const parsed = new URL(url, "http://localhost");
            const match = /^\/api\/panes\/([^/]+)\/chat$/.exec(parsed.pathname);
            const paneId = match ? decodeURIComponent(match[1]!) : "";
            const isBefore = parsed.searchParams.has("before");
            const conv = parsed.searchParams.get("conversation");
            const id = nextReqId++;
            return new Promise<ChatFetchResponseLike>((resolve, reject) => {
              reqs.push({
                id,
                kind: isBefore ? "loadEarlier" : "chat",
                paneId,
                conversation: conv,
                signal: init?.signal ?? undefined,
                settled: false,
                resolve,
                reject,
              });
            });
          };

          const reader = createChatReader({
            fetch: fetchFn,
            createEventSource: (url) => {
              const es = new FakeEventSource(url);
              sources.push(es);
              return es;
            },
            doc,
            win,
            timers,
            now: () => timers.nowMs,
            maxCacheSize: MAX_CACHE_SIZE,
            refreshTimeoutMs: 10_000,
          });

          let disposed = false;
          let notificationsAfterDispose = 0;
          let prevGeneration = reader.getSnapshot().generation;
          let disposedSnapshotRef = reader.getSnapshot();

          const unsubscribe = reader.subscribe(() => {
            if (disposed) {
              notificationsAfterDispose++;
            }
          });

          const checkInvariants = () => {
            const snap = reader.getSnapshot();
            // Referential stability on repeated getSnapshot()
            expect(Object.is(reader.getSnapshot(), snap)).toBe(true);
            // Monotonic generation
            expect(snap.generation).toBeGreaterThanOrEqual(prevGeneration);
            prevGeneration = snap.generation;

            // Invariant 1: Active chat ALWAYS belongs to selected paneId
            if (snap.chat !== null) {
              expect(snap.paneId).not.toBeNull();
              expect(snap.chat.pane.id).toBe(snap.paneId!);
              // Invariant 3: Entries inside active chat NEVER have duplicate IDs
              assertUniqueEntryIds(snap.chat);
            }

            // Invariant 2: loadingEarlier is NEVER stuck true without an in-flight loadEarlier
            expect(snap.loadingEarlier).toBe(reader.hasInFlightLoadEarlier());
            if (snap.paneId === null || disposed) {
              expect(snap.loadingEarlier).toBe(false);
              expect(snap.refreshing).toBe(false);
              expect(reader.hasInFlightLoadEarlier()).toBe(false);
              expect(reader.hasInFlightFetch()).toBe(false);
            }

            // Invariant 4: Cache size NEVER exceeds maxCacheSize & every cached entry is valid and deduped
            expect(reader.getCacheSize()).toBeLessThanOrEqual(MAX_CACHE_SIZE);
            for (const key of reader.getCacheKeys()) {
              const cached = reader.peekCachedChat(key);
              expect(cached).toBeDefined();
              expect(cached!.pane.id).toBe(key);
              assertUniqueEntryIds(cached!);
            }

            // Derived fields always match pure helpers
            expect(snap.chatLoading).toBe(
              snap.paneId !== null && snap.chat === null && snap.chatError === null,
            );
            expect(snap.streamingText).toBe(shouldShowStreamingText(snap.writing, snap.chat));
            expect(snap.compacting).toBe(isCompactingActive(snap.writing, snap.chat));

            // Post-dispose immutability
            if (disposed) {
              expect(Object.is(snap, disposedSnapshotRef)).toBe(true);
              expect(snap.paneId).toBeNull();
              expect(snap.chat).toBeNull();
              expect(reader.getCacheSize()).toBe(0);
              expect(notificationsAfterDispose).toBe(0);
              expect(doc.listeners.size).toBe(0);
              expect(win.onlineListeners.size).toBe(0);
              expect(win.pageShowListeners.size).toBe(0);
            }
          };

          checkInvariants();

          for (const action of actions) {
            const seq = seqCounter++;
            const snapBefore = reader.getSnapshot();
            const cacheBefore = new Map(
              reader.getCacheKeys().map((k) => [k, reader.peekCachedChat(k)]),
            );

            switch (action.type) {
              case "selectPane": {
                reader.selectPane(action.paneId);
                break;
              }
              case "resolveFetch": {
                const candidates = reqs.filter((r) => r.kind === "chat" && !r.settled);
                if (candidates.length === 0) break;
                const req = candidates[action.pick % candidates.length]!;
                req.settled = true;
                const wasAborted = Boolean(req.signal?.aborted);
                if (action.variant === "http404" || action.variant === "http500") {
                  const status = action.variant === "http404" ? 404 : 500;
                  req.resolve({
                    ok: false,
                    status,
                    json: async () => ({ error: `HTTP ${status}` }),
                  });
                } else {
                  const conv =
                    action.variant === "conversationChanged"
                      ? getConv(req.paneId, true)
                      : getConv(req.paneId, false);
                  const payloadPane =
                    action.variant === "wrongPane" ? "wrong-pane-id" : req.paneId;
                  const entryIds =
                    action.variant === "freshEmpty"
                      ? []
                      : action.variant === "dupEntries"
                        ? [`e-${seq}`, `e-${seq}`, `e-${seq}-b`]
                        : [`e-${seq}-1`, `e-${seq}-2`];
                  req.resolve({
                    ok: true,
                    status: 200,
                    json: async () =>
                      makeChat({
                        paneId: payloadPane,
                        conversation: conv,
                        fresh: true,
                        before:
                          action.variant === "freshEmpty"
                            ? null
                            : action.hasBefore
                              ? `b-${seq}`
                              : null,
                        entryIds,
                        tag: `fetch-${seq}`,
                      }),
                  });
                }
                await flushMicrotasks();
                // Invariant 5: Aborted fetch NEVER mutates active state or cache
                if (wasAborted) {
                  expect(Object.is(reader.getSnapshot(), snapBefore)).toBe(true);
                  expect(reader.getCacheKeys()).toEqual([...cacheBefore.keys()]);
                  for (const [k, v] of cacheBefore.entries()) {
                    expect(reader.peekCachedChat(k)).toBe(v);
                  }
                }
                break;
              }
              case "rejectFetch": {
                const candidates = reqs.filter((r) => r.kind === "chat" && !r.settled);
                if (candidates.length === 0) break;
                const req = candidates[action.pick % candidates.length]!;
                req.settled = true;
                const wasAborted = Boolean(req.signal?.aborted);
                req.reject(new Error("Failed to fetch"));
                await flushMicrotasks();
                if (wasAborted) {
                  expect(Object.is(reader.getSnapshot(), snapBefore)).toBe(true);
                }
                break;
              }
              case "loadEarlier": {
                reader.loadEarlier();
                break;
              }
              case "resolveLoadEarlier": {
                const candidates = reqs.filter((r) => r.kind === "loadEarlier" && !r.settled);
                if (candidates.length === 0) break;
                const req = candidates[action.pick % candidates.length]!;
                req.settled = true;
                const wasAborted = Boolean(req.signal?.aborted);
                if (action.variant === "http500") {
                  req.resolve({
                    ok: false,
                    status: 500,
                    json: async () => ({ error: "Earlier failed" }),
                  });
                } else {
                  const payloadPane =
                    action.variant === "wrongPane" ? "wrong-pane-id" : req.paneId;
                  const conv =
                    action.variant === "wrongConversation"
                      ? `${req.paneId}-conv-stale`
                      : (req.conversation ?? getConv(req.paneId, false));
                  const existingFirstId =
                    reader.getSnapshot().chat?.entries[0]?.id ?? `e-${seq}-dup`;
                  const entryIds =
                    action.variant === "overlapIds"
                      ? [`older-${seq}`, existingFirstId, `older-${seq}`]
                      : [`older-${seq}-1`, `older-${seq}-2`];
                  req.resolve({
                    ok: true,
                    status: 200,
                    json: async () =>
                      makeChat({
                        paneId: payloadPane,
                        conversation: conv,
                        fresh: true,
                        before: action.hasBefore ? `b-older-${seq}` : null,
                        entryIds,
                        tag: `older-${seq}`,
                      }),
                  });
                }
                await flushMicrotasks();
                if (wasAborted) {
                  expect(Object.is(reader.getSnapshot(), snapBefore)).toBe(true);
                  expect(reader.getCacheKeys()).toEqual([...cacheBefore.keys()]);
                  for (const [k, v] of cacheBefore.entries()) {
                    expect(reader.peekCachedChat(k)).toBe(v);
                  }
                }
                break;
              }
              case "rejectLoadEarlier": {
                const candidates = reqs.filter((r) => r.kind === "loadEarlier" && !r.settled);
                if (candidates.length === 0) break;
                const req = candidates[action.pick % candidates.length]!;
                req.settled = true;
                const wasAborted = Boolean(req.signal?.aborted);
                req.reject(new Error("Network error"));
                await flushMicrotasks();
                if (wasAborted) {
                  expect(Object.is(reader.getSnapshot(), snapBefore)).toBe(true);
                }
                break;
              }
              case "refresh": {
                reader.refresh();
                break;
              }
              case "sseOpen": {
                if (sources.length === 0) break;
                const es = sources[action.pick % sources.length]!;
                const wasClosed = es.closed;
                es.emit("open");
                if (wasClosed) {
                  expect(Object.is(reader.getSnapshot(), snapBefore)).toBe(true);
                }
                break;
              }
              case "sseSnapshot": {
                if (sources.length === 0) break;
                const es = sources[action.pick % sources.length]!;
                const wasClosed = es.closed;
                const conv =
                  action.variant === "conversationChanged"
                    ? getConv(es.paneId, true)
                    : getConv(es.paneId, false);
                const payloadPane =
                  action.variant === "wrongPane" ? "wrong-pane-id" : es.paneId;
                const entryIds =
                  action.variant === "freshEmpty"
                    ? []
                    : action.variant === "dupEntries"
                      ? [`s-${seq}`, `s-${seq}`, `s-${seq}-2`]
                      : [`s-${seq}-1`, `s-${seq}-2`];
                const payload = makeChat({
                  paneId: payloadPane,
                  conversation: conv,
                  fresh: action.variant !== "delta",
                  before:
                    action.variant === "freshEmpty"
                      ? null
                      : action.hasBefore
                        ? `sb-${seq}`
                        : null,
                  entryIds,
                  tag: `sse-${seq}`,
                });
                es.emit("chat", JSON.stringify(payload));
                if (wasClosed) {
                  expect(Object.is(reader.getSnapshot(), snapBefore)).toBe(true);
                }
                break;
              }
              case "sseWriting": {
                if (sources.length === 0) break;
                const es = sources[action.pick % sources.length]!;
                const wasClosed = es.closed;
                const evt: WritingEvent = {
                  conversation: getConv(es.paneId, false),
                  after: null,
                  text: action.text,
                  ...(action.compacts ? { compacts: true } : {}),
                };
                es.emit("writing", JSON.stringify(evt));
                if (wasClosed) {
                  expect(Object.is(reader.getSnapshot(), snapBefore)).toBe(true);
                }
                break;
              }
              case "sseError": {
                if (sources.length === 0) break;
                const es = sources[action.pick % sources.length]!;
                const wasClosed = es.closed;
                if (action.kind === "transport") {
                  es.emit("error");
                } else {
                  const status = action.kind === "404" ? 404 : 500;
                  es.emit("error", JSON.stringify({ error: `SSE ${status}`, status }));
                }
                if (wasClosed) {
                  expect(Object.is(reader.getSnapshot(), snapBefore)).toBe(true);
                }
                break;
              }
              case "visibilityChange": {
                doc.setVisibility(action.state);
                break;
              }
              case "advanceTime": {
                timers.advance(action.ms);
                break;
              }
              case "applySnapshot": {
                const conv = getConv(action.paneId, action.convBump);
                reader.applySnapshot(
                  action.paneId,
                  makeChat({
                    paneId: action.paneId,
                    conversation: conv,
                    fresh: true,
                    before: action.freshEmpty ? null : `mb-${seq}`,
                    entryIds: action.freshEmpty ? [] : [`m-${seq}`],
                    tag: `manual-${seq}`,
                  }),
                );
                break;
              }
              case "invalidatePane": {
                reader.invalidatePane(action.paneId);
                break;
              }
              case "dispose": {
                reader.dispose();
                if (!disposed) {
                  disposed = true;
                  disposedSnapshotRef = reader.getSnapshot();
                }
                break;
              }
            }

            checkInvariants();
          }

          unsubscribe();
          reader.dispose();
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});
