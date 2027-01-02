import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ChatService,
  ChatServiceError,
  computePasteSettleMaxMs,
  matchesPastedText,
} from "../src/chat-service.ts";
import {
  type MuxerClientLike,
  type MuxerInputRequest,
  type MuxerTab,
} from "../src/muxer-client.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import {
  type DraftConflictsByPane,
  getPaneDraftConflict,
  setPaneDraftConflict,
} from "../web/src/App.tsx";
import {
  createPendingMessage,
  dismissPaneDraftConflictPending,
  getPendingForPane,
  markPendingDraftConflict,
  markPendingFailed,
  markPendingRetrying,
} from "../web/src/pending-messages.ts";
import { TimelineList } from "../web/src/Timeline.tsx";

const RULE = "─".repeat(64);
const FOOTER_IDLE = "? for shortcuts                             Gemini Neon · high";

function makeAgyScreen(promptLines: readonly string[], header = "✦ Ready."): string {
  return [header, RULE, ...promptLines, RULE, FOOTER_IDLE].join("\n");
}

function makeTab(id: string, overrides: Partial<MuxerTab> = {}): MuxerTab {
  return {
    id,
    title: "agy",
    app: "agy",
    workspace: "ws-1",
    workspace_label: "dev",
    cwd: `/tmp/${id}`,
    cwd_label: id,
    active: true,
    status: { state: "idle" },
    foreground: { pid: 6100, name: "agy", argv: ["agy"], cwd: `/tmp/${id}` },
    ...overrides,
  };
}

describe("T-653 Defect 1: matchesPastedText soft-wrap, scrolled tails, and inline badges", () => {
  it("matches wrapped CJK sentences without spaces across 2+ terminal lines", () => {
    const expected =
      "请帮我检查一下为什么每次在手机端发送较长的中文消息时文字已经进了终端输入框但是没有按回车并且界面报错";
    const wrapped2 =
      "请帮我检查一下为什么每次在手机端发送较长的中文消息时文字已经进了终端输入框但\n  是没有按回车并且界面报错";
    const wrapped3 =
      "请帮我检查一下为什么每次在手机端发送较长的\n  中文消息时文字已经进了终端输入框但\n  是没有按回车并且界面报错";

    expect(matchesPastedText(wrapped2, expected)).toBe(true);
    expect(matchesPastedText(wrapped3, expected)).toBe(true);
    // Short CJK wrapped mid-phrase still matches as a complete soft-wrap
    expect(matchesPastedText("你好\n  世界!", "你好世界!")).toBe(true);
    // Zero-width spaces injected by TUI do not break match
    expect(matchesPastedText(`请帮我检查一下\u200B\n  为什么报错`, "请帮我检查一下为什么报错")).toBe(true);
  });

  it("matches wrapped long URLs, file paths, and multi-line English text", () => {
    const urlMsg =
      "Inspect https://github.com/org/repo/blob/main/packages/core/src/deeply/nested/module.ts?foo=bar&baz=qux please";
    const wrappedUrl =
      "Inspect https://github.com/org/repo/blob/\n  main/packages/core/src/deeply/nested/\n  module.ts?foo=bar&baz=qux please";
    expect(matchesPastedText(wrappedUrl, urlMsg)).toBe(true);

    const pathMsg =
      "/home/meng/data/projects/tunn-sh-chat.worktrees/T-653/src/chat-service.ts";
    const wrappedPath =
      "/home/meng/data/projects/tunn-sh-chat.\n  worktrees/T-653/src/chat-service.ts";
    expect(matchesPastedText(wrappedPath, pathMsg)).toBe(true);

    const multilineEng = "First paragraph line\nSecond line with https://example.com/abcdef123456\nThird line";
    const wrappedEng =
      "First paragraph\n  line\n  Second line with https://example.com/\n  abcdef123456\n  Third line";
    expect(matchesPastedText(wrappedEng, multilineEng)).toBe(true);
  });

  it("matches scrolled-down suffix tails of tall CJK and English pastes", () => {
    const expectedCjk =
      "请帮我检查一下为什么每次在手机端发送较长的中文消息时文字已经进了终端输入框但是没有按回车并且界面报错";
    const scrolledCjkTail = "文字已经进了终端输入框但\n  是没有按回车并且界面报错";
    expect(matchesPastedText(scrolledCjkTail, expectedCjk)).toBe(true);

    const expectedEng =
      "Line one details\nLine two details\nLine three very long continuation token_alpha_beta_gamma\nLine four finale";
    const scrolledEngTail = "continuation token_alpha_\n  beta_gamma\n  Line four finale";
    expect(matchesPastedText(scrolledEngTail, expectedEng)).toBe(true);
  });

  it("matches inline [Pasted text #N +M lines] badges when expected is multi-line or >= 40 chars", () => {
    const longSingleLine = "x".repeat(45);
    const multiline = "line 1\nline 2\nline 3";

    expect(matchesPastedText("[Pasted text #1 +5 lines]", multiline)).toBe(true);
    expect(matchesPastedText("check this [Pasted text #1 +5 lines]", multiline)).toBe(true);
    expect(matchesPastedText("prefix [Pasted text #2 +3 lines]", longSingleLine)).toBe(true);
    expect(matchesPastedText("note [paste #1 +4 lines]", longSingleLine)).toBe(true);
    // Reject badge false positive on short single-line expected text
    expect(matchesPastedText("[Pasted text #1 +5 lines]", "short msg")).toBe(false);
  });

  it("rejects genuinely unrelated or mismatched prompt draft text", () => {
    const expected =
      "请帮我检查一下为什么每次在手机端发送较长的中文消息时文字已经进了终端输入框但是没有按回车并且界面报错";
    expect(matchesPastedText("other draft in terminal", expected)).toBe(false);
    expect(
      matchesPastedText("请帮我检查一下为什么每次\n  完全不同的内容", expected),
    ).toBe(false);
    // Intra-line space mismatch must NOT match
    expect(matchesPastedText("请帮我检查 输入框", "请帮我检查输入框")).toBe(false);
    // Too-short prefix (< 16 chars) of a long message must NOT prematurely verify
    expect(matchesPastedText("请帮我检查", expected)).toBe(false);
    expect(matchesPastedText("completely different", "hello world")).toBe(false);
  });
});

