import { describe, expect, it } from "bun:test";
import { getRefreshPillModel, type SseConnectionState } from "../web/src/refresh-pill.ts";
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
  type StructuredSseError,
} from "../web/src/sse-lifecycle.ts";

class FakeEventSource implements EventSourceLike {
  readyState: number = EVENT_SOURCE_CONNECTING;
  closed = false;
  readonly url: string;
  private readonly listeners = new Map<string, Set<(event: SseEventLike) => void>>();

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

  listenerCount(type?: string): number {
    if (type) return this.listeners.get(type)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  emit(type: string, event: SseEventLike = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
  }

  emitOpen(): void {
    this.readyState = EVENT_SOURCE_OPEN;
    this.emit("open");
  }

  emitPing(): void {
    this.readyState = EVENT_SOURCE_OPEN;
    this.emit("ping", { data: "{}" });
  }

  emitChat(payload: unknown): void {
    this.readyState = EVENT_SOURCE_OPEN;
    this.emit("chat", { data: JSON.stringify(payload) });
  }

  emitTransportError(nextReadyState: number = EVENT_SOURCE_CONNECTING): void {
    this.readyState = nextReadyState;
    this.emit("error", {});
  }

  emitStructuredError(payload: { error: string; status?: number }): void {
    this.readyState = EVENT_SOURCE_OPEN;
    this.emit("error", { data: JSON.stringify(payload) });
  }

  close(): void {
    this.closed = true;
    this.readyState = EVENT_SOURCE_CLOSED;
  }
}

class FakeDocument implements SseVisibilityTarget {
  visibilityState: string = "visible";
  private readonly listeners = new Set<() => void>();

  addEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.delete(listener);
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  setVisibility(state: "visible" | "hidden"): void {
    this.visibilityState = state;
    for (const fn of [...this.listeners]) {
      fn();
    }
  }
}

class FakeWindow implements SseWindowTarget {
  private readonly pageShowListeners = new Set<(event: SsePageShowEventLike) => void>();
  private readonly onlineListeners = new Set<() => void>();

  addEventListener(type: "pageshow", listener: (event: SsePageShowEventLike) => void): void;
  addEventListener(type: "online", listener: () => void): void;
  addEventListener(type: "pageshow" | "online", listener: unknown): void {
    if (type === "pageshow") {
      this.pageShowListeners.add(listener as (event: SsePageShowEventLike) => void);
    } else {
      this.onlineListeners.add(listener as () => void);
    }
  }

  removeEventListener(type: "pageshow", listener: (event: SsePageShowEventLike) => void): void;
  removeEventListener(type: "online", listener: () => void): void;
  removeEventListener(type: "pageshow" | "online", listener: unknown): void {
    if (type === "pageshow") {
      this.pageShowListeners.delete(listener as (event: SsePageShowEventLike) => void);
    } else {
      this.onlineListeners.delete(listener as () => void);
    }
  }

  listenerCount(): number {
    return this.pageShowListeners.size + this.onlineListeners.size;
  }

  emitPageShow(persisted: boolean): void {
    for (const fn of [...this.pageShowListeners]) {
      fn({ persisted });
    }
  }

  emitOnline(): void {
    for (const fn of [...this.onlineListeners]) {
      fn();
    }
  }
}

class FakeScheduler {
  nowMs: number;
  private nextId = 1;
  private readonly tasks = new Map<number, { fireAt: number; cb: () => void }>();

  constructor(initialNow = 10_000) {
    this.nowMs = initialNow;
  }

  readonly now = (): number => this.nowMs;

  readonly timers: SseTimerApi = {
    setTimeout: (cb, delayMs) => {
      const id = this.nextId++;
      this.tasks.set(id, { fireAt: this.nowMs + delayMs, cb });
      return id;
    },
    clearTimeout: (handle) => {
      this.tasks.delete(handle as number);
    },
  };

