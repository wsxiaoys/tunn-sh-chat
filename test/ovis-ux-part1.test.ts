import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatResponse } from "../src/types.ts";
import {
  shouldStopSubagentPolling,
  startSubagentPolling,
} from "../web/src/SubagentView.tsx";
import { deriveWorkingStart } from "../web/src/Timeline.tsx";
import {
  isDocumentHidden,
  subscribeVisibleClock,
  type VisibilityDocumentLike,
} from "../web/src/visible-clock.ts";
import { syncCollapseScrollRestore } from "../web/src/WorkGroup.tsx";

const ROOT = join(import.meta.dir, "..");
const readSrc = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function createFakeDocument(initialState: DocumentVisibilityState = "visible") {
  let state: DocumentVisibilityState = initialState;
  const listeners = new Set<() => void>();

  const doc: VisibilityDocumentLike = {
    get visibilityState() {
      return state;
    },
    addEventListener(type, listener) {
      if (type === "visibilitychange") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "visibilitychange") listeners.delete(listener);
    },
  };

  const setVisibility = (next: DocumentVisibilityState) => {
    state = next;
    for (const listener of [...listeners]) {
      listener();
    }
  };

  return {
    doc,
    setVisibility,
    listenerCount: () => listeners.size,
  };
}

function createFakeIntervals() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();

  const setIntervalImpl = (fn: () => void, ms: number): number => {
    const id = nextId++;
    timers.set(id, { fn, ms });
    return id;
  };

  const clearIntervalImpl = (id: number) => {
    timers.delete(id);
  };

  const fireAll = () => {
    for (const entry of [...timers.values()]) {
      entry.fn();
    }
  };

  return {
    setIntervalImpl,
    clearIntervalImpl,
    fireAll,
    activeCount: () => timers.size,
    intervals: () => [...timers.values()].map((t) => t.ms),
  };
}

