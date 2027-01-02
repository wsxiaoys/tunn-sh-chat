import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  createPaneSseController,
  EVENT_SOURCE_CLOSED,
  EVENT_SOURCE_CONNECTING,
  EVENT_SOURCE_OPEN,
  type EventSourceLike,
  parseStructuredSseError,
  shouldArmReconnectGraceTimer,
  shouldReconnectSseOnResume,
  SSE_RECONNECT_GRACE_MS,
  type SseEventLike,
  type SsePageShowEventLike,
  type SseTimerApi,
  type SseVisibilityTarget,
  type SseWindowTarget,
  STALE_SSE_MS,
} from "../web/src/sse-lifecycle.ts";

const SEED = 668_008;
const NUM_RUNS = 150;

class FakeEventSource implements EventSourceLike {
  readyState: number = EVENT_SOURCE_CONNECTING;
  closed = false;
  readonly listeners = new Map<string, Set<(event: SseEventLike) => void>>();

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

  emit(type: string, event: SseEventLike = {}): void {
    if (type === "open" && !this.closed) {
      this.readyState = EVENT_SOURCE_OPEN;
    }
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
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

  emitPageShow(persisted: boolean): void {
    for (const l of [...this.pageShowListeners]) l({ persisted });
  }

  emitOnline(): void {
    for (const l of [...this.onlineListeners]) l();
  }
}

class FakeTimers implements SseTimerApi {
  private nextId = 1;
  readonly active = new Map<number, { cb: () => void; dueAt: number }>();
  nowMs = 1_000;

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.active.set(id, { cb: callback, dueAt: this.nowMs + delayMs });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") {
      this.active.delete(handle);
    }
  }

  advance(deltaMs: number): void {
    this.nowMs += deltaMs;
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

type SseAction =
  | { kind: "open" }
  | { kind: "ping" }
  | { kind: "chat"; payload: string }
  | { kind: "writing"; payload: string }
  | { kind: "transport_error" }
  | { kind: "server_error"; message: string; status?: number }
  | { kind: "stale_es_event"; eventType: "open" | "chat" | "error" }
  | { kind: "hide" }
  | { kind: "show" }
  | { kind: "pageshow"; persisted: boolean }
  | { kind: "online" }
  | { kind: "advance"; ms: number }
  | { kind: "reconnect"; armGraceTimer: boolean }
  | { kind: "set_ready_state"; readyState: number }
  | { kind: "dispose" };

const sseActionArb: fc.Arbitrary<SseAction> = fc.oneof(
  fc.record({ kind: fc.constant("open" as const) }),
  fc.record({ kind: fc.constant("ping" as const) }),
  fc.record({ kind: fc.constant("chat" as const), payload: fc.constantFrom("{\"ok\":1}", "data") }),
  fc.record({ kind: fc.constant("writing" as const), payload: fc.constantFrom("{\"text\":\"hi\"}") }),
  fc.record({ kind: fc.constant("transport_error" as const) }),
  fc.record({
    kind: fc.constant("server_error" as const),
    message: fc.constantFrom("Pane not found", "Daemon offline"),
    status: fc.constantFrom(undefined, 404, 503),
  }),
  fc.record({
    kind: fc.constant("stale_es_event" as const),
    eventType: fc.constantFrom("open" as const, "chat" as const, "error" as const),
  }),
  fc.record({ kind: fc.constant("hide" as const) }),
  fc.record({ kind: fc.constant("show" as const) }),
  fc.record({ kind: fc.constant("pageshow" as const), persisted: fc.boolean() }),
  fc.record({ kind: fc.constant("online" as const) }),
  fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 0, max: 25_000 }) }),
  fc.record({ kind: fc.constant("reconnect" as const), armGraceTimer: fc.boolean() }),
  fc.record({
    kind: fc.constant("set_ready_state" as const),
    readyState: fc.constantFrom(EVENT_SOURCE_CONNECTING, EVENT_SOURCE_OPEN, EVENT_SOURCE_CLOSED),
  }),
  fc.record({ kind: fc.constant("dispose" as const) }),
);