  pendingCount(): number {
    return this.tasks.size;
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, task] of this.tasks) {
        if (task.fireAt <= target && task.fireAt < earliestAt) {
          earliestAt = task.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const task = this.tasks.get(earliestId)!;
      this.tasks.delete(earliestId);
      this.nowMs = task.fireAt;
      task.cb();
    }
    this.nowMs = target;
  }
}

function createHarness(initialNow = 10_000) {
  const scheduler = new FakeScheduler(initialNow);
  const doc = new FakeDocument();
  const win = new FakeWindow();
  const sources: FakeEventSource[] = [];
  const states: SseConnectionState[] = [];
  const chats: string[] = [];
  const serverErrors: StructuredSseError[] = [];

  const controller = createPaneSseController({
    url: "/api/panes/p1/events",
    doc,
    win,
    timers: scheduler.timers,
    now: scheduler.now,
    createEventSource: (url) => {
      const es = new FakeEventSource(url);
      sources.push(es);
      return es;
    },
    onStateChange: (s) => states.push(s),
    onChatData: (raw) => chats.push(raw),
    onServerError: (err) => serverErrors.push(err),
  });

  return { scheduler, doc, win, sources, states, chats, serverErrors, controller };
}

describe("SSE lifecycle pure helpers", () => {
  it("exports expected timing constants", () => {
    expect(SSE_RECONNECT_GRACE_MS).toBe(2_500);
    expect(STALE_SSE_MS).toBe(20_000);
  });

  it("suppresses reconnect grace timer only when visibilityState is hidden", () => {
    expect(shouldArmReconnectGraceTimer("hidden")).toBe(false);
    expect(shouldArmReconnectGraceTimer("visible")).toBe(true);
    expect(shouldArmReconnectGraceTimer("prerender")).toBe(true);
    expect(shouldArmReconnectGraceTimer(undefined)).toBe(true);
  });

  it("decides resume reconnection strictly from readyState, sseState, staleness, and transport error", () => {
    // Healthy fresh OPEN stream -> no reconnect churn
    expect(
      shouldReconnectSseOnResume({
        readyState: EVENT_SOURCE_OPEN,
        sseState: "open",
        lastActivityAt: 10_000,
        now: 30_000, // exactly STALE_SSE_MS (20_000ms) -> still fresh
      }),
    ).toBe(false);

    // Stale (> 20_000ms) -> reconnect immediately
    expect(
      shouldReconnectSseOnResume({
        readyState: EVENT_SOURCE_OPEN,
        sseState: "open",
        lastActivityAt: 10_000,
        now: 30_001,
      }),
    ).toBe(true);

    // readyState !== OPEN -> reconnect immediately
    expect(
      shouldReconnectSseOnResume({
        readyState: EVENT_SOURCE_CONNECTING,
        sseState: "open",
        lastActivityAt: 29_900,
        now: 30_000,
      }),
    ).toBe(true);
    expect(
      shouldReconnectSseOnResume({
        readyState: EVENT_SOURCE_CLOSED,
        sseState: "open",
        lastActivityAt: 29_900,
        now: 30_000,
      }),
    ).toBe(true);

    // sseState !== "open" -> reconnect immediately
    expect(
      shouldReconnectSseOnResume({
        readyState: EVENT_SOURCE_OPEN,
        sseState: "reconnecting",
        lastActivityAt: 29_900,
        now: 30_000,
      }),
    ).toBe(true);
    expect(
      shouldReconnectSseOnResume({
        readyState: EVENT_SOURCE_OPEN,
        sseState: "connecting",
        lastActivityAt: 29_900,
        now: 30_000,
      }),
    ).toBe(true);

    // Unrecovered transport error -> reconnect immediately
    expect(
      shouldReconnectSseOnResume({
        readyState: EVENT_SOURCE_OPEN,
        sseState: "open",
        lastActivityAt: 29_900,
        now: 30_000,
        hadTransportError: true,
      }),
    ).toBe(true);
  });

  it("parses structured server SSE errors and ignores transport errors", () => {
    expect(parseStructuredSseError({})).toBeNull();
    expect(parseStructuredSseError({ data: "" })).toBeNull();
    expect(parseStructuredSseError({ data: "not-json" })).toBeNull();
    expect(parseStructuredSseError({ data: JSON.stringify({ status: 500 }) })).toBeNull();
    expect(parseStructuredSseError({ data: JSON.stringify({ error: "Pane not found", status: 404 }) })).toEqual({
      error: "Pane not found",
      status: 404,
    });
    expect(parseStructuredSseError({ data: JSON.stringify({ error: "Daemon offline" }) })).toEqual({
      error: "Daemon offline",
    });
  });
});

