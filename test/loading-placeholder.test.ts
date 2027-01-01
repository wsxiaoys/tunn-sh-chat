import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatResponse } from "../src/types.ts";
import {
  isWaitingForInitialChat,
  LOADING_PLACEHOLDER_DELAY_MS,
  type LoadingPlaceholderInput,
  type LoadingPlaceholderTimerApi,
  resolveEmptyStateKind,
  scheduleLoadingPlaceholder,
  shouldShowLoadingPlaceholder,
} from "../web/src/App.tsx";
import { BoundedLruCache, MAX_PANE_CACHE_SIZE } from "../web/src/pane-cache.ts";

interface ScheduledTask {
  id: number;
  runAt: number;
  cancelled: boolean;
  callback: () => void;
}

function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  let armedCount = 0;
  let clearedCount = 0;
  const tasks: ScheduledTask[] = [];

  const api: LoadingPlaceholderTimerApi = {
    setTimeout(callback, delayMs) {
      armedCount += 1;
      const task: ScheduledTask = {
        id: nextId++,
        runAt: now + delayMs,
        cancelled: false,
        callback,
      };
      tasks.push(task);
      return task.id;
    },
    clearTimeout(handle) {
      clearedCount += 1;
      const task = tasks.find((t) => t.id === handle);
      if (task) task.cancelled = true;
    },
  };

  const advanceBy = (ms: number) => {
    const target = now + ms;
    while (true) {
      const next = tasks
        .filter((t) => !t.cancelled && t.runAt <= target)
        .sort((a, b) => a.runAt - b.runAt || a.id - b.id)[0];
      if (!next) break;
      now = next.runAt;
      next.cancelled = true;
      next.callback();
    }
    now = target;
  };

  return {
    api,
    advanceBy,
    get armedCount() {
      return armedCount;
    },
    get clearedCount() {
      return clearedCount;
    },
    get pendingCount() {
      return tasks.filter((t) => !t.cancelled).length;
    },
  };
}

/**
 * Deterministic mirror of the `useDelayedLoadingPlaceholder` lifecycle using the exact
 * `scheduleLoadingPlaceholder` and `shouldShowLoadingPlaceholder` functions used by App.tsx.
 */
function createPlaceholderHarness(
  timers: LoadingPlaceholderTimerApi,
  delayMs: number = LOADING_PLACEHOLDER_DELAY_MS,
) {
  let input: LoadingPlaceholderInput = {
    paneId: null,
    hasChat: false,
    chatError: null,
    daemonOffline: false,
  };
  let elapsedPaneId: string | null = null;
  let cleanup: () => void = () => {};
  let prevPaneId: string | null = null;
  let prevWaiting = false;
  let showCount = 0;

  const update = (next: LoadingPlaceholderInput) => {
    input = next;
    const waiting = isWaitingForInitialChat(input);

    // Synchronous frame-0 guard (matches useDelayedLoadingPlaceholder)
    if (elapsedPaneId !== null && (!waiting || elapsedPaneId !== input.paneId)) {
      elapsedPaneId = null;
    }

    // Effect re-runs when [paneId, waiting] changes
    if (input.paneId !== prevPaneId || waiting !== prevWaiting) {
      cleanup();
      cleanup = () => {};
      prevPaneId = input.paneId;
      prevWaiting = waiting;
      if (waiting && input.paneId) {
        elapsedPaneId = null;
        cleanup = scheduleLoadingPlaceholder(
          { paneId: input.paneId, hasChat: false, chatError: null, daemonOffline: false },
          (readyPaneId) => {
            elapsedPaneId = readyPaneId;
            showCount += 1;
          },
          delayMs,
          timers,
        );
      } else {
        elapsedPaneId = null;
      }
    }
  };

  const unmount = () => {
    cleanup();
    cleanup = () => {};
  };

  return {
    update,
    unmount,
    get isVisible() {
      return shouldShowLoadingPlaceholder(input, elapsedPaneId);
    },
    get showCount() {
      return showCount;
    },
  };
}

function makeChatResponse(
  paneId: string,
  overrides: Partial<ChatResponse> = {},
): ChatResponse {
  return {
    pane: {
      id: paneId,
      app: "claude",
      workspace: "ws1",
      workspace_label: "Workspace",
      title: "Claude",
      cwd: "/repo",
      cwd_label: "repo",
      active: true,
      agent: { id: "claude", name: "Claude Code" },
      status: "idle",
      status_msg: "",
      has_transcript: true,
    },
    from: "record",
    conversation: "conv-1",
    fresh: true,
    before: null,
    after: null,
    entries: [{ type: "text", id: "e1", at: 1_000, text: "Hello!" }],
    question: null,
    updated_at: 1_000,
    ...overrides,
  };
}