describe("T-653 Defect 1: dynamic paste settle wait, streaming growth, and pane-filling pasted() === undefined", () => {
  it("scales computePasteSettleMaxMs with preparedText length within [600, 3500]", () => {
    expect(computePasteSettleMaxMs(0)).toBe(600);
    expect(computePasteSettleMaxMs(50)).toBe(600);
    expect(computePasteSettleMaxMs(150)).toBe(800);
    expect(computePasteSettleMaxMs(400)).toBe(1_550);
    expect(computePasteSettleMaxMs(1_000)).toBe(3_350);
    expect(computePasteSettleMaxMs(2_000)).toBe(3_500);
  });

  it("sends Enter for real agy wrapped CJK message without withholding", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-cjk-wrap");
    const cjkMessage =
      "请帮我检查一下为什么每次在手机端发送较长的中文消息时文字已经进了终端输入框但是没有按回车并且界面报错";

    let currentScreen = makeAgyScreen([">"]);
    const inputs: MuxerInputRequest[] = [];

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req) {
        inputs.push(req);
        if (req.text === cjkMessage) {
          currentScreen = makeAgyScreen([
            "> 请帮我检查一下为什么每次在手机端发送较长的中文消息时文字已经进了终端输入框但",
            "  是没有按回车并且界面报错",
          ]);
        }
        if (req.keys?.includes("Enter")) {
          currentScreen = makeAgyScreen([">"]);
        }
        return { ok: true };
      },
    };

    const service = new ChatService(muxer, {
      postSubmitSettleMaxMs: 0,
      sleep: async () => {},
      resolveAgent: () => ({
        info: { id: "agy", name: "Antigravity" },
        agent: { ...realAgy, records: undefined },
      }),
    });

    const res = await service.sendMessage("p-cjk-wrap", cjkMessage);
    expect(res).toEqual({ ok: true });
    expect(inputs).toEqual([{ text: cjkMessage }, { keys: ["Enter"] }]);
  });

  it("waits beyond 350ms while a longer paste streams to completion and does not send Enter mid-stream", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-stream-long");
    const longText = Array.from(
      { length: 12 },
      (_, i) => `chunk${String(i + 1).padStart(2, "0")}_streaming_payload_without_breaks`,
    ).join("_");
    expect(longText.length).toBeGreaterThan(400);

    let currentScreen = makeAgyScreen([">"]);
    let pasted = false;
    let entered = false;
    let pollsAfterPaste = 0;
    const sleeps: number[] = [];
    const inputs: MuxerInputRequest[] = [];

    // Simulate rex streaming ~40 chars every 50ms -> finishes around poll 12 (~600ms > 350ms)
    const totalStreamPolls = 12;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        if (pasted && !entered) {
          pollsAfterPaste++;
          const fraction = Math.min(1, pollsAfterPaste / totalStreamPolls);
          const upto = Math.max(24, Math.floor(longText.length * fraction));
          const slice = longText.slice(0, upto);
          const wrapped: string[] = [];
          for (let i = 0; i < slice.length; i += 50) {
            wrapped.push((i === 0 ? "> " : "  ") + slice.slice(i, i + 50));
          }
          currentScreen = makeAgyScreen(wrapped);
        }
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req) {
        inputs.push(req);
        if (req.text === longText) {
          pasted = true;
        }
        if (req.keys?.includes("Enter")) {
          entered = true;
          currentScreen = makeAgyScreen([">"]);
        }
        return { ok: true };
      },
    };

    const service = new ChatService(muxer, {
      postSubmitSettleMaxMs: 0,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      resolveAgent: () => ({
        info: { id: "agy", name: "Antigravity" },
        agent: { ...realAgy, records: undefined },
      }),
    });

    const res = await service.sendMessage("p-stream-long", longText);
    expect(res).toEqual({ ok: true });
    // Must have waited until all 12 streaming polls completed (~550ms of 50ms sleeps, > 350ms)
    expect(pollsAfterPaste).toBe(totalStreamPolls);
    const totalPollWaitMs = sleeps.filter((ms) => ms === 50).length * 50;
    expect(totalPollWaitMs).toBeGreaterThan(350);
    expect(inputs).toEqual([{ text: longText }, { keys: ["Enter"] }]);
  });

  it("does NOT withhold Enter on pane-filling pastes when agy.typed is null and agy.pasted returns undefined", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-pane-fill");
    const tallPaste = Array.from(
      { length: 40 },
      (_, i) => `Row ${String(i + 1).padStart(2, "0")}: filling the terminal pane completely`,
    ).join("\n");

    const beforeScreen = makeAgyScreen([">"]);
    // Case A: top rule pushed off-screen, only bottom rule visible with continuation rows above
    const bottomRuleOnlyScreen = [
      ...Array.from({ length: 20 }, (_, i) => `  Row ${i + 21}: filling the terminal pane completely`),
      RULE,
      FOOTER_IDLE,
    ].join("\n");
    // Case B: both rules pushed off-screen completely
    const noRuleScreen = Array.from(
      { length: 24 },
      (_, i) => `  Row ${i + 17}: filling the terminal pane completely`,
    ).join("\n");

    expect(realAgy.typed!(bottomRuleOnlyScreen)).toBeNull();
    expect(realAgy.pasted!(beforeScreen, bottomRuleOnlyScreen, tallPaste)).toBeUndefined();
    expect(realAgy.typed!(noRuleScreen)).toBeNull();
    expect(realAgy.pasted!(beforeScreen, noRuleScreen, tallPaste)).toBeUndefined();

    for (const filledScreen of [bottomRuleOnlyScreen, noRuleScreen]) {
      let currentScreen = beforeScreen;
      const inputs: MuxerInputRequest[] = [];
      const sleeps: number[] = [];

      const muxer: MuxerClientLike = {
        sockPath: "/tmp/test.sock",
        async listTabs() {
          return { muxer: "rex", tabs: [tab] };
        },
        async getScreen() {
          return { id: tab.id, ansi: true, screen: currentScreen };
        },
        async sendInput(_tabId, req) {
          inputs.push(req);
          if (req.text === tallPaste) {
            currentScreen = filledScreen;
          }
          if (req.keys?.includes("Enter")) {
            currentScreen = beforeScreen;
          }
          return { ok: true };
        },
      };

      const service = new ChatService(muxer, {
        postSubmitSettleMaxMs: 0,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        resolveAgent: () => ({
          info: { id: "agy", name: "Antigravity" },
          agent: { ...realAgy, records: undefined },
        }),
      });

      const res = await service.sendMessage("p-pane-fill", tallPaste);
      expect(res).toEqual({ ok: true });
      expect(inputs).toEqual([{ text: tallPaste }, { keys: ["Enter"] }]);
      // Stabilizes quickly in 1 poll (50ms) rather than burning the full 3500ms timeout
      expect(sleeps.filter((ms) => ms === 50).length).toBe(1);
    }
  });

  it("still withholds Enter when prompt truly disappears for an agent without agent.pasted", async () => {
    const tab = makeTab("p-no-pasted");
    let currentScreen = "EMPTY";
    const inputs: MuxerInputRequest[] = [];

    const agentWithoutPasted: Agent = {
      id: "plain",
      name: "Plain",
      shell: "",
      entersAfter: 50,
      input: (s) => (s === "EMPTY" ? "empty" : null),
      typed: (s) => (s === "EMPTY" ? "" : null),
    };

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req) {
        inputs.push(req);
        if (req.text) {
          currentScreen = "MODAL_POPUP_NO_PROMPT";
        }
        return { ok: true };
      },
    };

    const service = new ChatService(muxer, {
      postSubmitSettleMaxMs: 0,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "plain", name: "Plain" }, agent: agentWithoutPasted }),
    });

    let caught: unknown = null;
    try {
      await service.sendMessage("p-no-pasted", "hello world");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ChatServiceError);
    expect((caught as ChatServiceError).status).toBe(409);
    expect((caught as ChatServiceError).noEnter).toBe(true);
    expect((caught as ChatServiceError).message).toContain("Terminal prompt disappeared");
    expect(inputs).toEqual([{ text: "hello world" }]);
  });
});

