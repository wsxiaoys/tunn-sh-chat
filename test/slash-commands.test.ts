import { describe, expect, it } from "bun:test";
import type { SlashCommand } from "../src/types.ts";
import { extractSlashQuery, filterSlashCommands } from "../web/src/slash-commands.ts";

describe("extractSlashQuery", () => {
  it("extracts slash queries only at start of draft without whitespace", () => {
    expect(extractSlashQuery("/")).toBe("");
    expect(extractSlashQuery("/com")).toBe("com");
    expect(extractSlashQuery("/code-review")).toBe("code-review");
    expect(extractSlashQuery("/skill:deploy")).toBe("skill:deploy");
  });

  it("returns null for empty, mid-line, leading-space, or whitespace-containing drafts", () => {
    expect(extractSlashQuery("")).toBeNull();
    expect(extractSlashQuery("hello")).toBeNull();
    expect(extractSlashQuery("hello /compact")).toBeNull();
    expect(extractSlashQuery(" /compact")).toBeNull();
    expect(extractSlashQuery("/compact now")).toBeNull();
    expect(extractSlashQuery("/compact\nmore")).toBeNull();
    expect(extractSlashQuery("/compact\t")).toBeNull();
  });
});

describe("filterSlashCommands", () => {
  const sample: SlashCommand[] = [
    { name: "plan", about: "Plan before it changes anything" },
    { name: "autocompact", about: "Configure automatic context compaction" },
    { name: "compact", about: "Summarize the conversation to free context" },
    { name: "compact-fast", about: "Quickly compact recent turns" },
    { name: "review", about: "Review the changes or a pull request" },
    { name: "context", about: "Show what fills the context window" },
    { name: "clear", about: "Start a new conversation" },
  ];

  it("ranks exact > prefix > name substring > about match (case-insensitive)", () => {
    const matches = filterSlashCommands(sample, "COMPACT");
    expect(matches.map((c) => c.name)).toEqual([
      "compact",
      "compact-fast",
      "autocompact",
    ]);

    const aboutRanked = filterSlashCommands(
      [
        { name: "help", about: "Show plan and available tools" },
        { name: "replan", about: "Update the strategy" },
        { name: "plan-mode", about: "Switch planning mode" },
        { name: "plan", about: "Write a plan" },
      ],
      "plan",
    );
    expect(aboutRanked.map((c) => c.name)).toEqual([
      "plan",
      "plan-mode",
      "replan",
      "help",
    ]);
  });

  it("deduplicates by name (stripping leading slashes and keeping first non-empty about) and enforces limit", () => {
    const dupes: SlashCommand[] = [
      { name: "/compact", about: "" },
      { name: "compact", about: "Summarize conversation" },
      { name: "COMPACT", about: "Duplicate description ignored" },
      { name: "plan", about: "  Plan first  " },
      { name: "", about: "empty ignored" },
      { name: "///", about: "slashes-only ignored" },
    ];
    const filtered = filterSlashCommands(dupes, "");
    expect(filtered).toEqual([
      { name: "compact", about: "Summarize conversation" },
      { name: "plan", about: "Plan first" },
    ]);

    const many: SlashCommand[] = Array.from({ length: 20 }, (_, i) => ({
      name: `cmd-${i}`,
      about: `Command ${i}`,
    }));
    expect(filterSlashCommands(many, "")).toHaveLength(12);
    expect(filterSlashCommands(many, "", 5)).toHaveLength(5);
    expect(filterSlashCommands(many, "", 0)).toEqual([]);
  });
});