describe("sse-lifecycle pure helpers property invariants", () => {
  it("shouldArmReconnectGraceTimer returns false iff visibilityState is hidden", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("hidden"),
          fc.constant("visible"),
          fc.constant(undefined),
          fc.string({ maxLength: 12 }),
        ),
        (vis) => {
          expect(shouldArmReconnectGraceTimer(vis)).toBe(vis !== "hidden");
        },
      ),
      { seed: SEED, numRuns: 100 },
    );
  });

  it("shouldReconnectSseOnResume keeps only healthy, fresh, OPEN streams without transport errors", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(EVENT_SOURCE_CONNECTING, EVENT_SOURCE_OPEN, EVENT_SOURCE_CLOSED),
        fc.constantFrom("connecting" as const, "open" as const, "reconnecting" as const),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.boolean(),
        (readyState, sseState, lastActivityAt, now, hadTransportError) => {
          const reconnect = shouldReconnectSseOnResume({
            readyState,
            sseState,
            lastActivityAt,
            now,
            staleThresholdMs: STALE_SSE_MS,
            hadTransportError,
          });
          const isHealthyFresh =
            !hadTransportError &&
            readyState === EVENT_SOURCE_OPEN &&
            sseState === "open" &&
            now - lastActivityAt <= STALE_SSE_MS;
          expect(reconnect).toBe(!isHealthyFresh);
        },
      ),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("parseStructuredSseError round-trips structured payloads and never throws on arbitrary data", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 40 }),
        fc.option(fc.integer({ min: 100, max: 599 }), { nil: undefined }),
        (errorMsg, status) => {
          const payload = status !== undefined ? { error: errorMsg, status } : { error: errorMsg };
          const parsed = parseStructuredSseError({ data: JSON.stringify(payload) });
          expect(parsed).toEqual(payload);
        },
      ),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 50 }),
          fc.constant(undefined),
          fc.constant(null),
          fc.integer(),
          fc.constant("{}"),
          fc.constant("{\"error\":\"\"}"),
          fc.constant("{\"error\":123}"),
        ),
        (rawData) => {
          const parsed = parseStructuredSseError({ data: rawData });
          if (parsed !== null) {
            expect(typeof parsed.error).toBe("string");
            expect(parsed.error.length).toBeGreaterThan(0);
            if (parsed.status !== undefined) {
              expect(typeof parsed.status).toBe("number");
            }
          }
        },
      ),
      { seed: SEED + 3, numRuns: NUM_RUNS },
    );
  });
});

