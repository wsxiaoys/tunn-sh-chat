import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import type { ChatEntry, PaneStatus } from "../src/types.ts";
import {
  clearPaneDraftConflictByPendingId,
  type DraftConflictsByPane,
  getPaneDraftConflict,
  reconcileDraftConflictsOnSnapshot,
  setPaneDraftConflict,
} from "../web/src/App.tsx";
import {
  createPendingMessage,
  dismissPaneDraftConflictPending,
  dismissPendingMessage,
  getNextPendingExpiryDelay,
  getPendingForPane,
  isPaneQueueActive,
  isSlashCommandText,
  isTruncatedQueuePrefix,
  markPendingDraftConflict,
  markPendingFailed,
  markPendingQueued,
  markPendingRetrying,
  matchesQueuedText,
  normalizeQueuedText,
  type PendingMessage,
  pruneExpiredPendingMessages,
  reconcilePendingMessages,
  SLASH_COMMAND_QUEUED_MS,
  STALE_QUEUED_MS,
} from "../web/src/pending-messages.ts";

const SEED = 668_004;
const NUM_RUNS = 150;

const paneIdArb = fc.constantFrom("pane-a", "pane-b", "pane-c");
const promptTextArb = fc.oneof(
  fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 _.,-]{0,24}$/),
  fc.constantFrom("/clear", "/new", "/compact", "/model", "  /clear  "),
);

type PendingOp =
  | { kind: "enqueue"; paneId: string; text: string; delivery?: "direct" | "queue" }
  | { kind: "ack"; paneId: string; delivery?: "direct" | "queue" }
  | { kind: "fail"; paneId: string; error: string }
  | { kind: "draft_conflict"; paneId: string; terminalDraft: string }
  | { kind: "retry"; paneId: string }
  | { kind: "dismiss"; paneId: string }
  | { kind: "dismiss_draft"; paneId: string }
  | {
      kind: "reconcile";
      paneId: string;
      addUserText: string | null;
      fresh: boolean;
      conversationChanged: boolean;
      status: PaneStatus | undefined;
      serverQueue: string[];
      dtMs: number;
    }
  | { kind: "prune"; dtMs: number };

const opArb: fc.Arbitrary<PendingOp> = fc.oneof(
  fc.record({
    kind: fc.constant("enqueue" as const),
    paneId: paneIdArb,
    text: promptTextArb,
    delivery: fc.constantFrom(undefined, "direct" as const, "queue" as const),
  }),
  fc.record({
    kind: fc.constant("ack" as const),
    paneId: paneIdArb,
    delivery: fc.constantFrom(undefined, "direct" as const, "queue" as const),
  }),
  fc.record({
    kind: fc.constant("fail" as const),
    paneId: paneIdArb,
    error: fc.constantFrom("Network error", "Timeout", "500"),
  }),
  fc.record({
    kind: fc.constant("draft_conflict" as const),
    paneId: paneIdArb,
    terminalDraft: fc.constantFrom("existing draft", "wip command"),
  }),
  fc.record({
    kind: fc.constant("retry" as const),
    paneId: paneIdArb,
  }),
  fc.record({
    kind: fc.constant("dismiss" as const),
    paneId: paneIdArb,
  }),
  fc.record({
    kind: fc.constant("dismiss_draft" as const),
    paneId: paneIdArb,
  }),
  fc.record({
    kind: fc.constant("reconcile" as const),
    paneId: paneIdArb,
    addUserText: fc.option(promptTextArb, { nil: null }),
    fresh: fc.boolean(),
    conversationChanged: fc.boolean(),
    status: fc.constantFrom(undefined, "idle" as const, "working" as const, "done" as const),
    serverQueue: fc.array(promptTextArb, { maxLength: 2 }),
    dtMs: fc.integer({ min: 0, max: 35_000 }),
  }),
  fc.record({
    kind: fc.constant("prune" as const),
    dtMs: fc.integer({ min: 0, max: 35_000 }),
  }),
);

