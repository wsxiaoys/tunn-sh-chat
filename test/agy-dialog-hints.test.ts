import { describe, expect, it } from "bun:test";
import {
  buildScreenSnippet,
  ChatService,
  normalizeAgyDialogHints,
  readAgyNoEffortFooterModel,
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

const AGY_COMMAND_APPROVAL_167 = [
  "\x1b[1mRun command\x1b[0m",
  "─".repeat(80),
  "Requesting permission for:",
  "   git status --short",
  "",
  "\x1b[1mAllow this command?\x1b[0m",
  "> 1. Yes",
  "  2. No",
  "  \x1b[1m↑/↓\x1b[0m navigate · \x1b[1mtab\x1b[0m amend · \x1b[1mctrl+g\x1b[0m edit/expand command",
  "esc to cancel                                               Gemini Neon · medium",
].join("\n");

const AGY_NARROW_MULTIROW_APPROVAL_167 = [
  "\x1b[1mRun command\x1b[0m",
  "─".repeat(44),
  "Requesting permission for:",
  "   git diff --stat",
  "",
  "\x1b[1mAllow this command?\x1b[0m",
  "> 1. Yes",
  "  2. No",
  "  \x1b[1m↑/↓\x1b[0m navigate · \x1b[1menter\x1b[0m select · \x1b[1mtab\x1b[0m amend",
  "  \x1b[1mctrl+g\x1b[0m edit/expand command",
  "esc to cancel           Gemini Neon · medium",
].join("\n");

const AGY_NARROW_MULTIROW_APPROVAL_ORCHESTRATOR = [
  "\x1b[1mRun command\x1b[0m",
  "─".repeat(44),
  "Requesting permission for:",
  "   git diff --stat",
  "",
  "Allow this command?",
  "> 1. Yes",
  "  2. No",
  "  ↑/↓ navigate · enter select · tab amend",
  "  ctrl+g edit/expand command",
  "custom status line",
  "esc to cancel        Orchestrator · Neon",
].join("\n");

const AGY_QUEUED_FOOTER_167 = [
  "Working on your request...",
  "─".repeat(80),
  ">",
  "─".repeat(80),
  "press ↑ to edit queued messages                             Gemini Neon · medium",
].join("\n");

const AGY_QUEUED_FOOTER_167_TASKS = [
  "Working on your request...",
  "─".repeat(80),
  ">",
  "─".repeat(80),
  "press ↑ to edit queued messages · 2 task(s) · /tasks        Gemini Neon · high",
].join("\n");

const AGY_QUEUED_FOOTER_167_NARROW = [
  "Working...",
  "─".repeat(44),
  ">",
  "─".repeat(44),
  "press ↑ to edit…        Gemini Neon · medium",
].join("\n");

const AGY_QUEUED_FOOTER_167_ORCHESTRATOR = [
  "Working...",
  "─".repeat(80),
  ">",
  "─".repeat(80),
  "press ↑ to edit queued messages                        Orchestrator · Carbon",
].join("\n");

const AGY_QUEUED_FOOTER_PRE167 = [
  "Working on your request...",
  "─".repeat(80),
  ">",
  "─".repeat(80),
  "Press up to edit queued messages                            Gemini Neon · medium",
].join("\n");

function makeAgyTab(overrides: Partial<MuxerTab> = {}): MuxerTab {
  return {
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
    ...overrides,
  };
}

describe("agy 1.6.7 upstream dialog & queue parsing", () => {
  const realAgy = agentOf("agy")!;

  it("parses raw agy 1.6.7 lowercase ask_question hints natively (question, press, runs)", () => {
    const asked = realAgy.question!(AGY_ASK_QUESTION_167);
    expect(asked).not.toBeNull();
    expect(asked && typeof asked === "object").toBe(true);
    if (asked && typeof asked === "object") {
      expect(asked.text).toBe("Which option do you choose?");
      expect(asked.write).toBe(true);
      expect(asked.many).toBe(false);
      expect(asked.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
    }

    expect(realAgy.press!(AGY_ASK_QUESTION_167, { options: ["1"], text: null })).toEqual({
      at: "[0,[],null]",
      key: "enter",
      last: true,
    });
    expect(realAgy.press!(AGY_ASK_QUESTION_167, { options: ["2"], text: null })).toEqual({
      at: "[0,[],null]",
      key: "down",
    });

    const runs = realAgy.runs!(AGY_ASK_QUESTION_167, {
      model: { id: "gemini-4-neon", name: "gemini-4-neon" },
      effort: "medium",
    });
    expect(runs).toEqual({
      model: { id: "Gemini Neon", name: "Gemini Neon" },
      effort: "medium",
    });
  });

  it("parses raw agy 1.6.7 lowercase Trust this folder? screen natively", () => {
    const asked = realAgy.question!(AGY_TRUST_FOLDER_167);
    expect(asked && typeof asked === "object").toBe(true);
    if (asked && typeof asked === "object") {
      expect(asked.text).toBe("Do you trust the files in this folder?");
      expect(asked.about).toBe("  /home/meng/data/projects/tunn-sh-chat");
      expect(asked.options.map((o) => o.label)).toEqual([
        "Yes, I trust this folder",
        "No, exit",
      ]);
    }
    expect(realAgy.press!(AGY_TRUST_FOLDER_167, { options: ["1"], text: null })).toEqual({
      at: "[0,[],null]",
      key: "enter",
      last: true,
    });
  });

  it("parses raw agy 1.6.7 lowercase command approval hints (tab amend · ctrl+g edit/expand command)", async () => {
    const asked = realAgy.question!(AGY_COMMAND_APPROVAL_167);
    expect(asked && typeof asked === "object").toBe(true);
    if (asked && typeof asked === "object") {
      expect(asked.text).toBe("Allow this command?");
      expect(asked.about).toBe("git status --short");
      expect(asked.options.map((o) => o.label)).toEqual(["Yes", "No"]);
    }
    expect(realAgy.input!(AGY_COMMAND_APPROVAL_167)).toBeNull();
    expect(realAgy.press!(AGY_COMMAND_APPROVAL_167, { options: ["2"], text: null })).toEqual({
      at: "[0,[],null]",
      key: "down",
    });

    const muxer = new MockAgyMuxer([makeAgyTab()], { "t-agy-167": AGY_COMMAND_APPROVAL_167 });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });
    const chat = await service.getPaneChat("t-agy-167");
    expect(chat.pane.status).toBe("blocked");
    expect(chat.question?.unreadable).toBeUndefined();
    expect(chat.question?.text).toBe("Allow this command?");
    expect(chat.question?.about).toBe("git status --short");
    expect(chat.question?.options.map((o) => o.label)).toEqual(["Yes", "No"]);
    expect(chat.runs?.model?.name).toBe("Gemini Neon");
    expect(chat.runs?.effort).toBe("medium");
  });

  it("parses narrow-pane multi-row approval key hints natively and end-to-end through ChatService", async () => {
    const asked = realAgy.question!(AGY_NARROW_MULTIROW_APPROVAL_167);
    expect(asked && typeof asked === "object").toBe(true);
    if (asked && typeof asked === "object") {
      expect(asked.text).toBe("Allow this command?");
      expect(asked.about).toBe("git diff --stat");
      expect(asked.options.map((o) => o.label)).toEqual(["Yes", "No"]);
    }
    expect(realAgy.input!(AGY_NARROW_MULTIROW_APPROVAL_167)).toBeNull();
    expect(realAgy.press!(AGY_NARROW_MULTIROW_APPROVAL_167, { options: ["1"], text: null })).toEqual({
      at: "[0,[],null]",
      key: "enter",
      last: true,
    });
    expect(
      realAgy.runs!(AGY_NARROW_MULTIROW_APPROVAL_167, {
        model: { id: "old", name: "old" },
        effort: "low",
      }),
    ).toEqual({
      model: { id: "Gemini Neon", name: "Gemini Neon" },
      effort: "medium",
    });

    const orchestratorModels = [
      { id: "orch-neon", name: "Orchestrator (Neon)", usual: null, efforts: [] },
      { id: "orch-carbon", name: "Orchestrator (Carbon)", usual: null, efforts: [] },
    ];
    expect(
      readAgyNoEffortFooterModel(AGY_NARROW_MULTIROW_APPROVAL_ORCHESTRATOR, orchestratorModels),
    ).toEqual({
      model: { id: "orch-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    const muxer = new MockAgyMuxer([makeAgyTab()], {
      "t-agy-167": AGY_NARROW_MULTIROW_APPROVAL_167,
    });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });
    const chat = await service.getPaneChat("t-agy-167");
    expect(chat.pane.status).toBe("blocked");
    expect(chat.question?.unreadable).toBeUndefined();
    expect(chat.question?.text).toBe("Allow this command?");
    expect(chat.question?.about).toBe("git diff --stat");
    expect(chat.question?.options.map((o) => o.label)).toEqual(["Yes", "No"]);
    expect(chat.runs?.model?.name).toBe("Gemini Neon");
    expect(chat.runs?.effort).toBe("medium");

    await service.sendAction("t-agy-167", { options: ["1"] });
    expect(muxer.inputs.map((i) => i.req)).toEqual([{ keys: ["Enter"] }]);
  });

  it("detects agy 1.6.7 lowercase press ↑ to edit queued messages in activity(), queued(), footer, and ChatService", async () => {
    expect(realAgy.activity!(AGY_QUEUED_FOOTER_167)).toEqual({ working: true, count: 0 });
    expect(realAgy.queued!(AGY_QUEUED_FOOTER_167)).toBe(1);
    expect(
      realAgy.runs!(AGY_QUEUED_FOOTER_167, {
        model: { id: "old", name: "old" },
        effort: "low",
      }),
    ).toEqual({
      model: { id: "Gemini Neon", name: "Gemini Neon" },
      effort: "medium",
    });

    // With background task count
    expect(realAgy.activity!(AGY_QUEUED_FOOTER_167_TASKS)).toEqual({ working: true, count: 2 });
    expect(realAgy.queued!(AGY_QUEUED_FOOTER_167_TASKS)).toBe(1);

    // Narrow-pane truncated queued hint still detected by queued() and status/runs()
    expect(realAgy.queued!(AGY_QUEUED_FOOTER_167_NARROW)).toBe(1);
    expect(
      realAgy.runs!(AGY_QUEUED_FOOTER_167_NARROW, {
        model: { id: "old", name: "old" },
        effort: "low",
      }),
    ).toEqual({
      model: { id: "Gemini Neon", name: "Gemini Neon" },
      effort: "medium",
    });

    // No-effort Orchestrator footer extraction with 1.6.7 queued hint
    expect(
      readAgyNoEffortFooterModel(AGY_QUEUED_FOOTER_167_ORCHESTRATOR, [
        { id: "orch-carbon", name: "Orchestrator (Carbon)", usual: null, efforts: [] },
      ]),
    ).toEqual({
      model: { id: "orch-carbon", name: "Orchestrator (Carbon)" },
      effort: null,
    });

    // Pre-1.6.7 wording continues to work
    expect(realAgy.activity!(AGY_QUEUED_FOOTER_PRE167)).toEqual({ working: true, count: 0 });
    expect(realAgy.queued!(AGY_QUEUED_FOOTER_PRE167)).toBe(1);

    // End-to-end through ChatService
    const workingTab = makeAgyTab({ status: { state: "working", msg: "Running" } });
    const muxer = new MockAgyMuxer([workingTab], { "t-agy-167": AGY_QUEUED_FOOTER_167 });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });
    const chat = await service.getPaneChat("t-agy-167");
    expect(chat.pane.status).toBe("working");
    expect(chat.queued_count).toBe(1);
    expect(chat.runs?.model?.name).toBe("Gemini Neon");
    expect(chat.runs?.effort).toBe("medium");
  });

  it("wires raw agy 1.6.7 ask_question end-to-end through ChatService without pre-normalization", async () => {
    const muxer = new MockAgyMuxer([makeAgyTab()], { "t-agy-167": AGY_ASK_QUESTION_167_ANSI });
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

describe("normalizeAgyDialogHints (backwards-compatible helper)", () => {
  const realAgy = agentOf("agy")!;

  it("normalizes lowercase hints while preserving ANSI SGR escapes and Title-Case compatibility", () => {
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

  it("handles write-in, submit-all, multi-select, narrow-pane truncation, and ignores prose", () => {
    expect(normalizeAgyDialogHints("  enter submit · esc back")).toBe("  enter Submit · esc Back");
    expect(normalizeAgyDialogHints("  enter submit all · esc back")).toBe(
      "  enter Submit All · esc Back",
    );
    expect(
      normalizeAgyDialogHints(
        "  ↑/↓ navigate · ← back · → next · space toggle · enter write-in · tab amend · ctrl+r review",
      ),
    ).toBe(
      "  ↑/↓ Navigate · ← Back · → Next · space Toggle · enter Write-in · tab Amend · ctrl+r Review",
    );
    // Narrow-pane truncated last hint
    expect(normalizeAgyDialogHints("  ↑/↓ navigate · enter c")).toBe("  ↑/↓ Navigate · enter C");
    // Non-hint prose lines must remain untouched
    const prose = [
      "Please enter submit value in the form.",
      "  enter submit button to proceed",
      "Use ↑/↓ navigate keys in docs.",
    ].join("\n");
    expect(normalizeAgyDialogHints(prose)).toBe(prose);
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
