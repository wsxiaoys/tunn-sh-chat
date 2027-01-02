import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import type { ChatEntry, PaneStatus } from "../src/types.ts";
import {
  didOf,
  filesIn,
  groupTimelineEntries,
  isGroupableUpdateEntry,
  kindOf,
  ownName,
  pathsOf,
  serverOf,
  stabilizeWorkBlockKeys,
  summarizeWorkGroup,
  type TimelineBlock,
  TIMELINE_WINDOW_SIZE,
  windowTimelineBlocks,
  type WorkItemEntry,
  workOf,
} from "../web/src/work-groups.ts";

const SEED = 670_001;
const NUM_RUNS = 200;

const statusArb: fc.Arbitrary<PaneStatus> = fc.constantFrom(
  "working",
  "blocked",
  "error",
  "done",
  "idle",
);

const shortTextArb = fc.oneof(
  fc.constant(""),
  fc.constant("   "),
  fc.constant("Checking src/server.ts\nSecond line"),
  fc.string({ maxLength: 50 }),
);

const toolNameArb = fc.constantFrom(
  "Read",
  "read_file",
  "Edit",
  "Write",
  "apply_patch",
  "Grep",
  "Glob",
  "LS",
  "WebSearch",
  "WebFetch",
  "Bash",
  "exec_command",
  "write_stdin",
  "wait",
  "command_status",
  "TodoWrite",
  "update_plan",
  "AskUserQuestion",
  "ExitPlanMode",
  "Agent",
  "Task",
  "invoke_subagent",
  "mcp__ovis__hand_on",
  "mcp__fs__read_file",
  "mcp__linear__create_issue",
  "mcp__plugin_playwright_playwright__browser_click",
  "mcp__agent__read_order",
  "Skill",
);

const toolSummaryArb = fc.constantFrom(
  "",
  "src/a.ts",
  "./src/a.ts",
  "/repo/src/a.ts",
  "src/a.ts, src/b.ts",
  "bun test",
  "https://example.com/docs",
  "Read",
);

const timestampArb = fc.oneof(
  fc.constant(null),
  fc.nat({ max: 10_000_000 }),
);

function makeEntryArb(id: string): fc.Arbitrary<ChatEntry> {
  return fc.oneof(
    {
      weight: 2,
      arbitrary: fc.record({
        type: fc.constant("user" as const),
        id: fc.constant(id),
        at: timestampArb,
        text: shortTextArb,
        files: fc.array(fc.constantFrom("a.ts", "b.ts"), { maxLength: 2 }),
      }),
    },
    {
      weight: 3,
      arbitrary: fc
        .record({
          at: timestampArb,
          text: shortTextArb,
          update: fc.option(fc.boolean(), { nil: undefined }),
          ends: fc.option(fc.boolean(), { nil: undefined }),
          hands: fc.option(fc.constant(true as const), { nil: undefined }),
          asks: fc.option(fc.constant(true as const), { nil: undefined }),
          pictures: fc.option(fc.constantFrom(0, 1, 2), { nil: undefined }),
        })
        .map(({ at, text, update, ends, hands, asks, pictures }) => ({
          type: "text" as const,
          id,
          at,
          text,
          ...(update !== undefined ? { update } : {}),
          ...(ends !== undefined ? { ends } : {}),
          ...(hands ? { hands } : {}),
          ...(asks ? { asks } : {}),
          ...(pictures !== undefined ? { pictures } : {}),
        })),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        type: fc.constant("thinking" as const),
        id: fc.constant(id),
        at: timestampArb,
        text: shortTextArb,
      }),
    },
    {
      weight: 4,
      arbitrary: fc.record({
        type: fc.constant("tool" as const),
        id: fc.constant(id),
        at: timestampArb,
        name: toolNameArb,
        summary: toolSummaryArb,
        ok: fc.constantFrom(true, false, null),
        detail: fc.boolean(),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        type: fc.constant("files" as const),
        id: fc.constant(id),
        at: timestampArb,
        changed: fc.array(fc.constantFrom("src/a.ts", "src/b.ts"), { maxLength: 3 }),
      }),
    },
    {
      weight: 2,
      arbitrary: fc
        .record({
          at: timestampArb,
          text: shortTextArb,
          of: fc.constantFrom(
            undefined,
            "session",
            "cut",
            "stop",
            "task",
            "output",
            "summary",
            "recap",
          ),
          failed: fc.option(fc.boolean(), { nil: undefined }),
        })
        .map(({ at, text, of, failed }) => ({
          type: "note" as const,
          id,
          at,
          text,
          ...(of !== undefined ? { of } : {}),
          ...(failed !== undefined ? { failed } : {}),
        })),
    },
  );
}