describe("createPaneSseController", () => {
  it("does not arm or surface reconnecting state on transport error while document is hidden", () => {
    const h = createHarness();
    expect(h.sources).toHaveLength(1);
    const es1 = h.sources[0]!;
    es1.emitOpen();
    expect(h.controller.getState()).toBe("open");

    h.doc.setVisibility("hidden");
    es1.emitTransportError(EVENT_SOURCE_CONNECTING);

    expect(h.scheduler.pendingCount()).toBe(0);
    h.scheduler.advance(10_000);
    expect(h.controller.getState()).toBe("open");
    expect(h.states).not.toContain("reconnecting");
    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: h.controller.getState(),
        chatError: null,
        refreshing: false,
      }),
    ).toBeNull();

    h.controller.dispose();
  });

  it("cancels a pending visible grace timer if the tab hides before 2,500ms", () => {
    const h = createHarness();
    const es1 = h.sources[0]!;
    es1.emitOpen();

    // Error while visible arms the 2,500ms grace timer
    es1.emitTransportError(EVENT_SOURCE_CONNECTING);
    expect(h.scheduler.pendingCount()).toBe(1);

    // Hide after 1,000ms -> timer must be cleared so background tab never flips to reconnecting
    h.scheduler.advance(1_000);
    h.doc.setVisibility("hidden");
    expect(h.scheduler.pendingCount()).toBe(0);

    h.scheduler.advance(5_000);
    expect(h.controller.getState()).toBe("open");
    expect(h.states).not.toContain("reconnecting");

    h.controller.dispose();
  });

  it("reconnects immediately on visibilitychange -> visible when readyState !== OPEN and recovers cleanly without pill flash", () => {
    const h = createHarness();
    const es1 = h.sources[0]!;
    es1.emitOpen();

    h.doc.setVisibility("hidden");
    es1.emitTransportError(EVENT_SOURCE_CONNECTING);
    h.scheduler.advance(1_500);

    // Returning to visible recreates EventSource immediately with sseState = "connecting" (no pill flash)
    h.doc.setVisibility("visible");
    expect(h.sources).toHaveLength(2);
    expect(es1.closed).toBe(true);
    expect(es1.listenerCount()).toBe(0);
    expect(h.controller.getState()).toBe("connecting");
    expect(h.scheduler.pendingCount()).toBe(1);
    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: h.controller.getState(),
        chatError: null,
        refreshing: false,
      }),
    ).toBeNull();

    // Fast recovery (< 2,500ms) cancels grace timer and returns to "open" with zero "reconnecting" flash
    h.scheduler.advance(300);
    const es2 = h.sources[1]!;
    es2.emitOpen();
    expect(h.controller.getState()).toBe("open");
    expect(h.scheduler.pendingCount()).toBe(0);

    h.scheduler.advance(5_000);
    expect(h.states).not.toContain("reconnecting");

    h.controller.dispose();
  });

  it("surfaces reconnecting pill after a fresh 2,500ms grace timer if resume reconnect stays broken", () => {
    const h = createHarness();
    const es1 = h.sources[0]!;
    es1.emitOpen();

    h.doc.setVisibility("hidden");
    es1.emitTransportError(EVENT_SOURCE_CLOSED);
    h.scheduler.advance(5_000);

    // Return to visible -> immediate silent reconnect + fresh 2,500ms grace timer
    h.doc.setVisibility("visible");
    expect(h.sources).toHaveLength(2);
    const es2 = h.sources[1]!;
    expect(h.controller.getState()).toBe("connecting");

    // Repeated 500ms transport errors must NOT postpone the 2,500ms grace timer
    for (let i = 0; i < 4; i++) {
      h.scheduler.advance(500);
      es2.emitTransportError(EVENT_SOURCE_CONNECTING);
      expect(h.controller.getState()).toBe("connecting");
    }
    expect(h.scheduler.nowMs).toBe(17_000); // 2,000ms elapsed since resume

    h.scheduler.advance(499);
    expect(h.controller.getState()).toBe("connecting");

    h.scheduler.advance(1);
    expect(h.controller.getState()).toBe("reconnecting");
    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: h.controller.getState(),
        chatError: null,
        refreshing: false,
      })?.statusText,
    ).toBe("Reconnecting");

    h.controller.dispose();
  });

  it("reconnects immediately on visibilitychange when sseState is already reconnecting", () => {
    const h = createHarness();
    const es1 = h.sources[0]!;
    es1.emitOpen();

    // Break while visible and wait > 2,500ms so sseState is "reconnecting"
    es1.emitTransportError(EVENT_SOURCE_CONNECTING);
    h.scheduler.advance(SSE_RECONNECT_GRACE_MS);
    expect(h.controller.getState()).toBe("reconnecting");

    // Hide and return -> clears stale pill to "connecting" and immediately recreates EventSource
    h.doc.setVisibility("hidden");
    h.scheduler.advance(1_000);
    h.doc.setVisibility("visible");

    expect(h.sources).toHaveLength(2);
    expect(es1.closed).toBe(true);
    expect(h.controller.getState()).toBe("connecting");
    expect(h.scheduler.pendingCount()).toBe(1);

    h.controller.dispose();
  });

  it("reconnects on resume when OPEN stream is stale (> 20,000ms), and does NOT churn a fresh OPEN stream", () => {
    const h = createHarness(100_000);
    const es1 = h.sources[0]!;
    es1.emitOpen();
    expect(h.controller.getLastActivityAt()).toBe(100_000);

    // 15s later a keepalive ping refreshes lastActivityAt
    h.scheduler.advance(15_000);
    es1.emitPing();
    expect(h.controller.getLastActivityAt()).toBe(115_000);

    // Return to visible 20,000ms after last ping (exactly STALE_SSE_MS) -> still fresh, no churn!
    h.doc.setVisibility("hidden");
    h.scheduler.advance(STALE_SSE_MS);
    h.doc.setVisibility("visible");
    expect(h.sources).toHaveLength(1);
    expect(es1.closed).toBe(false);
    expect(h.controller.getState()).toBe("open");

    // Receiving chat also refreshes lastActivityAt
    es1.emitChat({ pane: { id: "p1" }, entries: [] });
    expect(h.chats).toHaveLength(1);
    expect(h.controller.getLastActivityAt()).toBe(135_000);

    // Structured server error also refreshes lastActivityAt
    h.scheduler.advance(10_000);
    es1.emitStructuredError({ error: "Pane temporarily unavailable", status: 503 });
    expect(h.serverErrors).toEqual([{ error: "Pane temporarily unavailable", status: 503 }]);
    expect(h.controller.getLastActivityAt()).toBe(145_000);
    expect(h.controller.getState()).toBe("open");

    // Now advance 20,001ms with zero activity (blackholed TCP while suspended) -> stale -> reconnect!
    h.doc.setVisibility("hidden");
    h.scheduler.advance(STALE_SSE_MS + 1);
    h.doc.setVisibility("visible");

    expect(h.sources).toHaveLength(2);
    expect(es1.closed).toBe(true);
    expect(h.controller.getState()).toBe("connecting");
    expect(h.scheduler.pendingCount()).toBe(1);

    h.controller.dispose();
  });

  it("handles pageshow (persisted only) and online resume events without churning healthy fresh streams", () => {
    const h = createHarness(50_000);
    const es1 = h.sources[0]!;
    es1.emitOpen();

    // Fresh OPEN stream ignores persisted pageshow and online
    h.scheduler.advance(5_000);
    h.win.emitPageShow(true);
    h.win.emitOnline();
    expect(h.sources).toHaveLength(1);
    expect(es1.closed).toBe(false);

    // Non-persisted pageshow does NOT trigger reconnect even when stale
    h.scheduler.advance(STALE_SSE_MS + 1);
    h.win.emitPageShow(false);
    expect(h.sources).toHaveLength(1);

    // Persisted pageshow triggers immediate reconnect when stale
    h.win.emitPageShow(true);
    expect(h.sources).toHaveLength(2);
    expect(es1.closed).toBe(true);
    const es2 = h.sources[1]!;
    es2.emitOpen();
    expect(h.controller.getState()).toBe("open");

    // online triggers immediate reconnect when readyState !== OPEN
    es2.emitTransportError(EVENT_SOURCE_CONNECTING);
    h.win.emitOnline();
    expect(h.sources).toHaveLength(3);
    expect(es2.closed).toBe(true);
    expect(h.controller.getState()).toBe("connecting");

    // online while hidden does NOT arm grace timer or flip to reconnecting
    const es3 = h.sources[2]!;
    es3.emitOpen();
    h.doc.setVisibility("hidden");
    es3.emitTransportError(EVENT_SOURCE_CONNECTING);
    h.win.emitOnline();
    expect(h.sources).toHaveLength(4);
    expect(h.scheduler.pendingCount()).toBe(0);
    h.scheduler.advance(10_000);
    expect(h.controller.getState()).toBe("connecting");
    expect(h.states).not.toContain("reconnecting");

    h.controller.dispose();
  });

  it("cleans up listeners/timers and ignores stale callbacks from closed EventSource instances and after dispose", () => {
    const h = createHarness();
    const es1 = h.sources[0]!;
    es1.emitOpen();

    // Force reconnect to create es2
    h.controller.reconnect({ armGraceTimer: true });
    expect(h.sources).toHaveLength(2);
    const es2 = h.sources[1]!;
    expect(es1.closed).toBe(true);
    expect(es1.listenerCount()).toBe(0);

    // Late events emitted on closed es1 must have zero effect
    es1.emitChat({ stale: true });
    es1.emitStructuredError({ error: "stale error", status: 404 });
    es1.emitOpen();
    expect(h.chats).toHaveLength(0);
    expect(h.serverErrors).toHaveLength(0);
    expect(h.controller.getState()).toBe("connecting");

    // Dispose cleans up es2, document/window listeners, and pending grace timer
    expect(h.scheduler.pendingCount()).toBe(1);
    expect(h.doc.listenerCount()).toBe(1);
    expect(h.win.listenerCount()).toBe(2);

    h.controller.dispose();
    expect(es2.closed).toBe(true);
    expect(es2.listenerCount()).toBe(0);
    expect(h.scheduler.pendingCount()).toBe(0);
    expect(h.doc.listenerCount()).toBe(0);
    expect(h.win.listenerCount()).toBe(0);

    // Subsequent events after dispose do nothing
    const stateCountAfterDispose = h.states.length;
    h.doc.setVisibility("visible");
    h.win.emitPageShow(true);
    h.win.emitOnline();
    h.scheduler.advance(10_000);
    expect(h.sources).toHaveLength(2);
    expect(h.states).toHaveLength(stateCountAfterDispose);
  });
});