describe("pending-messages property invariants", () => {
  it("preserves per-pane isolation, ID uniqueness, draft-conflict cardinality, and conversation reset cleanup across arbitrary sequences", () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 35 }), (ops) => {
        let list: PendingMessage[] = [];
        let conflicts: DraftConflictsByPane = {};
        const entriesByPane = new Map<string, ChatEntry[]>([
          ["pane-a", []],
          ["pane-b", []],
          ["pane-c", []],
        ]);
        let now = 100_000;
        let seq = 1;

        for (const op of ops) {
          const prevByOtherPane = (targetPane: string) =>
            (["pane-a", "pane-b", "pane-c"] as const)
              .filter((p) => p !== targetPane)
              .map((p) => [p, getPendingForPane(list, p), getPaneDraftConflict(conflicts, p)] as const);

          switch (op.kind) {
            case "enqueue": {
              const beforeOthers = prevByOtherPane(op.paneId);
              const paneEntries = entriesByPane.get(op.paneId)!;
              const msg = createPendingMessage(
                op.paneId,
                op.text,
                paneEntries,
                now,
                `m-${seq++}`,
                op.delivery,
              );
              list = [...list, msg];

              for (const [other, prevMsgs] of beforeOthers) {
                expect(getPendingForPane(list, other)).toEqual(prevMsgs);
              }
              break;
            }

            case "ack": {
              const beforeOthers = prevByOtherPane(op.paneId);
              const target = list.find((m) => m.paneId === op.paneId && m.state === "sending");
              if (target) {
                list = markPendingQueued(list, target.id, now, op.delivery);
                const updated = list.find((m) => m.id === target.id)!;
                expect(updated.state).toBe("queued");
                expect(updated.error).toBeUndefined();
                expect(updated.errorCode).toBeUndefined();
              }
              for (const [other, prevMsgs] of beforeOthers) {
                expect(getPendingForPane(list, other)).toEqual(prevMsgs);
              }
              break;
            }

            case "fail": {
              const beforeOthers = prevByOtherPane(op.paneId);
              const target = list.find((m) => m.paneId === op.paneId && m.state !== "failed");
              if (target) {
                list = markPendingFailed(list, target.id, op.error);
                const updated = list.find((m) => m.id === target.id)!;
                expect(updated.state).toBe("failed");
                expect(updated.error).toBe(op.error);
              }
              for (const [other, prevMsgs] of beforeOthers) {
                expect(getPendingForPane(list, other)).toEqual(prevMsgs);
              }
              break;
            }

            case "draft_conflict": {
              const beforeOthers = prevByOtherPane(op.paneId);
              const target = list.find((m) => m.paneId === op.paneId && m.state === "sending");
              if (target) {
                const prevConflict = getPaneDraftConflict(conflicts, op.paneId);
                const superseded = prevConflict?.pendingId
                  ? new Set([prevConflict.pendingId])
                  : undefined;
                list = markPendingDraftConflict(
                  list,
                  op.paneId,
                  target.id,
                  "Terminal has an unsubmitted draft",
                  superseded,
                );
                conflicts = setPaneDraftConflict(conflicts, op.paneId, {
                  pendingId: target.id,
                  text: target.text,
                  terminalDraft: op.terminalDraft,
                });

                // At most one draft-conflict failed bubble remains on this pane
                const draftBubbles = getPendingForPane(list, op.paneId).filter(
                  (m) => m.state === "failed" && m.errorCode === "draft",
                );
                expect(draftBubbles.length).toBe(1);
                expect(draftBubbles[0]!.id).toBe(target.id);
              }
              for (const [other, prevMsgs, prevConflict] of beforeOthers) {
                expect(getPendingForPane(list, other)).toEqual(prevMsgs);
                expect(getPaneDraftConflict(conflicts, other)).toEqual(prevConflict);
              }
              break;
            }

            case "retry": {
              const beforeOthers = prevByOtherPane(op.paneId);
              const target = list.find((m) => m.paneId === op.paneId && m.state === "failed");
              if (target) {
                const paneEntries = entriesByPane.get(op.paneId)!;
                list = markPendingRetrying(list, target.id, paneEntries, now);
                conflicts = clearPaneDraftConflictByPendingId(conflicts, target.id, op.paneId);
                const updated = list.find((m) => m.id === target.id)!;
                expect(updated.state).toBe("sending");
                expect(updated.error).toBeUndefined();
                expect(updated.errorCode).toBeUndefined();
              }
              for (const [other, prevMsgs, prevConflict] of beforeOthers) {
                expect(getPendingForPane(list, other)).toEqual(prevMsgs);
                expect(getPaneDraftConflict(conflicts, other)).toEqual(prevConflict);
              }
              break;
            }

            case "dismiss": {
              const beforeOthers = prevByOtherPane(op.paneId);
              const target = list.find((m) => m.paneId === op.paneId);
              if (target) {
                list = dismissPendingMessage(list, target.id);
                conflicts = clearPaneDraftConflictByPendingId(conflicts, target.id, op.paneId);
                expect(list.some((m) => m.id === target.id)).toBe(false);
              }
              for (const [other, prevMsgs, prevConflict] of beforeOthers) {
                expect(getPendingForPane(list, other)).toEqual(prevMsgs);
                expect(getPaneDraftConflict(conflicts, other)).toEqual(prevConflict);
              }
              break;
            }

            case "dismiss_draft": {
              const beforeOthers = prevByOtherPane(op.paneId);
              const prevConflict = getPaneDraftConflict(conflicts, op.paneId);
              list = dismissPaneDraftConflictPending(list, op.paneId, prevConflict?.pendingId);
              conflicts = setPaneDraftConflict(conflicts, op.paneId, null);
              const remainingDrafts = getPendingForPane(list, op.paneId).filter(
                (m) => m.state === "failed" && m.errorCode === "draft",
              );
              expect(remainingDrafts.length).toBe(0);
              for (const [other, prevMsgs, otherConflict] of beforeOthers) {
                expect(getPendingForPane(list, other)).toEqual(prevMsgs);
                expect(getPaneDraftConflict(conflicts, other)).toEqual(otherConflict);
              }
              break;
            }

            case "reconcile": {
              now += op.dtMs;
              const beforeOthers = prevByOtherPane(op.paneId);
              let paneEntries = entriesByPane.get(op.paneId)!;
              if (op.conversationChanged || (op.fresh && op.addUserText === null)) {
                paneEntries = [];
              }
              if (op.addUserText !== null) {
                paneEntries = [
                  ...paneEntries,
                  {
                    type: "user",
                    id: `u-${seq++}`,
                    at: now,
                    text: op.addUserText,
                    files: [],
                  },
                ];
              }
              entriesByPane.set(op.paneId, paneEntries);

              const freshEmpty = op.fresh && paneEntries.length === 0;
              const sendingBefore = getPendingForPane(list, op.paneId).filter(
                (m) => m.state === "sending",
              );

              list = reconcilePendingMessages(list, op.paneId, paneEntries, now, {
                fresh: op.fresh,
                conversationChanged: op.conversationChanged,
                status: op.status,
                queue: op.serverQueue,
              });
              conflicts = reconcileDraftConflictsOnSnapshot(conflicts, op.paneId, {
                conversationChanged: op.conversationChanged,
                freshEmpty,
              });

              // 1. Unrelated panes are completely untouched
              for (const [other, prevMsgs, otherConflict] of beforeOthers) {
                expect(getPendingForPane(list, other)).toEqual(prevMsgs);
                expect(getPaneDraftConflict(conflicts, other)).toEqual(otherConflict);
              }

              // 2. Conversation reset or freshEmpty ALWAYS clears failed messages & draft conflicts on this pane
              if (op.conversationChanged || freshEmpty) {
                const failedLeft = getPendingForPane(list, op.paneId).filter(
                  (m) => m.state === "failed",
                );
                expect(failedLeft).toEqual([]);
                expect(getPaneDraftConflict(conflicts, op.paneId)).toBeNull();

                // Delivered slash commands are also cleared on conversation reset / freshEmpty
                const slashQueuedLeft = getPendingForPane(list, op.paneId).filter(
                  (m) => m.state === "queued" && isSlashCommandText(m.text),
                );
                expect(slashQueuedLeft).toEqual([]);
              }

              // 3. In-flight "sending" messages are never dropped when entries are empty
              if (paneEntries.length === 0) {
                for (const s of sendingBefore) {
                  expect(list.some((m) => m.id === s.id)).toBe(true);
                }
              }
              break;
            }

            case "prune": {
              now += op.dtMs;
              const sendingBefore = list.filter((m) => m.state === "sending");
              const failedBefore = list.filter((m) => m.state === "failed");
              list = pruneExpiredPendingMessages(list, now);

              // Pruning NEVER drops "sending" or "failed" messages
              for (const s of sendingBefore) {
                expect(list.some((m) => m.id === s.id)).toBe(true);
              }
              for (const f of failedBefore) {
                expect(list.some((m) => m.id === f.id)).toBe(true);
              }
              break;
            }
          }

          // Global invariant: all message IDs are always unique
          const allIds = list.map((m) => m.id);
          expect(new Set(allIds).size).toBe(allIds.length);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it("getNextPendingExpiryDelay and pruneExpiredPendingMessages agree exactly on expiry boundaries and respect active queues", () => {
    const msgArb = fc.record({
      id: fc.stringMatching(/^p[0-9]{1,3}$/),
      paneId: paneIdArb,
      text: promptTextArb,
      sentAt: fc.integer({ min: 0, max: 50_000 }),
      queuedAt: fc.option(fc.integer({ min: 0, max: 50_000 }), { nil: undefined }),
      idleSince: fc.option(fc.integer({ min: 0, max: 50_000 }), { nil: undefined }),
      delivery: fc.constantFrom(undefined, "direct" as const, "queue" as const),
      baselineUserCount: fc.nat({ max: 10 }),
      state: fc.constantFrom("sending" as const, "queued" as const, "failed" as const),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(msgArb, { selector: (m) => m.id, maxLength: 10 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.boolean(),
        (messages, now, activeQueue) => {
          const isActive = () => activeQueue;
          const pruned = pruneExpiredPendingMessages(
            messages,
            now,
            STALE_QUEUED_MS,
            SLASH_COMMAND_QUEUED_MS,
            isActive,
          );
          const keptIds = new Set(pruned.map((m) => m.id));

          for (const msg of messages) {
            const delay = getNextPendingExpiryDelay(
              [msg],
              now,
              STALE_QUEUED_MS,
              SLASH_COMMAND_QUEUED_MS,
              isActive,
            );
            if (msg.state !== "queued" || (msg.delivery === "queue" && activeQueue)) {
              expect(delay).toBeNull();
              expect(keptIds.has(msg.id)).toBe(true);
            } else {
              expect(delay).not.toBeNull();
              expect(keptIds.has(msg.id)).toBe(delay! > 0);
            }
          }

          // After pruning, any remaining eligible queued message has strictly positive expiry delay
          const nextDelay = getNextPendingExpiryDelay(
            pruned,
            now,
            STALE_QUEUED_MS,
            SLASH_COMMAND_QUEUED_MS,
            isActive,
          );
          if (nextDelay !== null) {
            expect(nextDelay).toBeGreaterThan(0);
          }
        },
      ),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("matchesQueuedText & isTruncatedQueuePrefix handle normalization and ellipsis truncation without short-prefix false positives", () => {
    const wordArb = fc.stringMatching(/^[A-Za-z0-9]{1,8}$/);

    fc.assert(
      fc.property(
        fc.array(wordArb, { minLength: 1, maxLength: 5 }),
        fc.constantFrom("…", "..."),
        fc.stringMatching(/^[A-Za-z0-9 ]{1,12}$/),
        (words, ellipsis, tail) => {
          const local = words.join(" ");
          const paddedLocal = `  ${words.join("   \t  ")}  `;

          // Reflexivity and whitespace normalization
          expect(matchesQueuedText(local, local)).toBe(true);
          expect(matchesQueuedText(local, paddedLocal)).toBe(true);
          expect(matchesQueuedText(paddedLocal, local)).toBe(true);

          const full = normalizeQueuedText(`${local} ${tail}`);
          if (local.length >= 3) {
            expect(isTruncatedQueuePrefix(`${local}${ellipsis}`, full)).toBe(true);
            expect(matchesQueuedText(`${local}${ellipsis}`, full)).toBe(true);
          } else {
            expect(isTruncatedQueuePrefix(`${local}${ellipsis}`, full)).toBe(false);
          }
        },
      ),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );
  });

  it("isPaneQueueActive is true iff status is working or queue/queuedCount is non-empty", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          undefined,
          null,
          "working" as const,
          "blocked" as const,
          "error" as const,
          "done" as const,
          "idle" as const,
        ),
        fc.option(fc.array(fc.string({ maxLength: 10 }), { maxLength: 3 }), { nil: undefined }),
        fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
        (status, queue, queuedCount) => {
          const active = isPaneQueueActive({ status, queue, queuedCount });
          const expected =
            status === "working" || (queue?.length ?? 0) > 0 || (queuedCount ?? 0) > 0;
          expect(active).toBe(expected);
        },
      ),
      { seed: SEED + 3, numRuns: 100 },
    );
  });
});