const entriesArb = fc
  .integer({ min: 0, max: 30 })
  .chain((len) =>
    len === 0
      ? fc.constant([] as ChatEntry[])
      : fc.tuple(...Array.from({ length: len }, (_, i) => makeEntryArb(`e${i}`))),
  );

function flattenBlocks(blocks: readonly TimelineBlock[]): ChatEntry[] {
  const out: ChatEntry[] = [];
  for (const block of blocks) {
    if (block.kind === "work") {
      out.push(...block.entries);
    } else {
      out.push(block.entry);
    }
  }
  return out;
}

describe("work-groups property invariants", () => {
  it("conserves every input entry in exact original order with no drops or duplicates", () => {
    fc.assert(
      fc.property(entriesArb, statusArb, (entries, status) => {
        const blocks = groupTimelineEntries(entries, status);
        const flattened = flattenBlocks(blocks);

        // Lossless conservation & exact relative ordering
        expect(flattened).toEqual(entries);
        expect(flattened.map((e) => e.id)).toEqual(entries.map((e) => e.id));

        // Block keys are unique when input entry IDs are unique
        const keys = blocks.map((b) => b.key);
        expect(new Set(keys).size).toBe(keys.length);

        // Every entry ID can be located in exactly one block
        for (const entry of entries) {
          const matches = blocks.filter((b) =>
            b.kind === "work"
              ? b.entries.some((step) => step.id === entry.id)
              : b.entry.id === entry.id,
          );
          expect(matches).toHaveLength(1);
        }
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it("enforces structural WorkGroup invariants (non-empty core work, no non-work entries, trailing-only active)", () => {
    fc.assert(
      fc.property(entriesArb, statusArb, (entries, status) => {
        const blocks = groupTimelineEntries(entries, status);

        for (let i = 0; i < blocks.length; i++) {
          const block = blocks[i]!;
          if (block.kind !== "work") continue;

          // Never empty, always contains at least one thinking/tool core item
          expect(block.entries.length).toBeGreaterThan(0);
          expect(block.entries.some((e) => e.type === "thinking" || e.type === "tool")).toBe(true);

          // Every item inside a WorkGroup must be thinking, tool, files, or groupable update text
          for (const item of block.entries) {
            expect(
              item.type === "thinking" ||
                item.type === "tool" ||
                item.type === "files" ||
                isGroupableUpdateEntry(item),
            ).toBe(true);
          }

          // Only the trailing block may be active
          const isLast = i === blocks.length - 1;
          if (!isLast) {
            expect(block.active).toBe(false);
          } else {
            const hasPendingTool = block.entries.some((e) => e.type === "tool" && e.ok === null);
            expect(block.active).toBe(status === "working" || hasPendingTool);
          }
        }
      }),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("is deterministic/idempotent and appending tail entries never corrupts earlier closed groups", () => {
    const boundaryEntryArb = fc.oneof(
      fc.record({
        type: fc.constant("user" as const),
        id: fc.constant("boundary"),
        at: timestampArb,
        text: shortTextArb,
        files: fc.constant([] as string[]),
      }),
      fc.record({
        type: fc.constant("text" as const),
        id: fc.constant("boundary"),
        at: timestampArb,
        text: shortTextArb,
      }),
      fc.record({
        type: fc.constant("note" as const),
        id: fc.constant("boundary"),
        at: timestampArb,
        text: shortTextArb,
        of: fc.constantFrom("session", "cut", "stop", "task", "output"),
      }),
    );

    const tailArb = fc
      .integer({ min: 1, max: 12 })
      .chain((len) =>
        fc.tuple(...Array.from({ length: len }, (_, i) => makeEntryArb(`tail-${i}`))),
      );

    fc.assert(
      fc.property(entriesArb, boundaryEntryArb, tailArb, statusArb, statusArb, (prefix, boundary, tail, s1, s2) => {
        const closedPrefix: ChatEntry[] = [...prefix, boundary];

        // Determinism / idempotence
        const firstRun = groupTimelineEntries(closedPrefix, s1);
        const secondRun = groupTimelineEntries(closedPrefix, s1);
        expect(secondRun).toEqual(firstRun);

        // Appending arbitrary tail entries under any paneStatus never mutates closed prefix blocks
        const withTail = groupTimelineEntries([...closedPrefix, ...tail], s2);
        expect(withTail.slice(0, firstRun.length)).toEqual(firstRun);
      }),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );
  });

  it("stabilizes WorkGroup React keys when older work steps are prepended (Ovis steady)", () => {
    const workEntryArb = (id: string): fc.Arbitrary<ChatEntry> =>
      fc.oneof(
        fc.record({
          type: fc.constant("thinking" as const),
          id: fc.constant(id),
          at: timestampArb,
          text: shortTextArb,
        }),
        fc.record({
          type: fc.constant("tool" as const),
          id: fc.constant(id),
          at: timestampArb,
          name: toolNameArb,
          summary: toolSummaryArb,
          ok: fc.constantFrom(true, false, null),
          detail: fc.boolean(),
        }),
      );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }).chain((n) =>
          fc.tuple(...Array.from({ length: n }, (_, i) => workEntryArb(`older-${i}`))),
        ),
        fc.integer({ min: 1, max: 5 }).chain((n) =>
          fc.tuple(...Array.from({ length: n }, (_, i) => workEntryArb(`newer-${i}`))),
        ),
        statusArb,
        (older, newer, status) => {
          const keyMap = new Map<string, string>();
          const initialBlocks = stabilizeWorkBlockKeys(groupTimelineEntries(newer, status), keyMap);
          expect(initialBlocks).toHaveLength(1);
          const originalKey = initialBlocks[0]!.key;

          const prependedBlocks = stabilizeWorkBlockKeys(
            groupTimelineEntries([...older, ...newer], status),
            keyMap,
          );
          expect(prependedBlocks).toHaveLength(1);
          expect(prependedBlocks[0]!.key).toBe(originalKey);
        },
      ),
      { seed: SEED + 3, numRuns: NUM_RUNS },
    );
  });

  it("enforces windowTimelineBlocks bounds, suffix conservation, and never drops the latest turn", () => {
    const visibleCountArb = fc.oneof(
      fc.integer({ min: -50, max: 100 }),
      fc.double({ min: -10, max: 80 }),
      fc.constantFrom(0, 1, TIMELINE_WINDOW_SIZE, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
    );

    fc.assert(
      fc.property(entriesArb, statusArb, visibleCountArb, (entries, status, visibleCount) => {
        const blocks = groupTimelineEntries(entries, status);
        const { visible, hiddenCount } = windowTimelineBlocks(blocks, visibleCount);

        expect(Number.isInteger(hiddenCount)).toBe(true);
        expect(hiddenCount).toBeGreaterThanOrEqual(0);
        expect(visible.length + hiddenCount).toBe(blocks.length);
        expect(visible).toEqual(blocks.slice(hiddenCount));

        if (blocks.length === 0) {
          expect(visible).toEqual([]);
          expect(hiddenCount).toBe(0);
        } else {
          // Never drops the latest block/turn
          expect(visible.length).toBeGreaterThanOrEqual(1);
          expect(visible.at(-1)).toEqual(blocks.at(-1));

          // Respects finite positive bounds
          if (Number.isFinite(visibleCount) && visibleCount >= 1) {
            expect(visible.length).toBeLessThanOrEqual(Math.floor(visibleCount));
          }
        }
      }),
      { seed: SEED + 4, numRuns: NUM_RUNS },
    );

    // Huge array stress check: never throws and preserves exact tail
    const huge: TimelineBlock[] = Array.from({ length: 15_000 }, (_, i) => ({
      kind: "entry",
      key: `h-${i}`,
      entry: { type: "text", id: `h-${i}`, at: i, text: `m${i}` },
    }));
    const windowed = windowTimelineBlocks(huge, TIMELINE_WINDOW_SIZE);
    expect(windowed.visible).toHaveLength(TIMELINE_WINDOW_SIZE);
    expect(windowed.hiddenCount).toBe(15_000 - TIMELINE_WINDOW_SIZE);
    expect(windowed.visible.at(-1)?.key).toBe("h-14999");
  });

  it("summarizes arbitrary work groups without throwing or producing NaN/empty labels", () => {
    const workItemArb = (id: string): fc.Arbitrary<WorkItemEntry> =>
      fc.oneof(
        fc.record({
          type: fc.constant("thinking" as const),
          id: fc.constant(id),
          at: fc.oneof(timestampArb, fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY)),
          text: shortTextArb,
        }),
        fc.record({
          type: fc.constant("tool" as const),
          id: fc.constant(id),
          at: fc.oneof(timestampArb, fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY)),
          name: toolNameArb,
          summary: toolSummaryArb,
          ok: fc.constantFrom(true, false, null),
          detail: fc.boolean(),
        }),
        fc.record({
          type: fc.constant("files" as const),
          id: fc.constant(id),
          at: timestampArb,
          changed: fc.array(fc.constantFrom("a.ts", "b.ts"), { maxLength: 3 }),
        }),
        fc.record({
          type: fc.constant("text" as const),
          id: fc.constant(id),
          at: timestampArb,
          text: shortTextArb,
          update: fc.constant(true),
        }),
      );

    const workGroupArb = fc
      .integer({ min: 0, max: 16 })
      .chain((len) =>
        len === 0
          ? fc.constant([] as WorkItemEntry[])
          : fc.tuple(...Array.from({ length: len }, (_, i) => workItemArb(`w${i}`))),
      );

    fc.assert(
      fc.property(
        workGroupArb,
        fc.boolean(),
        fc.oneof(fc.nat({ max: 20_000_000 }), fc.constant(Number.NaN)),
        (items, active, nowMs) => {
          const summary = summarizeWorkGroup(items, active, nowMs);
          expect(summary.label.length).toBeGreaterThan(0);
          expect(summary.label).not.toContain("NaN");
          if (summary.durationSec !== null) {
            expect(Number.isFinite(summary.durationSec)).toBe(true);
            expect(summary.durationSec).toBeGreaterThanOrEqual(0);
          }
          expect(summary.toolCount).toBe(items.filter((i) => i.type === "tool").length);
          expect(summary.thoughtCount).toBe(items.filter((i) => i.type === "thinking").length);
        },
      ),
      { seed: SEED + 5, numRuns: NUM_RUNS },
    );
  });

  it("handles edge cases cleanly: update+files without core work, interrupted turns, session/cut notes, and Ovis didOf", () => {
    // [update: true, files] with no thinking/tool must NOT become a WorkGroup
    const updateThenFiles: ChatEntry[] = [
      { type: "text", id: "up1", at: 1_000, text: "Checking...", update: true },
      { type: "files", id: "f1", at: 2_000, changed: ["src/a.ts"] },
    ];
    expect(groupTimelineEntries(updateThenFiles, "idle").map((b) => b.kind)).toEqual([
      "entry",
      "entry",
    ]);

    // Interrupted turn (pending tool + update + stop/cut note) closes work and exposes last update
    const interrupted: ChatEntry[] = [
      { type: "user", id: "u1", at: 1_000, text: "Build", files: [] },
      { type: "tool", id: "t1", at: 2_000, name: "Bash", summary: "bun run build", ok: null, detail: true },
      { type: "text", id: "up1", at: 3_000, text: "Almost done...", update: true },
      { type: "note", id: "n1", at: 4_000, of: "stop", text: "Stopped by user" },
    ];
    const interruptedBlocks = groupTimelineEntries(interrupted, "idle");
    expect(interruptedBlocks.map((b) => b.kind)).toEqual(["entry", "work", "entry", "entry"]);
    expect(interruptedBlocks[1]?.kind === "work" && interruptedBlocks[1].active).toBe(false);
    expect(interruptedBlocks[2]?.kind === "entry" && interruptedBlocks[2].entry.id).toBe("up1");

    // Multiple trailing update texts before session/cut keep intermediate updates folded and last update visible
    const multiTrailing: ChatEntry[] = [
      { type: "tool", id: "t1", at: 1_000, name: "Read", summary: "a.ts", ok: true, detail: false },
      { type: "text", id: "up1", at: 2_000, text: "Step 1", update: true },
      { type: "text", id: "up2", at: 3_000, text: "Step 2", update: true },
      { type: "note", id: "s1", at: 4_000, of: "session", title: "peer", text: "Next task" },
    ];
    const mtBlocks = groupTimelineEntries(multiTrailing, "done");
    expect(mtBlocks.map((b) => b.kind)).toEqual(["work", "entry", "entry"]);
    expect(mtBlocks[0]?.kind === "work" && mtBlocks[0].entries.map((e) => e.id)).toEqual(["t1", "up1"]);
    expect(mtBlocks[1]?.kind === "entry" && mtBlocks[1].entry.id).toBe("up2");

    // ends: true text is never swallowed as a groupable update
    const endingUpdate: ChatEntry = {
      type: "text",
      id: "end1",
      at: 5_000,
      text: "Final answer",
      update: true,
      ends: true,
    };
    expect(isGroupableUpdateEntry(endingUpdate)).toBe(false);

    // Ovis didOf accuracy: file dedup, continuation collapse, failed edit exclusion, MCP unwrapping
    expect(ownName("mcp__plugin_playwright_playwright__browser_click")).toBe("browser_click");
    expect(serverOf("mcp__plugin_playwright_playwright__browser_click")).toBe("playwright");
    expect(serverOf("mcp__claude_ai_Gmail__search")).toBe("Gmail");
    expect(kindOf("exec_command")).toBe("command");
    expect(kindOf("write_stdin")).toBe("command");
    expect(kindOf("TodoWrite")).toBe("plan");
    expect(kindOf("AskUserQuestion")).toBe("ask");
    expect(kindOf("mcp__wiki__ask_question")).toBe("other");
    expect(filesIn(["/repo/src/a.ts", "src/a.ts", "./src/a.ts", "src/b.ts"])).toBe(2);

    const toolBurst: Extract<ChatEntry, { type: "tool" }>[] = [
      { type: "tool", id: "1", at: 1, name: "Read", summary: "/repo/a.ts", ok: true, detail: false },
      { type: "tool", id: "2", at: 2, name: "Read", summary: "./a.ts", ok: true, detail: false },
      { type: "tool", id: "3", at: 3, name: "Edit", summary: "/repo/b.ts", ok: false, detail: false },
      { type: "tool", id: "4", at: 4, name: "exec_command", summary: "bun test", ok: true, detail: true },
      { type: "tool", id: "5", at: 5, name: "write_stdin", summary: "", ok: true, detail: false },
      { type: "tool", id: "6", at: 6, name: "mcp__linear__create_issue", summary: "T-670", ok: true, detail: false },
    ];
    expect(pathsOf(toolBurst[5]!)).toEqual([]);
    expect(workOf(toolBurst[5]!)).toBe("other");
    expect(didOf(toolBurst)).toEqual({
      edited: 0,
      read: 1,
      searched: 0,
      looked: 0,
      ran: 1,
      asked: false,
      planned: false,
      helped: 0,
      others: [["linear", 1]],
    });

    // Turn boundary classification conservation & roles
    // Work block keys stabilize across prepends
    const keyMap = new Map<string, string>();
    const initial = stabilizeWorkBlockKeys(
      groupTimelineEntries(
        [{ type: "tool", id: "t2", at: 2_000, name: "Bash", summary: "echo ok", ok: true, detail: false }],
        "idle",
      ),
      keyMap,
    );
    const prepended = stabilizeWorkBlockKeys(
      groupTimelineEntries(
        [
          { type: "tool", id: "t1", at: 1_000, name: "Read", summary: "a.ts", ok: true, detail: false },
          { type: "tool", id: "t2", at: 2_000, name: "Bash", summary: "echo ok", ok: true, detail: false },
        ],
        "idle",
      ),
      keyMap,
    );
    expect(prepended[0]?.key).toBe(initial[0]?.key);
  });
});
