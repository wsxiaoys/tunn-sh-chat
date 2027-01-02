import { describe, expect, it } from "bun:test";
import type { ChatEntry } from "../src/types.ts";
import {
  countUserEntries,
  createPendingMessage,
  dismissPendingMessage,
  getNextPendingExpiryDelay,
  getPendingForPane,
  isPaneQueueActive,
  isSlashCommandText,
  isTruncatedQueuePrefix,
  markPendingFailed,
  markPendingQueued,
  markPendingRetrying,
  matchesQueuedText,
  pruneExpiredPendingMessages,
  reconcilePendingMessages,
  setPendingDelivery,
  SLASH_COMMAND_QUEUED_MS,
  STALE_QUEUED_MS,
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

  it("drops delivered /clear slash commands immediately on fresh empty snapshot or conversation change", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Hello", 1_000)];
    const sendingClear = createPendingMessage("pane-1", "/clear", initial, 2_000, "p-clear");
    expect(isSlashCommandText("  /clear")).toBe(true);
    expect(isSlashCommandText("hello")).toBe(false);

    // While still "sending", do NOT drop prematurely on fresh empty snapshot
    expect(
      reconcilePendingMessages([sendingClear], "pane-1", [], 2_100, { fresh: true }),
    ).toHaveLength(1);

    // Once delivered ("queued"), fresh:true empty snapshot drops /clear immediately
    const queuedClear = markPendingQueued([sendingClear], "p-clear", 2_200);
    expect(
      reconcilePendingMessages(queuedClear, "pane-1", [], 2_300, { fresh: true }),
    ).toEqual([]);

    // Conversation change also drops delivered slash command immediately even if new conversation has entries
    const queuedNew = markPendingQueued(
      [createPendingMessage("pane-1", " /new", initial, 2_000, "p-new")],
      "p-new",
      2_200,
    );
    expect(
      reconcilePendingMessages(queuedNew, "pane-1", initial, 2_300, {
        fresh: true,
        conversationChanged: true,
      }),
    ).toEqual([]);

    // Ordinary non-slash queued messages stay visible on fresh:true empty snapshot until STALE_QUEUED_MS
    const queuedPrompt = markPendingQueued(
      [createPendingMessage("pane-1", "Explain this", initial, 2_000, "p-msg")],
      "p-msg",
      2_200,
    );
    expect(
      reconcilePendingMessages(queuedPrompt, "pane-1", [], 2_300, { fresh: true }),
    ).toHaveLength(1);
  });

  it("schedules and prunes delivered slash commands (4s) and ordinary messages (30s) via timer helpers", () => {
    const slash = markPendingQueued(
      [createPendingMessage("pane-1", "/status", [], 10_000, "p-slash")],
      "p-slash",
      10_500,
    )[0]!;
    const normal = markPendingQueued(
      [createPendingMessage("pane-1", "Run tests", [], 10_000, "p-normal")],
      "p-normal",
      10_200,
    )[0]!;
    const sending = createPendingMessage("pane-1", "/cost", [], 10_000, "p-sending");
    const failed = markPendingFailed(
      [createPendingMessage("pane-1", "/clear", [], 10_000, "p-failed")],
      "p-failed",
      "Offline",
    )[0]!;

    // Sending & failed messages never arm a cleanup timer
    expect(getNextPendingExpiryDelay([sending, failed], 11_000)).toBeNull();

    // Earliest expiry is slash command (queuedAt 10_500 + SLASH_COMMAND_QUEUED_MS 4_000 = 14_500)
    expect(SLASH_COMMAND_QUEUED_MS).toBe(4_000);
    expect(STALE_QUEUED_MS).toBe(30_000);
    expect(getNextPendingExpiryDelay([slash, normal, sending, failed], 11_500)).toBe(3_000);

    // At t = 14_499, nothing pruned yet
    expect(
      pruneExpiredPendingMessages([slash, normal, sending, failed], 14_499).map((m) => m.id),
    ).toEqual(["p-slash", "p-normal", "p-sending", "p-failed"]);

    // At t = 14_500, /status expires cleanly while normal, sending, failed remain
    const afterSlashExpiry = pruneExpiredPendingMessages([slash, normal, sending, failed], 14_500);
    expect(afterSlashExpiry.map((m) => m.id)).toEqual(["p-normal", "p-sending", "p-failed"]);

    // Next delay targets normal message (queuedAt 10_200 + 30_000 = 40_200 -> 25_700ms remaining)
    expect(getNextPendingExpiryDelay(afterSlashExpiry, 14_500)).toBe(25_700);

    // At t = 40_200, normal expires too; sending & failed remain untouched
    const afterNormalExpiry = pruneExpiredPendingMessages(afterSlashExpiry, 40_200);
    expect(afterNormalExpiry.map((m) => m.id)).toEqual(["p-sending", "p-failed"]);
    expect(getNextPendingExpiryDelay(afterNormalExpiry, 40_200)).toBeNull();
  });

  it("reconciles both queued messages when coalesced into a single merged user transcript entry (Step 3b)", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Start session", 1_000)];
    const p1 = createPendingMessage("pane-1", "Check unit tests", initial, 2_000, "p1");
    const p2 = createPendingMessage("pane-1", "Also check build output", initial, 2_100, "p2");
    const queued = markPendingQueued(markPendingQueued([p1, p2], "p1", 2_050), "p2", 2_150);

    // Agent coalesces both queued prompts into a single user transcript entry
    const merged: ChatEntry[] = [
      ...initial,
      userEntry("u2", "Check unit tests\nAlso check build output", 2_400),
      { type: "text", id: "a1", at: 2_800, text: "Done checking both." },
    ];
    expect(reconcilePendingMessages(queued, "pane-1", merged, 3_000)).toEqual([]);
  });

  it("reconciles merged-turn pending messages across ticks and with null timestamps without clearing older or failed messages", () => {
    const initial: ChatEntry[] = [
      userEntry("u1", "Say hello to everyone in the repo", 1_000),
      userEntry("u2", "Unrelated earlier note about build", null),
    ];

    // 1. Must NOT clear a new pending message whose text is a substring of an older pre-send entry
    const freshShort = markPendingQueued(
      [createPendingMessage("pane-1", "hello", initial, 10_000, "p-hello")],
      "p-hello",
      10_050,
    );
    expect(reconcilePendingMessages(freshShort, "pane-1", initial, 10_500).map((m) => m.id)).toEqual([
      "p-hello",
    ]);

    const freshNullAt = markPendingQueued(
      [createPendingMessage("pane-1", "about build", initial, 10_000, "p-null")],
      "p-null",
      10_050,
    );
    expect(
      reconcilePendingMessages(freshNullAt, "pane-1", initial, 10_500).map((m) => m.id),
    ).toEqual(["p-null"]);

    // 2. Failed pending messages stay strict even when their text appears as a substring of a merged turn
    const p1 = markPendingQueued(
      [createPendingMessage("pane-1", "First item", initial, 10_000, "p1")],
      "p1",
      10_050,
    )[0]!;
    const pFailed = markPendingFailed(
      [createPendingMessage("pane-1", "Second item", initial, 10_100, "p-fail")],
      "p-fail",
      "409 conflict",
    )[0]!;
    const mergedWithFailed: ChatEntry[] = [
      ...initial,
      userEntry("u3", "First item\nSecond item", 10_300),
    ];
    const afterFailed = reconcilePendingMessages([p1, pFailed], "pane-1", mergedWithFailed, 10_500);
    expect(afterFailed.map((m) => m.id)).toEqual(["p-fail"]);
    expect(afterFailed[0]?.state).toBe("failed");

    // 3. Merged turn with null timestamp reconciles both queued messages
    const pA = markPendingQueued(
      [createPendingMessage("pane-1", "Alpha step", initial, 10_000, "pA")],
      "pA",
      10_050,
    )[0]!;
    const pB = markPendingQueued(
      [createPendingMessage("pane-1", "Beta step", initial, 10_100, "pB")],
      "pB",
      10_150,
    )[0]!;
    const mergedNullAt: ChatEntry[] = [
      ...initial,
      userEntry("u4", "Alpha step\nBeta step", null),
    ];
    expect(reconcilePendingMessages([pA, pB], "pane-1", mergedNullAt, 10_500)).toEqual([]);

    // 4. Two identical queued messages coalesced into "continue\ncontinue" both reconcile
    const dup1 = markPendingQueued(
      [createPendingMessage("pane-1", "continue", initial, 10_000, "d1")],
      "d1",
      10_050,
    )[0]!;
    const dup2 = markPendingQueued(
      [createPendingMessage("pane-1", "continue", initial, 10_100, "d2")],
      "d2",
      10_150,
    )[0]!;
    const mergedDups: ChatEntry[] = [
      ...initial,
      userEntry("u5", "continue\ncontinue", 10_300),
    ];
    expect(reconcilePendingMessages([dup1, dup2], "pane-1", mergedDups, 10_500)).toEqual([]);
  });
});