describe("createPaneSseController stateful property invariants", () => {
  it("never leaks EventSources, listeners, or timers across arbitrary visibility/resume/error/dispose sequences", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("visible" as const, "hidden" as const),
        fc.array(sseActionArb, { minLength: 1, maxLength: 40 }),
        (initialVis, actions) => {
          const doc = new FakeDoc();
          doc.visibilityState = initialVis;
          const win = new FakeWin();
          const timers = new FakeTimers();
          const created: FakeEventSource[] = [];
          const states: string[] = [];
          const chatEvents: string[] = [];
          const writingEvents: string[] = [];
          const serverErrors: Array<{ error: string; status?: number }> = [];

          const controller = createPaneSseController({
            url: "/api/panes/p1/stream",
            onStateChange: (s) => states.push(s),
            onChatData: (d) => chatEvents.push(d),
            onWritingData: (d) => writingEvents.push(d),
            onServerError: (e) => serverErrors.push(e),
            createEventSource: () => {
              const es = new FakeEventSource();
              created.push(es);
              return es;
            },
            doc,
            win,
            timers,
            now: () => timers.nowMs,
            graceMs: SSE_RECONNECT_GRACE_MS,
            staleThresholdMs: STALE_SSE_MS,
          });

          let disposed = false;

          for (const action of actions) {
            const currentEs = created.at(-1)!;
            const prevStateCount = states.length;
            const prevChatCount = chatEvents.length;
            const prevWritingCount = writingEvents.length;
            const prevErrCount = serverErrors.length;
            const prevCreatedCount = created.length;

            switch (action.kind) {
              case "open":
                currentEs.emit("open");
                break;
              case "ping":
                currentEs.emit("ping");
                break;
              case "chat":
                currentEs.emit("chat", { data: action.payload });
                break;
              case "writing":
                currentEs.emit("writing", { data: action.payload });
                break;
              case "transport_error":
                currentEs.emit("error", {});
                break;
              case "server_error":
                currentEs.emit("error", {
                  data: JSON.stringify(
                    action.status !== undefined
                      ? { error: action.message, status: action.status }
                      : { error: action.message },
                  ),
                });
                break;
              case "stale_es_event":
                if (created.length >= 2) {
                  const stale = created[0]!;
                  stale.emit(
                    action.eventType,
                    action.eventType === "chat" ? { data: "stale-data" } : {},
                  );
                  // Stale EventSource must NEVER trigger callbacks or create connections
                  expect(states.length).toBe(prevStateCount);
                  expect(chatEvents.length).toBe(prevChatCount);
                  expect(created.length).toBe(prevCreatedCount);
                }
                break;
              case "hide":
                doc.setVisibility("hidden");
                break;
              case "show":
                doc.setVisibility("visible");
                break;
              case "pageshow":
                win.emitPageShow(action.persisted);
                break;
              case "online":
                win.emitOnline();
                break;
              case "advance":
                timers.advance(action.ms);
                break;
              case "reconnect":
                controller.reconnect({ armGraceTimer: action.armGraceTimer });
                break;
              case "set_ready_state":
                if (!currentEs.closed) {
                  currentEs.readyState = action.readyState;
                }
                break;
              case "dispose":
                controller.dispose();
                disposed = true;
                break;
            }

            if (disposed) {
              // After dispose: zero timers, zero doc/win listeners, all ES closed with zero listeners
              expect(timers.active.size).toBe(0);
              expect(doc.listeners.size).toBe(0);
              expect(win.pageShowListeners.size).toBe(0);
              expect(win.onlineListeners.size).toBe(0);
              for (const es of created) {
                expect(es.closed).toBe(true);
                expect(es.listenerCount()).toBe(0);
              }
              if (action.kind !== "dispose") {
                expect(states.length).toBe(prevStateCount);
                expect(chatEvents.length).toBe(prevChatCount);
                expect(writingEvents.length).toBe(prevWritingCount);
                expect(serverErrors.length).toBe(prevErrCount);
                expect(created.length).toBe(prevCreatedCount);
              }
            } else {
              // All superseded EventSources are closed with zero listeners
              for (let i = 0; i < created.length - 1; i++) {
                expect(created[i]!.closed).toBe(true);
                expect(created[i]!.listenerCount()).toBe(0);
              }
              // While hidden, no reconnect grace timer may remain armed
              if (doc.visibilityState === "hidden") {
                expect(timers.active.size).toBe(0);
              }
              // At most 1 active reconnect timer at any time
              expect(timers.active.size).toBeLessThanOrEqual(1);
            }
          }

          // Final cleanup always leaves zero leaked resources
          controller.dispose();
          expect(timers.active.size).toBe(0);
          expect(doc.listeners.size).toBe(0);
          expect(win.pageShowListeners.size).toBe(0);
          expect(win.onlineListeners.size).toBe(0);
          for (const es of created) {
            expect(es.closed).toBe(true);
            expect(es.listenerCount()).toBe(0);
          }
        },
      ),
      { seed: SEED + 4, numRuns: NUM_RUNS },
    );
  });
});