function makeChatResponse(conversation = "conv-sub-1"): ChatResponse {
  return {
    pane: {
      id: "p1",
      title: "claude",
      app: "claude",
      workspace: "ws-1",
      workspace_label: "work",
      cwd: "/tmp/proj",
      cwd_label: "proj",
      active: true,
      agent: { id: "claude", name: "Claude Code" },
      status: "working",
      has_transcript: true,
    },
    from: "record",
    before: null,
    question: null,
    conversation,
    entries: [{ id: "1.0", type: "text", at: 1_700_000_000_000, text: "working..." }],
    after: "10",
    fresh: true,
    updated_at: 1_700_000_000_000,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("T-677 Deliverable 1: horizontal overscroll containment", () => {
  it("applies overscroll-behavior-x: contain to all six horizontal-scroll blocks", () => {
    const css = readSrc("web/src/styles.css");
    const selectors = [
      ".code-block pre",
      ".md-table-wrap",
      ".tool-output",
      ".diff-view",
      ".note-output-pre",
      ".question-cmd",
    ];

    for (const selector of selectors) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const matches = [...css.matchAll(new RegExp(`^${escaped}\\s*\\{[^}]+\\}`, "gm"))];
      expect(matches.length, `Missing CSS rule for ${selector}`).toBeGreaterThan(0);
      expect(
        matches.some((m) => m[0].includes("overscroll-behavior-x: contain;")),
        `Expected overscroll-behavior-x: contain on ${selector}`,
      ).toBe(true);
    }
  });
});

describe("T-677 Deliverable 2: visibility-aware shared clock & TimelineList StrictMode workingStart", () => {
  it("ticks while visible, pauses when hidden, and immediately refreshes on visibilitychange -> visible", () => {
    const fakeDoc = createFakeDocument("visible");
    const fakeTimers = createFakeIntervals();
    let clock = 1_000_000;
    const ticks: number[] = [];

    const unsubscribe = subscribeVisibleClock(
      30_000,
      (nowMs) => ticks.push(nowMs),
      {
        doc: fakeDoc.doc,
        now: () => clock,
        setInterval: (fn, ms) =>
          fakeTimers.setIntervalImpl(fn, ms) as unknown as ReturnType<typeof setInterval>,
        clearInterval: (id) => fakeTimers.clearIntervalImpl(id as unknown as number),
      },
    );

    expect(fakeTimers.activeCount()).toBe(1);
    expect(fakeTimers.intervals()).toEqual([30_000]);
    expect(fakeDoc.listenerCount()).toBe(1);

    // Normal visible tick
    clock += 30_000;
    fakeTimers.fireAll();
    expect(ticks).toEqual([1_030_000]);

    // Transition to hidden -> clears timer immediately, no ticks fire while hidden
    fakeDoc.setVisibility("hidden");
    expect(isDocumentHidden(fakeDoc.doc)).toBe(true);
    expect(fakeTimers.activeCount()).toBe(0);
    clock += 120_000;
    fakeTimers.fireAll();
    expect(ticks).toEqual([1_030_000]);

    // Return to visible -> immediately updates nowMs and restarts a single interval
    fakeDoc.setVisibility("visible");
    expect(ticks).toEqual([1_030_000, 1_150_000]);
    expect(fakeTimers.activeCount()).toBe(1);

    // Duplicate visible event must not leak a second interval
    clock += 1_000;
    fakeDoc.setVisibility("visible");
    expect(fakeTimers.activeCount()).toBe(1);
    expect(ticks).toEqual([1_030_000, 1_150_000, 1_151_000]);

    // Regular tick resumes
    clock += 30_000;
    fakeTimers.fireAll();
    expect(ticks).toEqual([1_030_000, 1_150_000, 1_151_000, 1_181_000]);

    // Unsubscribe cleans up timer and listener
    unsubscribe();
    expect(fakeTimers.activeCount()).toBe(0);
    expect(fakeDoc.listenerCount()).toBe(0);

    clock += 30_000;
    fakeDoc.setVisibility("visible");
    expect(ticks).toEqual([1_030_000, 1_150_000, 1_151_000, 1_181_000]);
  });

  it("does not start an interval when subscribed while already hidden until returning to visible", () => {
    const fakeDoc = createFakeDocument("hidden");
    const fakeTimers = createFakeIntervals();
    let clock = 5_000;
    const ticks: number[] = [];

    const unsubscribe = subscribeVisibleClock(
      1_000,
      (nowMs) => ticks.push(nowMs),
      {
        doc: fakeDoc.doc,
        now: () => clock,
        setInterval: (fn, ms) =>
          fakeTimers.setIntervalImpl(fn, ms) as unknown as ReturnType<typeof setInterval>,
        clearInterval: (id) => fakeTimers.clearIntervalImpl(id as unknown as number),
      },
    );

    expect(fakeTimers.activeCount()).toBe(0);
    expect(ticks).toEqual([]);

    clock = 9_500;
    fakeDoc.setVisibility("visible");
    expect(ticks).toEqual([9_500]);
    expect(fakeTimers.activeCount()).toBe(1);

    unsubscribe();
  });

  it("derives WorkingIndicator start time cleanly across pane switches and pending clears without render-phase refs", () => {
    // Starts idle
    const s0 = deriveWorkingStart({ paneId: "p1", startedAt: null }, "p1", false, null, 1000);
    expect(s0).toEqual({ paneId: "p1", startedAt: null });

    // Transitions false -> true with pending message sentAt
    const s1 = deriveWorkingStart(s0, "p1", true, 900, 1000);
    expect(s1).toEqual({ paneId: "p1", startedAt: 900 });

    // Stays stable while working even after pendingMessages clears
    const s2 = deriveWorkingStart(s1, "p1", true, null, 2500);
    expect(s2).toBe(s1);
    expect(s2.startedAt).toBe(900);

    // Switching panes while both are working resets immediately (no cross-pane leak)
    const s3 = deriveWorkingStart(s2, "p2", true, null, 5000);
    expect(s3).toEqual({ paneId: "p2", startedAt: 5000 });

    // Stops working -> clears startedAt
    const s4 = deriveWorkingStart(s3, "p2", false, null, 6000);
    expect(s4).toEqual({ paneId: "p2", startedAt: null });

    // Next turn on same pane seeds from new nowMs (or latestPendingSentAt)
    const s5 = deriveWorkingStart(s4, "p2", true, null, 9000);
    expect(s5).toEqual({ paneId: "p2", startedAt: 9000 });
  });

  it("wires useVisibleClock in TimelineList, WorkingIndicator, and WorkGroup and removes render-phase ref mutations", () => {
    const timelineSrc = readSrc("web/src/Timeline.tsx");
    const workGroupSrc = readSrc("web/src/WorkGroup.tsx");

    expect(timelineSrc).toContain("useVisibleClock(30_000)");
    expect(timelineSrc).toContain("useVisibleClock(1_000, true)");
    expect(timelineSrc).not.toContain("setInterval");
    expect(timelineSrc).not.toContain("workingStartRef");
    expect(timelineSrc).not.toContain("prevPaneIdRef");
    expect(timelineSrc).not.toContain("prevWorkingRef");
    // Anti-trap: WorkingIndicator must never be seeded from chat.worked
    expect(timelineSrc).not.toContain("chat.worked");
    expect(timelineSrc).not.toContain("worked");

    expect(workGroupSrc).toContain("useVisibleClock(1_000, active)");
    expect(workGroupSrc).not.toContain("setInterval");
  });
});

describe("T-677 Deliverable 3: visibility-aware SubagentView polling", () => {
  it("treats both 404 and 410 as terminal stop statuses and keeps 5xx/429 retryable", () => {
    expect(shouldStopSubagentPolling(404)).toBe(true);
    expect(shouldStopSubagentPolling(410)).toBe(true);
    expect(shouldStopSubagentPolling(500)).toBe(false);
    expect(shouldStopSubagentPolling(502)).toBe(false);
    expect(shouldStopSubagentPolling(503)).toBe(false);
    expect(shouldStopSubagentPolling(429)).toBe(false);
  });

  it("pauses 2s polling while hidden, refreshes immediately on visible, and deduplicates in-flight requests", async () => {
    const fakeDoc = createFakeDocument("visible");
    const fakeTimers = createFakeIntervals();
    let fetchCount = 0;
    const received: ChatResponse[] = [];
    const errors: string[] = [];

    let resolvePending: ((res: Response) => void) | null = null;
    let holdNextFetch = false;

    const fetchImpl = async () => {
      fetchCount += 1;
      if (holdNextFetch) {
        holdNextFetch = false;
        return new Promise<Response>((resolve) => {
          resolvePending = resolve;
        });
      }
      return Response.json(makeChatResponse(`conv-${fetchCount}`));
    };

    const stop = startSubagentPolling({
      paneId: "p1",
      taskId: "h1",
      isRunning: true,
      doc: fakeDoc.doc,
      setIntervalImpl: fakeTimers.setIntervalImpl,
      clearIntervalImpl: fakeTimers.clearIntervalImpl,
      fetchImpl,
      onData: (json) => received.push(json),
      onError: (msg) => errors.push(msg),
    });

    await flushMicrotasks();
    expect(fetchCount).toBe(1);
    expect(received).toHaveLength(1);
    expect(fakeTimers.activeCount()).toBe(1);
    expect(fakeTimers.intervals()).toEqual([2_000]);

    // Hidden pauses polling completely
    fakeDoc.setVisibility("hidden");
    expect(fakeTimers.activeCount()).toBe(0);
    fakeTimers.fireAll();
    await flushMicrotasks();
    expect(fetchCount).toBe(1);

    // Returning to visible immediately calls load() and resumes 2s interval
    holdNextFetch = true;
    fakeDoc.setVisibility("visible");
    expect(fetchCount).toBe(2);
    expect(fakeTimers.activeCount()).toBe(1);

    // While fetch #2 is still in flight, interval & visibilitychange must NOT start a duplicate fetch
    fakeTimers.fireAll();
    fakeDoc.setVisibility("visible");
    expect(fetchCount).toBe(2);

    // Complete fetch #2 -> next interval tick fetches #3 cleanly
    resolvePending!(Response.json(makeChatResponse("conv-2")));
    await flushMicrotasks();
    expect(received).toHaveLength(2);

    fakeTimers.fireAll();
    await flushMicrotasks();
    expect(fetchCount).toBe(3);
    expect(received).toHaveLength(3);
    expect(errors).toEqual([]);

    stop();
    expect(fakeTimers.activeCount()).toBe(0);
    expect(fakeDoc.listenerCount()).toBe(0);
  });

  it("permanently stops on 404 and 410 even after subsequent hidden -> visible transitions", async () => {
    for (const terminalStatus of [404, 410] as const) {
      const fakeDoc = createFakeDocument("visible");
      const fakeTimers = createFakeIntervals();
      let fetchCount = 0;
      const errors: string[] = [];

      const stop = startSubagentPolling({
        paneId: "p1",
        taskId: `h-${terminalStatus}`,
        isRunning: true,
        doc: fakeDoc.doc,
        setIntervalImpl: fakeTimers.setIntervalImpl,
        clearIntervalImpl: fakeTimers.clearIntervalImpl,
        fetchImpl: async () => {
          fetchCount += 1;
          return Response.json(
            { error: `gone (${terminalStatus})` },
            { status: terminalStatus },
          );
        },
        onData: () => {},
        onError: (msg) => errors.push(msg),
      });

      await flushMicrotasks();
      expect(fetchCount).toBe(1);
      expect(fakeTimers.activeCount()).toBe(0);
      expect(errors).toEqual([`gone (${terminalStatus})`]);

      // Subsequent hidden -> visible must NOT restart polling or call load()
      fakeDoc.setVisibility("hidden");
      fakeDoc.setVisibility("visible");
      fakeTimers.fireAll();
      await flushMicrotasks();
      expect(fetchCount).toBe(1);
      expect(fakeTimers.activeCount()).toBe(0);

      stop();
    }
  });

  it("keeps polling retryable after transient 503 and aborts in-flight fetch on cleanup", async () => {
    const fakeDoc = createFakeDocument("visible");
    const fakeTimers = createFakeIntervals();
    let fetchCount = 0;
    let aborted = false;
    const received: ChatResponse[] = [];
    const errors: string[] = [];

    const stop = startSubagentPolling({
      paneId: "p1",
      taskId: "h-503",
      isRunning: true,
      doc: fakeDoc.doc,
      setIntervalImpl: fakeTimers.setIntervalImpl,
      clearIntervalImpl: fakeTimers.clearIntervalImpl,
      fetchImpl: async (_url, init) => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return Response.json({ error: "temporary" }, { status: 503 });
        }
        if (fetchCount === 2) {
          return Response.json(makeChatResponse("conv-recovered"));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
      onData: (json) => received.push(json),
      onError: (msg) => errors.push(msg),
    });

    await flushMicrotasks();
    expect(errors).toEqual(["temporary"]);
    expect(fakeTimers.activeCount()).toBe(1);

    // Hide & resume -> recovers cleanly
    fakeDoc.setVisibility("hidden");
    expect(fakeTimers.activeCount()).toBe(0);
    fakeDoc.setVisibility("visible");
    await flushMicrotasks();
    expect(received).toHaveLength(1);
    expect(fakeTimers.activeCount()).toBe(1);

    // Start in-flight fetch #3 then dispose -> must abort
    fakeTimers.fireAll();
    expect(fetchCount).toBe(3);
    stop();
    expect(aborted).toBe(true);
    expect(fakeTimers.activeCount()).toBe(0);
    expect(fakeDoc.listenerCount()).toBe(0);
  });
});

describe("T-677 Deliverable 4: collapse scroll-restore for bottom-toggle blocks", () => {
  it("calls scrollIntoView({ block: 'nearest' }) strictly on expanded: true -> false", () => {
    const calls: Array<ScrollIntoViewOptions | boolean | undefined> = [];
    const el = {
      scrollIntoView(arg?: ScrollIntoViewOptions | boolean) {
        calls.push(arg);
      },
    };

    // Initial mount (false -> false): never scrolls
    let prev = false;
    prev = syncCollapseScrollRestore(prev, false, el);
    expect(prev).toBe(false);
    expect(calls).toEqual([]);

    // Expand (false -> true): never scrolls
    prev = syncCollapseScrollRestore(prev, true, el);
    expect(prev).toBe(true);
    expect(calls).toEqual([]);

    // Re-render while expanded (true -> true): never scrolls
    prev = syncCollapseScrollRestore(prev, true, el);
    expect(prev).toBe(true);
    expect(calls).toEqual([]);

    // Collapse (true -> false): restores top header into view
    prev = syncCollapseScrollRestore(prev, false, el);
    expect(prev).toBe(false);
    expect(calls).toEqual([{ block: "nearest" }]);

    // Re-render while collapsed (false -> false): never scrolls
    prev = syncCollapseScrollRestore(prev, false, el);
    expect(prev).toBe(false);
    expect(calls).toEqual([{ block: "nearest" }]);

    // Second expand -> collapse cycle
    prev = syncCollapseScrollRestore(prev, true, el);
    expect(calls).toEqual([{ block: "nearest" }]);
    prev = syncCollapseScrollRestore(prev, false, el);
    expect(calls).toEqual([{ block: "nearest" }, { block: "nearest" }]);
  });

  it("wires collapse scroll-restore into UserMessage and ThinkingStep, and NOT WorkGroup main toggle", () => {
    const timelineSrc = readSrc("web/src/Timeline.tsx");
    const workGroupSrc = readSrc("web/src/WorkGroup.tsx");

    // UserMessage uses rootRef + syncCollapseScrollRestore on [expanded]
    const userMsgBlock =
      timelineSrc.match(/function UserMessage\([\s\S]*?\nfunction AssistantMessage/)?.[0] ?? "";
    expect(userMsgBlock).toContain("syncCollapseScrollRestore");
    expect(userMsgBlock).toContain("className=\"msg-user-row\" ref={rootRef}");

    // ThinkingStep uses rootRef + syncCollapseScrollRestore on [expanded]
    const thinkingBlock =
      workGroupSrc.match(/function ThinkingStep\([\s\S]*?\nfunction areWorkEntriesEqual/)?.[0] ?? "";
    expect(thinkingBlock).toContain("syncCollapseScrollRestore");
    expect(thinkingBlock).toContain("className=\"work-thinking\" ref={rootRef}");

    // WorkGroup main toggle must NOT call scrollIntoView or syncCollapseScrollRestore
    const workGroupBlock =
      workGroupSrc.match(/export const WorkGroup = React\.memo\([\s\S]*$/)?.[0] ?? "";
    expect(workGroupBlock).not.toContain("scrollIntoView");
    expect(workGroupBlock).not.toContain("syncCollapseScrollRestore");
  });
});
