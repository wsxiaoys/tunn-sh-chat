import { describe, expect, it } from "bun:test";
import {
  buildScreenSnippet,
  ChatService,
  normalizeAgyDialogHints,
} from "../src/chat-service.ts";
import type {
  MuxerClientLike,
  MuxerInputRequest,
  MuxerInputResponse,
  MuxerScreenResponse,
  MuxerTab,
  MuxerTabsResponse,
} from "../src/muxer-client.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import { cells } from "../vendor/ovis/packages/agents/screen.ts";

class MockAgyMuxer implements MuxerClientLike {
  readonly sockPath = "/tmp/mock-agy.sock";
  tabs: MuxerTab[];
  screens: Record<string, string>;
  inputs: Array<{ id: string; req: MuxerInputRequest }> = [];

  constructor(tabs: MuxerTab[], screens: Record<string, string>) {
    this.tabs = tabs;
    this.screens = screens;
  }

  async listTabs(): Promise<MuxerTabsResponse> {
    return { muxer: "tmux", tabs: this.tabs };
  }

  async getScreen(tabId: string): Promise<MuxerScreenResponse> {
    return { id: tabId, ansi: true, screen: this.screens[tabId] ?? "" };
  }

  async sendInput(tabId: string, req: MuxerInputRequest): Promise<MuxerInputResponse> {
    this.inputs.push({ id: tabId, req });
    return { ok: true };
  }
}

const AGY_ASK_QUESTION_167 = [
  "Question",
  "─".repeat(80),
  "Question 1/1: Which option do you choose?",
  "> 1. Alpha",
  "  2. Beta",
  "  3. Write-in...",
  "  ↑/↓ navigate · enter select · esc skip",
  "esc to cancel                                               Gemini Neon · medium",
].join("\n");

const AGY_ASK_QUESTION_167_ANSI = [
  "\x1b[1mQuestion\x1b[0m",
  "─".repeat(80),
  "Question 1/1: Which option do you choose?",
  "> 1. Alpha",
  "  2. Beta",
  "  3. Write-in...",
  "  \x1b[1m↑/↓\x1b[0m navigate · \x1b[1menter\x1b[0m select · \x1b[1mesc\x1b[0m skip",
  "esc to cancel                                               Gemini Neon · medium",
].join("\n");

const AGY_TRUST_FOLDER_167 = [
  "\x1b[1mAccessing workspace:\x1b[0m",
  "",
  "  /home/meng/data/projects/tunn-sh-chat",
  "",
  "Do you trust the files in this folder?",
  "",
  "> Yes, I trust this folder",
  "  No, exit",
  "  \x1b[1m↑/↓\x1b[0m navigate · \x1b[1menter\x1b[0m confirm",
].join("\n");