describe("T-627: delivery routing, auto-promotion, and long-turn queue persistence", () => {
  it("tracks delivery channel via createPendingMessage, setPendingDelivery, and markPendingQueued", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Start", 1_000)];
    const direct = createPendingMessage("pane-1", "Idle msg", initial, 2_000, "p-direct", "direct");
    const queued = createPendingMessage("pane-1", "Working msg", initial, 2_100, "p-queue", "queue");
    expect(direct.delivery).toBe("direct");
    expect(queued.delivery).toBe("queue");

    const promoted = setPendingDelivery([direct], "p-direct", "queue");
    expect(promoted[0]?.delivery).toBe("queue");

    const deliveredPromoted = markPendingQueued([direct], "p-direct", 2_200, "queue");
    expect(deliveredPromoted[0]?.state).toBe("queued");
    expect(deliveredPromoted[0]?.delivery).toBe("queue");

    const demoted = markPendingQueued([queued], "p-queue", 2_300, "direct");
    expect(demoted[0]?.delivery).toBe("direct");
  });

  it("matches exact normalized and terminal-truncated server queue texts", () => {
    expect(matchesQueuedText("Check   the tests", "Check the tests")).toBe(true);
    expect(isTruncatedQueuePrefix("Check the failing…", "Check the failing unit tests")).toBe(true);
    expect(isTruncatedQueuePrefix("Check the failing...", "Check the failing unit tests")).toBe(true);
    expect(matchesQueuedText("Check the failing…", "Check the failing unit tests")).toBe(true);
    expect(isTruncatedQueuePrefix("a…", "also check tests")).toBe(false);
    expect(isTruncatedQueuePrefix("Check the failing", "Check the failing unit tests")).toBe(false);
    expect(matchesQueuedText("Unrelated…", "Check the failing unit tests")).toBe(false);
  });

  it("auto-promotes non-failed direct pending messages matching opts.queue (exact or truncated) without promoting failed ones", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Start", 1_000)];
    const directExact = createPendingMessage("pane-1", "Run lint", initial, 2_000, "p1", "direct");
    const directTrunc = markPendingQueued(
      [createPendingMessage("pane-1", "Also check mobile layout width", initial, 2_100, "p2", "direct")],
      "p2",
      2_150,
    )[0]!;
    const failedDirect = markPendingFailed(
      [createPendingMessage("pane-1", "Run lint", initial, 2_200, "p3", "direct")],
      "p3",
      "409 conflict",
    )[0]!;

    const next = reconcilePendingMessages([directExact, directTrunc, failedDirect], "pane-1", initial, 3_000, {
      status: "working",
      queue: ["Run lint", "Also check mobile…"],
      queuedCount: 2,
    });

    expect(next.find((m) => m.id === "p1")?.delivery).toBe("queue");
    expect(next.find((m) => m.id === "p2")?.delivery).toBe("queue");
    expect(next.find((m) => m.id === "p3")?.delivery).toBe("direct");
  });

  it("persists delivery:'queue' items beyond 30s while working or server queue is non-empty, then expires cleanly once idle", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Start", 1_000)];
    const p = markPendingQueued(
      [createPendingMessage("pane-1", "Long-turn follow-up", initial, 2_000, "p-long", "queue")],
      "p-long",
      2_100,
    );

    expect(isPaneQueueActive({ status: "working" })).toBe(true);
    expect(isPaneQueueActive({ status: "idle", queuedCount: 1 })).toBe(true);
    expect(isPaneQueueActive({ status: "idle", queue: ["foo"] })).toBe(true);
    expect(isPaneQueueActive({ status: "idle", queue: [], queuedCount: 0 })).toBe(false);

    // 3 minutes into a working turn -> still present, idleSince stays undefined
    const at3Min = reconcilePendingMessages(p, "pane-1", initial, 182_000, {
      status: "working",
      queue: [],
      queuedCount: 0,
    });
    expect(at3Min).toHaveLength(1);
    expect(at3Min[0]?.idleSince).toBeUndefined();

    // Still present if status is idle briefly while server still reports queued_count > 0
    const withServerCount = reconcilePendingMessages(at3Min, "pane-1", initial, 200_000, {
      status: "idle",
      queue: [],
      queuedCount: 1,
    });
    expect(withServerCount).toHaveLength(1);
    expect(withServerCount[0]?.idleSince).toBeUndefined();

    // Pane transitions to idle with empty queue (e.g. cancelled in terminal) -> stamps idleSince at 210_000
    const firstIdle = reconcilePendingMessages(withServerCount, "pane-1", initial, 210_000, {
      status: "idle",
      queue: [],
      queuedCount: 0,
    });
    expect(firstIdle).toHaveLength(1);
    expect(firstIdle[0]?.idleSince).toBe(210_000);

    // If pane resumes working before 30s, idleSince resets
    const backToWorking = reconcilePendingMessages(firstIdle, "pane-1", initial, 225_000, {
      status: "working",
      queue: [],
      queuedCount: 0,
    });
    expect(backToWorking).toHaveLength(1);
    expect(backToWorking[0]?.idleSince).toBeUndefined();

    // Returns to idle at 230_000 -> stays alive at 259_999, expires cleanly at 260_000
    const idleAgain = reconcilePendingMessages(backToWorking, "pane-1", initial, 230_000, {
      status: "idle",
      queue: [],
      queuedCount: 0,
    });
    expect(idleAgain[0]?.idleSince).toBe(230_000);
    expect(
      reconcilePendingMessages(idleAgain, "pane-1", initial, 259_999, {
        status: "idle",
        queue: [],
        queuedCount: 0,
      }),
    ).toHaveLength(1);
    expect(
      reconcilePendingMessages(idleAgain, "pane-1", initial, 260_000, {
        status: "idle",
        queue: [],
        queuedCount: 0,
      }),
    ).toEqual([]);
  });

  it("pauses timer expiry helpers for delivery:'queue' on active-queue panes while still expiring direct & idle-orphaned items", () => {
    const qActive = markPendingQueued(
      [createPendingMessage("pane-work", "Queued follow-up", [], 1_000, "p-q-work", "queue")],
      "p-q-work",
      1_100,
    )[0]!;
    const qIdle = {
      ...markPendingQueued(
        [createPendingMessage("pane-idle", "Cancelled in TUI", [], 1_000, "p-q-idle", "queue")],
        "p-q-idle",
        1_100,
      )[0]!,
      idleSince: 100_000,
    };
    const direct = markPendingQueued(
      [createPendingMessage("pane-work", "Direct msg", [], 1_000, "p-direct", "direct")],
      "p-direct",
      1_200,
    )[0]!;

    const isQueueActive = (paneId: string) => paneId === "pane-work";

    // Active queued item alone -> no expiry timer armed
    expect(
      getNextPendingExpiryDelay([qActive], 500_000, STALE_QUEUED_MS, SLASH_COMMAND_QUEUED_MS, isQueueActive),
    ).toBeNull();
    expect(
      pruneExpiredPendingMessages([qActive], 500_000, STALE_QUEUED_MS, SLASH_COMMAND_QUEUED_MS, isQueueActive).map(
        (m) => m.id,
      ),
    ).toEqual(["p-q-work"]);

    // Direct message on working pane still expires normally at 1_200 + 30_000 = 31_200
    expect(
      getNextPendingExpiryDelay([qActive, direct], 11_200, STALE_QUEUED_MS, SLASH_COMMAND_QUEUED_MS, isQueueActive),
    ).toBe(20_000);
    expect(
      pruneExpiredPendingMessages([qActive, direct], 31_200, STALE_QUEUED_MS, SLASH_COMMAND_QUEUED_MS, isQueueActive).map(
        (m) => m.id,
      ),
    ).toEqual(["p-q-work"]);

    // Idle orphaned queued item expires at idleSince (100_000) + 30_000 = 130_000
    expect(
      getNextPendingExpiryDelay([qActive, qIdle], 110_000, STALE_QUEUED_MS, SLASH_COMMAND_QUEUED_MS, isQueueActive),
    ).toBe(20_000);
    expect(
      pruneExpiredPendingMessages([qActive, qIdle], 130_000, STALE_QUEUED_MS, SLASH_COMMAND_QUEUED_MS, isQueueActive).map(
        (m) => m.id,
      ),
    ).toEqual(["p-q-work"]);
  });

  it("reconciles delivery:'queue' immediately once agent consumes it and emits a user entry", () => {
    const initial: ChatEntry[] = [userEntry("u1", "First prompt", 1_000)];
    const queued = markPendingQueued(
      [createPendingMessage("pane-1", "Follow-up after turn", initial, 2_000, "p-q", "queue")],
      "p-q",
      2_100,
    );

    const consumed: ChatEntry[] = [
      ...initial,
      userEntry("u2", "Follow-up after turn", 120_000),
    ];
    expect(
      reconcilePendingMessages(queued, "pane-1", consumed, 120_500, {
        status: "working",
        queue: [],
        queuedCount: 0,
      }),
    ).toEqual([]);
  });
});
