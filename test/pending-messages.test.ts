import { describe, expect, it } from "bun:test";
import type { ChatEntry } from "../src/types.ts";
import {
  countUserEntries,
  createPendingMessage,
  dismissPendingMessage,
  getPendingForPane,
  markPendingFailed,
  markPendingQueued,
  markPendingRetrying,
  reconcilePendingMessages,
} from "../web/src/pending-messages.ts";

function userEntry(id: string, text: string, at: number | null = 10_000): ChatEntry {
  return { type: "user", id, at, text, files: [] };
}

describe("pending-messages lifecycle and reconciliation", () => {
  it("transitions send -> queued -> reconciled when transcript user entry arrives", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Hello", 1_000)];
    expect(countUserEntries(initial)).toBe(1);

    const pending = createPendingMessage("pane-1", "Run the tests", initial, 2_000, "p1");
    expect(pending.state).toBe("sending");
    expect(pending.baselineUserCount).toBe(1);

    const queued = markPendingQueued([pending], "p1");
    expect(queued[0]?.state).toBe("queued");

    // Still waiting before transcript updates
    expect(reconcilePendingMessages(queued, "pane-1", initial, 4_000)).toHaveLength(1);

    // Reconciled once matching user entry appears after baseline
    const updated: ChatEntry[] = [
      ...initial,
      userEntry("u2", "Run   the tests\n", 2_500),
    ];
    expect(reconcilePendingMessages(queued, "pane-1", updated, 4_500)).toEqual([]);
  });

  it("reconciles queued message when transcript transforms prompt text after baseline", () => {
    const initial: ChatEntry[] = [userEntry("u1", "First", 1_000)];
    const pending = createPendingMessage("pane-1", "Fix build", initial, 2_000, "p1");
    const queued = markPendingQueued([pending], "p1");

    const updated: ChatEntry[] = [
      ...initial,
      userEntry("u2", "[attached context] Fix build now", 2_200),
    ];
    expect(reconcilePendingMessages(queued, "pane-1", updated, 3_000)).toEqual([]);
  });

  it("reconciles multiple consecutive pending messages one-to-one in order", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Initial", 1_000)];
    const p1 = createPendingMessage("pane-1", "First follow-up", initial, 2_000, "p1");
    const p2 = createPendingMessage("pane-1", "Second follow-up", initial, 2_100, "p2");
    const list = markPendingQueued(markPendingQueued([p1, p2], "p1"), "p2");

    // Only the first new user message has landed so far
    const partial: ChatEntry[] = [
      ...initial,
      userEntry("u2", "First follow-up", 2_200),
    ];
    const remaining = reconcilePendingMessages(list, "pane-1", partial, 3_000);
    expect(remaining.map((m) => m.id)).toEqual(["p2"]);

    // Second message arrives -> both reconciled
    const complete: ChatEntry[] = [
      ...partial,
      userEntry("u3", "Second follow-up", 2_600),
    ];
    expect(reconcilePendingMessages(remaining, "pane-1", complete, 3_500)).toEqual([]);
  });

  it("preserves failed messages across SSE updates until retried or dismissed", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Earlier", 1_000)];
    const pending = createPendingMessage("pane-1", "Deploy", initial, 2_000, "p1");
    const failed = markPendingFailed([pending], "p1", "Socket offline");
    expect(failed[0]?.state).toBe("failed");
    expect(failed[0]?.error).toBe("Socket offline");

    // SSE update with unrelated traffic must NOT remove failed messages
    const sseEntries: ChatEntry[] = [...initial, userEntry("u2", "Other", 2_500)];
    const afterSse = reconcilePendingMessages(failed, "pane-1", sseEntries, 60_000);
    expect(afterSse).toHaveLength(1);
    expect(afterSse[0]?.state).toBe("failed");

    // Retry resets state to sending and updates baseline
    const retried = markPendingRetrying(afterSse, "p1", sseEntries, 61_000);
    expect(retried[0]?.state).toBe("sending");
    expect(retried[0]?.error).toBeUndefined();
    expect(retried[0]?.baselineUserCount).toBe(2);

    // Dismiss removes the message cleanly
    expect(dismissPendingMessage(failed, "p1")).toEqual([]);
  });

  it("keeps other panes untouched and expires stale queued messages after fallback window", () => {
    const p1 = markPendingQueued(
      [createPendingMessage("pane-1", "Ping 1", [], 1_000, "p1")],
      "p1",
    )[0]!;
    const p2 = createPendingMessage("pane-2", "Ping 2", [], 1_000, "p2");

    expect(getPendingForPane([p1, p2], "pane-1").map((m) => m.id)).toEqual(["p1"]);
    expect(getPendingForPane([p1, p2], null)).toEqual([]);

    // Before fallback window -> still present
    const stillWaiting = reconcilePendingMessages([p1, p2], "pane-1", [], 20_000, 30_000);
    expect(stillWaiting.map((m) => m.id)).toEqual(["p1", "p2"]);

    // After fallback window -> queued pane-1 message expires, pane-2 stays untouched
    const afterFallback = reconcilePendingMessages([p1, p2], "pane-1", [], 35_000, 30_000);
    expect(afterFallback.map((m) => m.id)).toEqual(["p2"]);
  });
});