describe("normalizeAgyDialogHints", () => {
  const realAgy = agentOf("agy")!;

  it("normalizes agy 1.6.7 ask_question hints so agy.question, agy.press, and agy.runs succeed", () => {
    // Raw 1.6.7 lowercase hints break vendor/ovis agy parsers
    expect(realAgy.question!(AGY_ASK_QUESTION_167)).toBeNull();
    const rawRuns = realAgy.runs!(AGY_ASK_QUESTION_167, {
      model: { id: "gemini-4-neon", name: "gemini-4-neon" },
      effort: "medium",
    });
    expect(rawRuns.model?.name).toBe("gemini-4-neon");

    const normalized = normalizeAgyDialogHints(AGY_ASK_QUESTION_167);
    expect(normalized).toContain("  ↑/↓ Navigate · enter Select · esc Skip");

    const asked = realAgy.question!(normalized);
    expect(asked).not.toBeNull();
    expect(asked && typeof asked === "object").toBe(true);
    if (asked && typeof asked === "object") {
      expect(asked.text).toBe("Which option do you choose?");
      expect(asked.write).toBe(true);
      expect(asked.many).toBe(false);
      expect(asked.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
    }

    expect(realAgy.press!(normalized, { options: ["1"], text: null })).toEqual({
      at: "[0,[],null]",
      key: "enter",
      last: true,
    });
    expect(realAgy.press!(normalized, { options: ["2"], text: null })).toEqual({
      at: "[0,[],null]",
      key: "down",
    });

    const runs = realAgy.runs!(normalized, {
      model: { id: "gemini-4-neon", name: "gemini-4-neon" },
      effort: "medium",
    });
    expect(runs).toEqual({
      model: { id: "Gemini Neon", name: "Gemini Neon" },
      effort: "medium",
    });
  });

  it("preserves inline ANSI SGR escapes on rewritten hint lines so isBold/isOwn stay intact", () => {
    const normalized = normalizeAgyDialogHints(AGY_ASK_QUESTION_167_ANSI);
    const hintLine = normalized.split("\n")[6]!;
    expect(hintLine).toBe(
      "  \x1b[1m↑/↓\x1b[0m Navigate · \x1b[1menter\x1b[0m Select · \x1b[1mesc\x1b[0m Skip",
    );
    expect(cells(hintLine).some(({ bold }) => bold)).toBe(true);

    const asked = realAgy.question!(normalized);
    expect(asked && typeof asked === "object" ? asked.options.map((o) => o.label) : null).toEqual([
      "Alpha",
      "Beta",
    ]);
  });

  it("normalizes agy 1.6.7 Trust this folder? screen for structured question & press", () => {
    expect(realAgy.question!(AGY_TRUST_FOLDER_167)).toBeNull();

    const normalized = normalizeAgyDialogHints(AGY_TRUST_FOLDER_167);
    const asked = realAgy.question!(normalized);
    expect(asked && typeof asked === "object").toBe(true);
    if (asked && typeof asked === "object") {
      expect(asked.text).toBe("Do you trust the files in this folder?");
      expect(asked.about).toBe("  /home/meng/data/projects/tunn-sh-chat");
      expect(asked.options.map((o) => o.label)).toEqual([
        "Yes, I trust this folder",
        "No, exit",
      ]);
    }
    expect(realAgy.press!(normalized, { options: ["1"], text: null })).toEqual({
      at: "[0,[],null]",
      key: "enter",
      last: true,
    });
  });

  it("handles write-in, submit-all, multi-select, narrow-pane truncation, and ignores prose", () => {
    expect(
      normalizeAgyDialogHints("  enter submit · esc back"),
    ).toBe("  enter Submit · esc Back");
    expect(
      normalizeAgyDialogHints("  enter submit all · esc back"),
    ).toBe("  enter Submit All · esc Back");
    expect(
      normalizeAgyDialogHints(
        "  ↑/↓ navigate · ← back · → next · space toggle · enter write-in · tab amend · ctrl+r review",
      ),
    ).toBe(
      "  ↑/↓ Navigate · ← Back · → Next · space Toggle · enter Write-in · tab Amend · ctrl+r Review",
    );
    // Narrow-pane truncated last hint
    expect(normalizeAgyDialogHints("  ↑/↓ navigate · enter c")).toBe(
      "  ↑/↓ Navigate · enter C",
    );
    // Non-hint prose lines must remain untouched
    const prose = [
      "Please enter submit value in the form.",
      "  enter submit button to proceed",
      "Use ↑/↓ navigate keys in docs.",
    ].join("\n");
    expect(normalizeAgyDialogHints(prose)).toBe(prose);
  });

  it("wires normalization end-to-end through ChatService for real agy panes", async () => {
    const tab: MuxerTab = {
      id: "t-agy-167",
      title: "Antigravity CLI · demo",
      app: "agy",
      workspace: "ws",
      workspace_label: "dev",
      cwd: "/tmp/demo",
      cwd_label: "demo",
      active: true,
      status: { state: "blocked", msg: "Waiting for input" },
      foreground: { pid: 4242, name: "agy", argv: ["agy"] },
    };
    const muxer = new MockAgyMuxer([tab], { "t-agy-167": AGY_ASK_QUESTION_167_ANSI });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });

    const chat = await service.getPaneChat("t-agy-167");
    expect(chat.pane.status).toBe("blocked");
    expect(chat.question?.unreadable).toBeUndefined();
    expect(chat.question?.text).toBe("Which option do you choose?");
    expect(chat.question?.write).toBe(true);
    expect(chat.question?.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
    expect(chat.runs?.model?.name).toBe("Gemini Neon");
    expect(chat.runs?.effort).toBe("medium");

    await service.sendAction("t-agy-167", { options: ["1"] });
    expect(muxer.inputs.map((i) => i.req)).toEqual([{ keys: ["Enter"] }]);
  });
});

describe("buildScreenSnippet", () => {
  it("trims trailing empty lines, keeps last 20 non-empty lines, and collapses multi-blank runs", () => {
    const lines: string[] = [];
    for (let i = 1; i <= 30; i++) {
      lines.push(`Line ${i}`);
      if (i === 15) {
        lines.push("", "", "", "");
      }
    }
    lines.push("", "   ", "");

    const snippet = buildScreenSnippet(lines.join("\n"));
    const outLines = snippet.split("\n");
    const nonEmpty = outLines.filter((l) => l.trim().length > 0);
    expect(nonEmpty).toHaveLength(20);
    expect(nonEmpty[0]).toBe("Line 11");
    expect(nonEmpty[19]).toBe("Line 30");
    // Multi-blank run collapsed to a single blank line
    expect(snippet).not.toContain("\n\n\n");
    expect(outLines.at(-1)).toBe("Line 30");
  });
});