describe("delayed loading placeholder", () => {
  it("exports LOADING_PLACEHOLDER_DELAY_MS = 250", () => {
    expect(LOADING_PLACEHOLDER_DELAY_MS).toBe(250);
  });

  it("fast load (<250ms): suppresses placeholder and cancels timer when chat arrives early", () => {
    const timers = createFakeTimers();
    const harness = createPlaceholderHarness(timers.api);

    // Cold load of uncached pane
    harness.update({
      paneId: "pane-fast",
      hasChat: false,
      chatError: null,
      daemonOffline: false,
    });

    expect(harness.isVisible).toBe(false);
    expect(
      resolveEmptyStateKind({
        paneId: "pane-fast",
        chat: null,
        chatError: null,
        daemonOffline: false,
        showLoadingPlaceholder: harness.isVisible,
      }),
    ).toBe("loading-hidden");
    expect(timers.armedCount).toBe(1);
    expect(timers.pendingCount).toBe(1);

    // Still hidden before 250ms
    timers.advanceBy(120);
    expect(harness.isVisible).toBe(false);

    // Snapshot arrives at 120ms
    harness.update({
      paneId: "pane-fast",
      hasChat: true,
      chatError: null,
      daemonOffline: false,
    });
    expect(harness.isVisible).toBe(false);
    expect(timers.pendingCount).toBe(0);
    expect(timers.clearedCount).toBe(1);

    // Advancing well past 250ms never triggers placeholder
    timers.advanceBy(500);
    expect(harness.isVisible).toBe(false);
    expect(harness.showCount).toBe(0);
  });

  it("slow load (>=250ms): hides placeholder until 250ms, then shows and clears immediately on arrival", () => {
    const timers = createFakeTimers();
    const harness = createPlaceholderHarness(timers.api);

    harness.update({
      paneId: "pane-slow",
      hasChat: false,
      chatError: null,
      daemonOffline: false,
    });

    // Hidden through 249ms
    timers.advanceBy(249);
    expect(harness.isVisible).toBe(false);
    expect(
      resolveEmptyStateKind({
        paneId: "pane-slow",
        chat: null,
        chatError: null,
        daemonOffline: false,
        showLoadingPlaceholder: harness.isVisible,
      }),
    ).toBe("loading-hidden");

    // Appears at 250ms
    timers.advanceBy(1);
    expect(harness.isVisible).toBe(true);
    expect(harness.showCount).toBe(1);
    expect(
      resolveEmptyStateKind({
        paneId: "pane-slow",
        chat: null,
        chatError: null,
        daemonOffline: false,
        showLoadingPlaceholder: harness.isVisible,
      }),
    ).toBe("loading");

    // Disappears immediately once chat arrives at 400ms
    timers.advanceBy(150);
    harness.update({
      paneId: "pane-slow",
      hasChat: true,
      chatError: null,
      daemonOffline: false,
    });
    expect(harness.isVisible).toBe(false);
  });

  it("pane switch resets timer both before and after 250ms, and unmount cancels cleanly", () => {
    const timers = createFakeTimers();
    const harness = createPlaceholderHarness(timers.api);

    // Start loading pane-a at t=0
    harness.update({
      paneId: "pane-a",
      hasChat: false,
      chatError: null,
      daemonOffline: false,
    });
    timers.advanceBy(180);
    expect(harness.isVisible).toBe(false);

    // Switch to uncached pane-b at t=180ms -> pane-a timer cancelled, fresh 250ms for pane-b
    harness.update({
      paneId: "pane-b",
      hasChat: false,
      chatError: null,
      daemonOffline: false,
    });
    expect(harness.isVisible).toBe(false);
    expect(timers.armedCount).toBe(2);
    expect(timers.pendingCount).toBe(1);

    // At t=250ms (70ms into pane-b), old pane-a timer must NOT have fired
    timers.advanceBy(70);
    expect(harness.isVisible).toBe(false);

    // At t=429ms (249ms into pane-b), still hidden
    timers.advanceBy(179);
    expect(harness.isVisible).toBe(false);

    // At t=430ms (250ms into pane-b), placeholder appears for pane-b
    timers.advanceBy(1);
    expect(harness.isVisible).toBe(true);

    // Verify frame-0 stale-pane guard: switching from elapsed pane-b to uncached pane-c
    expect(
      shouldShowLoadingPlaceholder(
        { paneId: "pane-c", hasChat: false, chatError: null, daemonOffline: false },
        "pane-b",
      ),
    ).toBe(false);

    harness.update({
      paneId: "pane-c",
      hasChat: false,
      chatError: null,
      daemonOffline: false,
    });
    expect(harness.isVisible).toBe(false);
    expect(timers.pendingCount).toBe(1);

    // Unmount cancels pending timer cleanly
    harness.unmount();
    expect(timers.pendingCount).toBe(0);
    timers.advanceBy(500);
    expect(harness.isVisible).toBe(false);
  });

  it("cached revisit renders immediately with zero delay and never arms loading timer", () => {
    const timers = createFakeTimers();
    const harness = createPlaceholderHarness(timers.api);
    const cache = new BoundedLruCache<string, ChatResponse>(MAX_PANE_CACHE_SIZE);

    const cachedA = makeChatResponse("pane-a");
    cache.set("pane-a", cachedA);

    // Visit uncached pane-b first, let it load
    harness.update({
      paneId: "pane-b",
      hasChat: false,
      chatError: null,
      daemonOffline: false,
    });
    expect(timers.armedCount).toBe(1);
    harness.update({
      paneId: "pane-b",
      hasChat: true,
      chatError: null,
      daemonOffline: false,
    });
    expect(timers.pendingCount).toBe(0);

    // Switch back to cached pane-a -> hydrated synchronously via cache.peek("pane-a")
    const hydrated = cache.peek("pane-a") ?? null;
    expect(hydrated).toBe(cachedA);
    harness.update({
      paneId: "pane-a",
      hasChat: hydrated !== null,
      chatError: null,
      daemonOffline: false,
    });

    expect(harness.isVisible).toBe(false);
    expect(timers.armedCount).toBe(1); // Never armed a timer for cached pane-a
    expect(timers.pendingCount).toBe(0);

    timers.advanceBy(500);
    expect(harness.isVisible).toBe(false);
    expect(harness.showCount).toBe(0);
  });

  it("error states and loaded empty states render immediately with zero delay", () => {
    const timers = createFakeTimers();
    const harness = createPlaceholderHarness(timers.api);

    // 1. chatError renders immediately and cancels any in-flight loading timer
    harness.update({
      paneId: "pane-err",
      hasChat: false,
      chatError: null,
      daemonOffline: false,
    });
    expect(timers.pendingCount).toBe(1);

    harness.update({
      paneId: "pane-err",
      hasChat: false,
      chatError: "Pane not found",
      daemonOffline: false,
    });
    expect(timers.pendingCount).toBe(0);
    expect(harness.isVisible).toBe(false);
    expect(
      resolveEmptyStateKind({
        paneId: "pane-err",
        chat: null,
        chatError: "Pane not found",
        daemonOffline: false,
        showLoadingPlaceholder: false,
      }),
    ).toBe("error");

    // 2. sock_connected: false (daemon offline) renders immediately without arming timer
    const armedBefore = timers.armedCount;
    harness.update({
      paneId: "pane-offline",
      hasChat: false,
      chatError: null,
      daemonOffline: true,
    });
    expect(timers.armedCount).toBe(armedBefore);
    expect(
      resolveEmptyStateKind({
        paneId: "pane-offline",
        chat: null,
        chatError: null,
        daemonOffline: true,
        showLoadingPlaceholder: false,
      }),
    ).toBe("daemon-offline");

    // 3. No pane selected renders immediately
    expect(
      resolveEmptyStateKind({
        paneId: null,
        chat: null,
        chatError: null,
        daemonOffline: false,
        showLoadingPlaceholder: false,
      }),
    ).toBe("no-pane");

    // 4. Loaded empty states (from === "none" no_agent / no_transcript, and empty conversation)
    expect(
      resolveEmptyStateKind({
        paneId: "pane-shell",
        chat: { from: "none", reason: "no_agent" },
        chatError: null,
        daemonOffline: false,
        showLoadingPlaceholder: false,
      }),
    ).toBe("no-agent");

    expect(
      resolveEmptyStateKind({
        paneId: "pane-fresh",
        chat: { from: "none", reason: "no_transcript" },
        chatError: null,
        daemonOffline: false,
        showLoadingPlaceholder: false,
      }),
    ).toBe("no-transcript");

    expect(
      resolveEmptyStateKind({
        paneId: "pane-empty",
        chat: { from: "record" },
        chatError: null,
        daemonOffline: false,
        showLoadingPlaceholder: false,
      }),
    ).toBe("empty-conversation");
  });

  it("wires useDelayedLoadingPlaceholder and resolveEmptyStateKind in App.tsx", () => {
    const appSource = readFileSync(
      join(import.meta.dir, "..", "web", "src", "App.tsx"),
      "utf8",
    );
    expect(appSource).toContain("LOADING_PLACEHOLDER_DELAY_MS");
    expect(appSource).toContain("useDelayedLoadingPlaceholder");
    expect(appSource).toContain("resolveEmptyStateKind");
    expect(appSource).toContain('case "loading-hidden":');
    expect(appSource).toContain('case "loading":');
  });
});
