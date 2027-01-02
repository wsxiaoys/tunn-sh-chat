import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  entriesHaveTextAfter,
  isCompactingActive,
  mergeChatDelta,
  prependOlderPage,
  shouldShowStreamingText,
} from "../src/chat-merge.ts";
import type { ChatEntry, ChatResponse, PaneSummary, WritingEvent } from "../src/types.ts";

const SEED = 668_001;
const NUM_RUNS = 150;

const idArb = fc.stringMatching(/^[a-z0-9][a-z0-9._-]{0,11}$/);
const shortTextArb = fc.string({ maxLength: 40 });
const nonBlankTextArb = fc
  .stringMatching(/^[A-Za-z0-9][A-Za-z0-9 .,_-]{0,30}$/)
  .filter((s) => s.trim().length > 0);
const cursorArb = fc.option(fc.stringMatching(/^[a-z0-9:_-]{1,12}$/), { nil: null });

function makeEntryArb(entryIdArb: fc.Arbitrary<string>): fc.Arbitrary<ChatEntry> {
  return fc.oneof(
    fc.record({
      type: fc.constant("user" as const),
      id: entryIdArb,
      at: fc.option(fc.nat({ max: 1_000_000 }), { nil: null }),
      text: shortTextArb,
      files: fc.array(idArb, { maxLength: 2 }),
    }),
    fc.record({
      type: fc.constant("text" as const),
      id: entryIdArb,
      at: fc.option(fc.nat({ max: 1_000_000 }), { nil: null }),
      text: shortTextArb,
    }),
    fc.record({
      type: fc.constant("thinking" as const),
      id: entryIdArb,
      at: fc.option(fc.nat({ max: 1_000_000 }), { nil: null }),
      text: shortTextArb,
    }),
    fc.record({
      type: fc.constant("tool" as const),
      id: entryIdArb,
      at: fc.option(fc.nat({ max: 1_000_000 }), { nil: null }),
      name: fc.constantFrom("Bash", "Read", "Edit", "Grep"),
      summary: shortTextArb,
      ok: fc.constantFrom(true, false, null),
      detail: fc.boolean(),
    }),
    fc.record({
      type: fc.constant("files" as const),
      id: entryIdArb,
      at: fc.option(fc.nat({ max: 1_000_000 }), { nil: null }),
      changed: fc.array(idArb, { maxLength: 3 }),
    }),
    fc.record({
      type: fc.constant("note" as const),
      id: entryIdArb,
      at: fc.option(fc.nat({ max: 1_000_000 }), { nil: null }),
      text: shortTextArb,
    }),
  );
}

const smallIdPoolArb = fc.constantFrom(
  "e0",
  "e1",
  "e2",
  "e3",
  "e4",
  "e5",
  "e6",
  "e7",
  "e8",
  "e9",
  "e10",
  "e11",
);

const entryArb = makeEntryArb(smallIdPoolArb);

const uniqueEntriesArb = fc
  .uniqueArray(entryArb, {
    selector: (e) => e.id,
    maxLength: 10,
  });

function makePane(id: string): PaneSummary {
  return {
    id,
    title: "agent",
    app: "agy",
    workspace: "ws-1",
    workspace_label: "ws",
    cwd: "/repo",
    cwd_label: "repo",
    active: true,
    agent: { id: "agy", name: "Antigravity" },
    status: "idle",
    has_transcript: true,
  };
}

function makeChatResponse(params: {
  paneId: string;
  conversation: string | null;
  fresh: boolean;
  before: string | null;
  after: string | null;
  entries: ChatEntry[];
  updatedAt?: number;
}): ChatResponse {
  return {
    pane: makePane(params.paneId),
    from: "record",
    conversation: params.conversation,
    fresh: params.fresh,
    before: params.before,
    after: params.after,
    entries: params.entries,
    question: null,
    updated_at: params.updatedAt ?? 1_000,
  };
}