describe("T-653 Defect 2: consecutive 409 draft sends & single-row .msg-pending-actions", () => {
  it("sequential 409 draft sends replace the superseded bubble with zero orphaned red Retry/Dismiss", () => {
    let pending = [createPendingMessage("pane-1", "First message", [], 1_000, "p-1")];
    let conflicts: DraftConflictsByPane = {};

    // 1st send fails with 409 draft
    conflicts = setPaneDraftConflict(conflicts, "pane-1", {
      pendingId: "p-1",
      text: "First message",
      terminalDraft: "unsent tui text",
    });
    pending = markPendingDraftConflict(
      pending,
      "pane-1",
      "p-1",
      "Unsent draft text is already in the terminal prompt.",
    );

    expect(pending).toHaveLength(1);
    expect(pending[0]?.errorCode).toBe("draft");

    // User sends 2nd message on same pane while 1st draft conflict is active
    const prevConflictId = getPaneDraftConflict(conflicts, "pane-1")?.pendingId ?? null;
    conflicts = setPaneDraftConflict(conflicts, "pane-1", null);
    const p2 = createPendingMessage("pane-1", "Second message", [], 2_000, "p-2");
    pending = [...dismissPaneDraftConflictPending(pending, "pane-1", prevConflictId), p2];

    // While 2nd send is in-flight, p-1 is cleanly gone (not orphaned into red Retry/Dismiss)
    expect(pending.map((m) => m.id)).toEqual(["p-2"]);

    // 2nd send also fails with 409 draft
    conflicts = setPaneDraftConflict(conflicts, "pane-1", {
      pendingId: "p-2",
      text: "Second message",
      terminalDraft: "unsent tui text",
    });
    pending = markPendingDraftConflict(
      pending,
      "pane-1",
      "p-2",
      "Unsent draft text is already in the terminal prompt.",
    );

    expect(pending.map((m) => m.id)).toEqual(["p-2"]);
    expect(pending[0]?.errorCode).toBe("draft");

    // Render TimelineList: only p-2 with "Waiting for terminal draft", zero red Retry/Dismiss
    const html = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries: [],
        status: "idle",
        paneId: "pane-1",
        pendingMessages: getPendingForPane(pending, "pane-1"),
        draftConflictPendingId: getPaneDraftConflict(conflicts, "pane-1")?.pendingId ?? null,
        onRetryPending: () => {},
        onDismissPending: () => {},
      }),
    );

    expect(html).toContain("Second message");
    expect(html).toContain("Waiting for terminal draft");
    expect(html).not.toContain("First message");
    expect(html).not.toContain("Unsent draft text is already in the terminal prompt.");
    expect(html).not.toContain("msg-pending-actions");
    expect(html).not.toContain(">Retry<");
    expect(html).not.toContain(">Dismiss<");
  });

  it("concurrent in-flight 409 draft failures remove prior draft-conflict bubble while preserving non-draft errors and other panes", () => {
    let pending = [
      createPendingMessage("pane-A", "Pane A conflict", [], 1_000, "p-A-1"),
      createPendingMessage("pane-1", "Network failure", [], 1_100, "p-err"),
      createPendingMessage("pane-1", "Concurrent 1", [], 1_200, "p-1"),
      createPendingMessage("pane-1", "Concurrent 2", [], 1_300, "p-2"),
    ];

    pending = markPendingDraftConflict(pending, "pane-A", "p-A-1", "Draft exists");
    pending = markPendingFailed(pending, "p-err", "Request timed out", "timeout");

    // Concurrent 1 fails with 409 draft
    pending = markPendingDraftConflict(
      pending,
      "pane-1",
      "p-1",
      "Unsent draft text is already in the terminal prompt.",
    );
    expect(pending.map((m) => m.id)).toEqual(["p-A-1", "p-err", "p-1", "p-2"]);

    // Concurrent 2 also fails with 409 draft -> supersedes p-1, preserves p-A-1 and p-err
    pending = markPendingDraftConflict(
      pending,
      "pane-1",
      "p-2",
      "Unsent draft text is already in the terminal prompt.",
    );
    expect(pending.map((m) => m.id)).toEqual(["p-A-1", "p-err", "p-2"]);
    expect(pending.find((m) => m.id === "p-2")?.errorCode).toBe("draft");
    expect(pending.find((m) => m.id === "p-err")?.errorCode).toBe("timeout");
    expect(pending.find((m) => m.id === "p-A-1")?.errorCode).toBe("draft");

    // Retrying clears errorCode
    const retried = markPendingRetrying(pending, "p-2", []);
    expect(retried.find((m) => m.id === "p-2")?.errorCode).toBeUndefined();
  });

  it("wraps Retry and Dismiss in .msg-pending-actions with non-wrapping CSS rules", () => {
    const failed = markPendingFailed(
      [createPendingMessage("pane-1", "Will fail", [], 1_000, "p-fail")],
      "p-fail",
      "Terminal prompt text did not match the pasted message; Enter was withheld.",
      "unclear",
    );

    const html = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries: [],
        status: "idle",
        paneId: "pane-1",
        pendingMessages: failed,
        draftConflictPendingId: null,
        onRetryPending: () => {},
        onDismissPending: () => {},
      }),
    );

    expect(html).toContain('class="msg-pending-actions"');
    expect(html).toContain(">Retry<");
    expect(html).toContain(">Dismiss<");

    const css = readFileSync(join(import.meta.dir, "../web/src/styles.css"), "utf8");
    const actionsRule = /\.msg-pending-actions\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(actionsRule).toContain("display: inline-flex");
    expect(actionsRule).toContain("flex-wrap: nowrap");
    expect(actionsRule).toContain("flex-shrink: 0");
    expect(actionsRule).toContain("white-space: nowrap");
  });
});
