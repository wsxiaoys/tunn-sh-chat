import { describe, expect, it } from "bun:test";
import type { ChatEntry } from "../src/types.ts";
import {
  extractThoughtPreview,
  formatDuration,
  formatTokens,
  groupTimelineEntries,
  shouldClampThinkingText,
  shouldClampUserText,
  summarizeWorkGroup,
} from "../web/src/work-groups.ts";

describe("groupTimelineEntries", () => {
  it("folds consecutive thinking, tool, and adjacent files entries into one WorkGroup", () => {
    const entries: ChatEntry[] = [
      { type: "user", id: "u1", at: 1_000, text: "Fix the bug", files: [] },
      { type: "thinking", id: "th1", at: 2_000, text: "Checking server.ts first." },
      { type: "tool", id: "t1", at: 3_000, name: "Read", summary: "src/server.ts", ok: true, detail: true },
      { type: "tool", id: "t2", at: 5_000, name: "Edit", summary: "src/server.ts", ok: true, detail: true },
      { type: "files", id: "f1", at: 6_000, changed: ["src/server.ts"] },
      { type: "text", id: "a1", at: 8_000, text: "Fixed it." },
      { type: "files", id: "f2", at: 9_000, changed: ["README.md"] },
      { type: "note", id: "n1", at: 10_000, of: "stop", text: "Request interrupted by user" },
    ];

    const blocks = groupTimelineEntries(entries, "idle");
    expect(blocks.map((b) => b.kind)).toEqual(["entry", "work", "entry", "entry", "entry"]);
    const work = blocks[1];
    expect(work?.kind).toBe("work");
    if (work?.kind === "work") {
      expect(work.entries.map((e) => e.id)).toEqual(["th1", "t1", "t2", "f1"]);
      expect(work.active).toBe(false);
    }
    // Standalone files entry after text stays an entry
    const standaloneFiles = blocks[3];
    expect(standaloneFiles?.kind).toBe("entry");
    if (standaloneFiles?.kind === "entry") {
      expect(standaloneFiles.entry.id).toBe("f2");
    }
  });

  it("marks a trailing work group active when status is working or a tool is pending", () => {
    const workingEntries: ChatEntry[] = [
      { type: "user", id: "u1", at: 1_000, text: "Run tests", files: [] },
      { type: "thinking", id: "th1", at: 2_000, text: "Running bun test now." },
    ];
    const blocks1 = groupTimelineEntries(workingEntries, "working");
    expect(blocks1[1]?.kind === "work" && blocks1[1].active).toBe(true);

    const pendingToolEntries: ChatEntry[] = [
      { type: "user", id: "u1", at: 1_000, text: "Run tests", files: [] },
      { type: "tool", id: "t1", at: 2_000, name: "Bash", summary: "bun test", ok: null, detail: true },
    ];
    const blocks2 = groupTimelineEntries(pendingToolEntries, "idle");
    expect(blocks2[1]?.kind === "work" && blocks2[1].active).toBe(true);

    // Non-trailing work group is never marked active
    const completedTurn: ChatEntry[] = [
      { type: "thinking", id: "th1", at: 2_000, text: "Done." },
      { type: "text", id: "a1", at: 3_000, text: "Here is the answer." },
    ];
    const blocks3 = groupTimelineEntries(completedTurn, "working");
    expect(blocks3[0]?.kind === "work" && blocks3[0].active).toBe(false);
  });
});

describe("summarizeWorkGroup", () => {
  it("formats single-thought collapsed preview cleanly", () => {
    const summary = summarizeWorkGroup(
      [
        {
          type: "thinking",
          id: "th1",
          at: 10_000,
          text: "\n## Inspecting `src/server.ts` for helper routes\nMore details below.",
        },
      ],
      false,
    );
    expect(summary.isSingleThought).toBe(true);
    expect(summary.label).toBe("Thought");
    expect(summary.preview).toBe("Inspecting src/server.ts for helper routes");
    expect(summary.durationSec).toBeNull();
  });

  it("summarizes categorized tool calls, errors, and elapsed duration", () => {
    const summary = summarizeWorkGroup(
      [
        { type: "thinking", id: "th1", at: 10_000, text: "Plan" },
        { type: "tool", id: "t1", at: 11_000, name: "Read", summary: "a.ts", ok: true, detail: false },
        { type: "tool", id: "t2", at: 12_000, name: "Read", summary: "b.ts", ok: true, detail: false },
        { type: "tool", id: "t3", at: 18_000, name: "Bash", summary: "bun test", ok: false, detail: true },
      ],
      false,
    );
    expect(summary.isSingleThought).toBe(false);
    expect(summary.label).toBe("Thought · Read 2 files, ran 1 command");
    expect(summary.durationSec).toBe(8);
    expect(summary.hasError).toBe(true);
  });

  it("shows live running tool summary and elapsed seconds while active", () => {
    const summary = summarizeWorkGroup(
      [
        { type: "thinking", id: "th1", at: 100_000, text: "Checking" },
        { type: "tool", id: "t1", at: 102_000, name: "Bash", summary: "bun run compile", ok: null, detail: true },
      ],
      true,
      115_000,
    );
    expect(summary.label).toBe("Running Bash · bun run compile");
    expect(summary.durationSec).toBe(15);
  });

  it("falls back to compact tool call count when more than 3 tool categories appear", () => {
    const summary = summarizeWorkGroup(
      [
        { type: "thinking", id: "th1", at: 1_000, text: "All tools" },
        { type: "tool", id: "t1", at: 2_000, name: "Read", summary: "a.ts", ok: true, detail: false },
        { type: "tool", id: "t2", at: 3_000, name: "Grep", summary: "foo", ok: true, detail: false },
        { type: "tool", id: "t3", at: 4_000, name: "Edit", summary: "a.ts", ok: true, detail: false },
        { type: "tool", id: "t4", at: 5_000, name: "Bash", summary: "bun test", ok: true, detail: false },
      ],
      false,
    );
    expect(summary.label).toBe("Thought · 4 tool calls");
    expect(summary.durationSec).toBe(4);
  });
});

describe("formatting and clamping helpers", () => {
  it("formats durations and token counts compactly", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(125)).toBe("2m 5s");
    expect(formatDuration(3_660)).toBe("1h 1m");

    expect(formatTokens(850)).toBe("850");
    expect(formatTokens(1_500)).toBe("1.5k");
    expect(formatTokens(42_400)).toBe("42k");
    expect(formatTokens(1_250_000)).toBe("1.3M");
  });

  it("clamps long user prompts and long thinking blocks", () => {
    expect(shouldClampUserText("short prompt")).toBe(false);
    expect(shouldClampUserText(Array.from({ length: 13 }, (_, i) => `line ${i}`).join("\n"))).toBe(true);
    expect(shouldClampUserText("x".repeat(901))).toBe(true);

    expect(shouldClampThinkingText("short thought")).toBe(false);
    expect(shouldClampThinkingText(Array.from({ length: 17 }, (_, i) => `step ${i}`).join("\n"))).toBe(true);
  });

  it("extracts cleaned single-line thought previews", () => {
    expect(extractThoughtPreview("   \n- **Check** `api.ts` routes\nnext line")).toBe("Check api.ts routes");
    expect(extractThoughtPreview("a".repeat(200), 20)).toBe(`${"a".repeat(19)}…`);
  });
});