describe("chat-merge property invariants", () => {
  it("preserves entry ID uniqueness, monotonic ID inclusion, before cursor, and delta idempotence across arbitrary merges", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("p1", "p2"),
        fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
        cursorArb,
        cursorArb,
        cursorArb,
        cursorArb,
        uniqueEntriesArb,
        fc.array(entryArb, { maxLength: 10 }),
        (paneId, conv, baseBefore, baseAfter, deltaBefore, deltaAfter, baseEntries, deltaEntries) => {
          const base = makeChatResponse({
            paneId,
            conversation: conv,
            fresh: true,
            before: baseBefore,
            after: baseAfter,
            entries: baseEntries,
          });
          const delta = makeChatResponse({
            paneId,
            conversation: conv,
            fresh: false,
            before: deltaBefore,
            after: deltaAfter,
            entries: deltaEntries,
            updatedAt: 2_000,
          });

          const merged = mergeChatDelta(base, delta);

          // 1. Entry IDs remain strictly unique even when delta has overlaps or internal duplicates
          const ids = merged.entries.map((e) => e.id);
          expect(new Set(ids).size).toBe(ids.length);

          // 2. Monotonic preservation: every base entry ID remains present at its original index
          expect(merged.entries.length).toBeGreaterThanOrEqual(base.entries.length);
          for (let i = 0; i < base.entries.length; i++) {
            expect(merged.entries[i]!.id).toBe(base.entries[i]!.id);
          }

          // 3. Every delta entry ID is present and holds the last occurrence from delta
          const expectedDeltaLast = new Map<string, ChatEntry>();
          for (const e of delta.entries) expectedDeltaLast.set(e.id, e);
          const mergedById = new Map(merged.entries.map((e) => [e.id, e]));
          for (const [id, expectedEntry] of expectedDeltaLast) {
            expect(mergedById.get(id)).toEqual(expectedEntry);
          }

          // 4. Cursor & fresh invariants
          expect(merged.fresh).toBe(true);
          expect(merged.before).toBe(baseBefore);
          expect(merged.after).toBe(deltaAfter ?? baseAfter);

          // 5. Idempotence: merge(merge(a, b), b) == merge(a, b)
          const mergedAgain = mergeChatDelta(merged, delta);
          expect(mergedAgain).toEqual(merged);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it("replaces snapshot completely when prev is null, next.fresh is true, pane changes, or conversation changes", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom("p1", "p2"),
        fc.constantFrom("p1", "p2"),
        fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
        fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
        fc.boolean(),
        uniqueEntriesArb,
        uniqueEntriesArb,
        (hasPrev, prevPane, nextPane, prevConv, nextConv, nextFresh, prevEntries, nextEntries) => {
          const prev = hasPrev
            ? makeChatResponse({
                paneId: prevPane,
                conversation: prevConv,
                fresh: true,
                before: "b-prev",
                after: "a-prev",
                entries: prevEntries,
              })
            : null;
          const next = makeChatResponse({
            paneId: nextPane,
            conversation: nextConv,
            fresh: nextFresh,
            before: "b-next",
            after: "a-next",
            entries: nextEntries,
          });

          const res = mergeChatDelta(prev, next);
          const shouldReplace =
            !prev ||
            next.fresh ||
            prev.pane.id !== next.pane.id ||
            prev.conversation !== next.conversation;

          if (shouldReplace) {
            expect(res).toBe(next);
          } else {
            expect(res.before).toBe(prev.before);
            expect(res.entries.length).toBeGreaterThanOrEqual(prev.entries.length);
          }
        },
      ),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("multi-step delta folding keeps IDs unique and preserves order of initial appearance", () => {
    fc.assert(
      fc.property(
        uniqueEntriesArb,
        fc.array(
          fc.record({
            entries: fc.array(entryArb, { maxLength: 6 }),
            after: cursorArb,
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (initialEntries, deltas) => {
          let state = makeChatResponse({
            paneId: "p1",
            conversation: "conv-1",
            fresh: true,
            before: "before-0",
            after: "after-0",
            entries: initialEntries,
          });

          const seenOrder = initialEntries.map((e) => e.id);
          const seenSet = new Set(seenOrder);

          for (const d of deltas) {
            for (const e of d.entries) {
              if (!seenSet.has(e.id)) {
                seenSet.add(e.id);
                seenOrder.push(e.id);
              }
            }
            const nextDelta = makeChatResponse({
              paneId: "p1",
              conversation: "conv-1",
              fresh: false,
              before: "ignored-before",
              after: d.after,
              entries: d.entries,
            });
            state = mergeChatDelta(state, nextDelta);

            const ids = state.entries.map((e) => e.id);
            expect(ids).toEqual(seenOrder);
            expect(new Set(ids).size).toBe(ids.length);
            expect(state.before).toBe("before-0");
          }
        },
      ),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );
  });

  it("prependOlderPage preserves suffix verbatim, deduplicates overlapping boundaries, propagates before cursor, and is idempotent", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("p1", "p2"),
        fc.constantFrom("p1", "p2"),
        fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
        fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
        cursorArb,
        cursorArb,
        cursorArb,
        uniqueEntriesArb,
        fc.array(entryArb, { maxLength: 10 }),
        (prevPane, olderPane, prevConv, olderConv, prevBefore, prevAfter, olderBefore, prevEntries, olderEntries) => {
          const prev = makeChatResponse({
            paneId: prevPane,
            conversation: prevConv,
            fresh: true,
            before: prevBefore,
            after: prevAfter,
            entries: prevEntries,
          });
          const older = makeChatResponse({
            paneId: olderPane,
            conversation: olderConv,
            fresh: false,
            before: olderBefore,
            after: "ignored-after",
            entries: olderEntries,
          });

          const res = prependOlderPage(prev, older);

          if (prevPane !== olderPane || prevConv !== olderConv) {
            expect(res).toBe(prev);
            return;
          }

          // 1. Entry IDs strictly unique
          const ids = res.entries.map((e) => e.id);
          expect(new Set(ids).size).toBe(ids.length);

          // 2. Suffix matches prev.entries verbatim (newer entries win over overlapping older ones)
          const suffix = res.entries.slice(res.entries.length - prev.entries.length);
          expect(suffix).toEqual(prev.entries);

          // 3. Cursors: before propagated from older, after preserved from prev
          expect(res.before).toBe(olderBefore);
          expect(res.after).toBe(prevAfter);

          // 4. Size bounds
          expect(res.entries.length).toBeGreaterThanOrEqual(prev.entries.length);
          expect(res.entries.length).toBeLessThanOrEqual(prev.entries.length + older.entries.length);

          // 5. Idempotence when prepending the same older page twice
          const resAgain = prependOlderPage(res, older);
          expect(resAgain.entries).toEqual(res.entries);
          expect(resAgain.before).toBe(res.before);
          expect(resAgain.after).toBe(res.after);
        },
      ),
      { seed: SEED + 3, numRuns: NUM_RUNS },
    );
  });

  it("entriesHaveTextAfter is monotonic under appends and matches anchor semantics", () => {
    fc.assert(
      fc.property(
        uniqueEntriesArb,
        fc.array(entryArb, { maxLength: 5 }),
        fc.option(smallIdPoolArb, { nil: null }),
        (prefix, suffix, afterId) => {
          const before = entriesHaveTextAfter(prefix, afterId);
          const combined = [...prefix, ...suffix];
          const after = entriesHaveTextAfter(combined, afterId);

          // Once true, appending entries can never make it false (no flicker back)
          if (before) {
            expect(after).toBe(true);
          }

          // Direct anchor check when afterId is null
          if (afterId === null) {
            expect(before).toBe(prefix.some((e) => e.type === "text"));
          } else {
            const idx = prefix.findIndex((e) => e.id === afterId);
            if (idx < 0) {
              expect(before).toBe(false);
            } else {
              const hasCommitted = prefix
                .slice(idx + 1)
                .some((e) => e.type === "text" || e.type === "user");
              expect(before).toBe(hasCommitted);
            }
          }
        },
      ),
      { seed: SEED + 4, numRuns: NUM_RUNS },
    );
  });

  it("shouldShowStreamingText suppresses blank, mismatched-conversation, and committed streams without false suppression on empty finalized text", () => {
    const nonCommittingEntryArb = makeEntryArb(smallIdPoolArb).filter(
      (e) => e.type !== "text" && e.type !== "user",
    );

    fc.assert(
      fc.property(
        nonBlankTextArb,
        fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
        fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
        fc.array(nonCommittingEntryArb, { maxLength: 4 }),
        fc.constantFrom("text" as const, "user" as const),
        (streamText, writingConv, chatConv, trailingNonCommit, commitType) => {
          const anchorEntry: ChatEntry = {
            type: "user",
            id: "anchor-1",
            at: 100,
            text: "prompt",
            files: [],
          };
          const writing: WritingEvent = {
            conversation: writingConv,
            after: "anchor-1",
            text: streamText,
          };

          const baseChat = makeChatResponse({
            paneId: "p1",
            conversation: chatConv,
            fresh: true,
            before: null,
            after: null,
            entries: [anchorEntry, ...trailingNonCommit],
          });

          const convMismatch =
            writingConv !== null && Boolean(chatConv) && writingConv !== chatConv;

          // Before a finalized text or subsequent user entry arrives:
          const beforeCommit = shouldShowStreamingText(writing, baseChat);
          if (convMismatch) {
            expect(beforeCommit).toBeNull();
          } else {
            expect(beforeCommit).toBe(streamText);
          }

          // Once a finalized text or subsequent user entry is appended after anchor:
          const committedEntry: ChatEntry =
            commitType === "text"
              ? { type: "text", id: "final-1", at: 200, text: streamText }
              : { type: "user", id: "next-u", at: 200, text: "next", files: [] };
          const afterCommitChat = makeChatResponse({
            paneId: "p1",
            conversation: chatConv,
            fresh: true,
            before: null,
            after: null,
            entries: [anchorEntry, ...trailingNonCommit, committedEntry],
          });
          expect(shouldShowStreamingText(writing, afterCommitChat)).toBeNull();

          // Whitespace-only streaming text is always suppressed
          expect(shouldShowStreamingText({ ...writing, text: "   \n\t  " }, baseChat)).toBeNull();
          expect(shouldShowStreamingText(null, baseChat)).toBeNull();
        },
      ),
      { seed: SEED + 5, numRuns: NUM_RUNS },
    );
  });

  it("shouldShowStreamingText fallback when anchor is missing suppresses matching text but NOT on whitespace-only last text entry", () => {
    fc.assert(
      fc.property(
        nonBlankTextArb,
        fc.stringMatching(/^[ \t\n]{0,6}$/),
        (streamText, whitespaceOnly) => {
          const writing: WritingEvent = {
            conversation: "c1",
            after: "missing-anchor",
            text: streamText,
          };

          // Matching finalized last text entry -> suppressed
          const matchingChat = makeChatResponse({
            paneId: "p1",
            conversation: "c1",
            fresh: true,
            before: null,
            after: null,
            entries: [{ type: "text", id: "other-1", at: 200, text: streamText }],
          });
          expect(shouldShowStreamingText(writing, matchingChat)).toBeNull();

          // Whitespace-only finalized last text entry must NOT falsely suppress non-empty stream
          const emptyLastChat = makeChatResponse({
            paneId: "p1",
            conversation: "c1",
            fresh: true,
            before: null,
            after: null,
            entries: [{ type: "text", id: "other-2", at: 200, text: whitespaceOnly }],
          });
          expect(shouldShowStreamingText(writing, emptyLastChat)).toBe(streamText);
        },
      ),
      { seed: SEED + 6, numRuns: 100 },
    );
  });

  it("isCompactingActive respects compacts flag and conversation scoping", () => {
    fc.assert(
      fc.property(
        fc.option(
          fc.record({
            conversation: fc.option(fc.constantFrom("c1", "c2"), { nil: null }),
            after: cursorArb,
            text: shortTextArb,
            compacts: fc.option(fc.boolean(), { nil: undefined }),
          }),
          { nil: null },
        ),
        fc.option(fc.option(fc.constantFrom("c1", "c2"), { nil: null }), { nil: null }),
        (writing, chatConvOpt) => {
          const chat =
            chatConvOpt === null
              ? null
              : makeChatResponse({
                  paneId: "p1",
                  conversation: chatConvOpt,
                  fresh: true,
                  before: null,
                  after: null,
                  entries: [],
                });

          const active = isCompactingActive(writing, chat);
          const expected =
            Boolean(writing?.compacts) &&
            !(
              writing!.conversation !== null &&
              Boolean(chat?.conversation) &&
              writing!.conversation !== chat!.conversation
            );
          expect(active).toBe(expected);
        },
      ),
      { seed: SEED + 7, numRuns: NUM_RUNS },
    );
  });
});
