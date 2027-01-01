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

  it("does not re-match an earlier reformatted entry for a second rapid in-flight message on subsequent SSE ticks", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Initial prompt", 1_000)];
    const p1 = createPendingMessage("pane-1", "First rapid prompt", initial, 2_000, "p1");
    const p2 = createPendingMessage("pane-1", "Second rapid prompt", initial, 2_050, "p2");
    const queued = markPendingQueued(markPendingQueued([p1, p2], "p1"), "p2");

    // Tick 1: agent reformats p1 as u2; p2 has NOT landed yet.
    const tick1Entries: ChatEntry[] = [
      ...initial,
      userEntry("u2", "[reformatted] First rapid prompt", 2_200),
    ];
    const afterTick1 = reconcilePendingMessages(queued, "pane-1", tick1Entries, 3_000);
    expect(afterTick1.map((m) => m.id)).toEqual(["p2"]);
    expect(afterTick1[0]?.baselineUserCount).toBe(2);

    // Tick 2: assistant starts streaming while p2 still has not landed.
    // Step 3 must NOT re-match u2 against p2!
    const tick2Entries: ChatEntry[] = [
      ...tick1Entries,
      { type: "text", id: "a1", at: 2_500, text: "Working on first prompt…" },
    ];
    const afterTick2 = reconcilePendingMessages(afterTick1, "pane-1", tick2Entries, 3_500);
    expect(afterTick2.map((m) => m.id)).toEqual(["p2"]);

    // Tick 3: p2 finally lands (also reformatted) -> reconciled cleanly.
    const tick3Entries: ChatEntry[] = [
      ...tick2Entries,
      userEntry("u3", "[reformatted] Second rapid prompt", 4_000),
    ];
    const afterTick3 = reconcilePendingMessages(afterTick2, "pane-1", tick3Entries, 4_500);
    expect(afterTick3).toEqual([]);
  });

  it("does not re-match an identical-text earlier entry on a subsequent SSE tick", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Start", 1_000)];
    const p1 = createPendingMessage("pane-1", "continue", initial, 2_000, "p1");
    const p2 = createPendingMessage("pane-1", "continue", initial, 2_050, "p2");
    const queued = markPendingQueued(markPendingQueued([p1, p2], "p1"), "p2");

    // Tick 1: first "continue" lands
    const tick1: ChatEntry[] = [...initial, userEntry("u2", "continue", 2_100)];
    const afterTick1 = reconcilePendingMessages(queued, "pane-1", tick1, 2_500);
    expect(afterTick1.map((m) => m.id)).toEqual(["p2"]);

    // Tick 2: same user entries -> second "continue" must stay pending
    const afterTick2 = reconcilePendingMessages(afterTick1, "pane-1", tick1, 3_000);
    expect(afterTick2.map((m) => m.id)).toEqual(["p2"]);

    // Tick 3: second "continue" lands -> reconciled
    const tick3: ChatEntry[] = [...tick1, userEntry("u3", "continue", 3_200)];
    expect(reconcilePendingMessages(afterTick2, "pane-1", tick3, 3_500)).toEqual([]);
  });

  it("reconciles a failed pending message when an exact normalized text match lands at/after baseline", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Deploy", 1_000)];
    const pending = createPendingMessage("pane-1", "Deploy", initial, 20_000, "p1");
    const failed = markPendingFailed([pending], "p1", "Pasted text could not be verified");

    // Earlier identical entry before baselineUserCount must NOT clear the failed message
    expect(reconcilePendingMessages(failed, "pane-1", initial, 21_000)).toHaveLength(1);

    // New entry at baseline with timestamp older than sentAt - CLOCK_SKEW_GRACE_MS must NOT clear
    const staleEntry: ChatEntry[] = [...initial, userEntry("u2", "Deploy", 10_000)];
    expect(reconcilePendingMessages(failed, "pane-1", staleEntry, 21_000)).toHaveLength(1);

    // Reformatted text must NOT clear a failed message
    const reformatted: ChatEntry[] = [...initial, userEntry("u2", "[context] Deploy", 20_500)];
    expect(reconcilePendingMessages(failed, "pane-1", reformatted, 21_000)).toHaveLength(1);

    // Exact normalized match at/after baseline within clock skew grace -> reconciled cleanly
    const landed: ChatEntry[] = [...initial, userEntry("u2", "  Deploy\n", 18_000)];
    expect(reconcilePendingMessages(failed, "pane-1", landed, 21_000)).toEqual([]);

    // Exact normalized match with null timestamp -> reconciled cleanly
    const landedNullAt: ChatEntry[] = [...initial, userEntry("u3", "Deploy", null)];
    expect(reconcilePendingMessages(failed, "pane-1", landedNullAt, 21_000)).toEqual([]);
  });

  it("does not reconcile a failed duplicate from an entry already consumed by an earlier queued message", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Start", 1_000)];
    const p1 = markPendingQueued(
      [createPendingMessage("pane-1", "continue", initial, 10_000, "p1")],
      "p1",
    )[0]!;
    const p2 = markPendingFailed(
      [createPendingMessage("pane-1", "continue", initial, 10_100, "p2")],
      "p2",
      "Timeout",
    )[0]!;

    // Tick 1: one "continue" lands and reconciles p1; p2 must remain failed with updated baseline
    const tick1: ChatEntry[] = [...initial, userEntry("u2", "continue", 10_200)];
    const afterTick1 = reconcilePendingMessages([p1, p2], "pane-1", tick1, 11_000);
    expect(afterTick1.map((m) => m.id)).toEqual(["p2"]);
    expect(afterTick1[0]?.state).toBe("failed");

    // Tick 2: same entries -> p2 must NOT falsely reconcile against u2
    const afterTick2 = reconcilePendingMessages(afterTick1, "pane-1", tick1, 12_000);
    expect(afterTick2.map((m) => m.id)).toEqual(["p2"]);

    // Tick 3: second "continue" lands -> now p2 reconciles cleanly
    const tick3: ChatEntry[] = [...tick1, userEntry("u3", "continue", 12_500)];
    expect(reconcilePendingMessages(afterTick2, "pane-1", tick3, 13_000)).toEqual([]);
  });
});
