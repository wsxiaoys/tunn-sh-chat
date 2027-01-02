import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatService, ChatServiceError, deriveStatus } from "../src/chat-service.ts";
import type {
  MuxerClientLike,
  MuxerInputRequest,
  MuxerTab,
} from "../src/muxer-client.ts";
import type { Agent, Records } from "../vendor/ovis/packages/agents/agent.ts";
import type { Work } from "../vendor/ovis/packages/agents/work.ts";
import { QuestionBar } from "../web/src/QuestionBar.tsx";

const RULE = "─".repeat(80);

function makeTab(id: string, overrides: Partial<MuxerTab> = {}): MuxerTab {
  return {
    id,
    title: "codex",
    app: "codex",
    workspace: "ws-1",
    workspace_label: "dev",
    cwd: `/tmp/${id}`,
    cwd_label: id,
    active: true,
    status: { state: "working" },
    foreground: { pid: 7001, name: "codex", argv: ["codex"], cwd: `/tmp/${id}` },
    ...overrides,
  };
}

function makeWorkResult(
  activity: Work["activity"],
  tasks: Array<{ id: string; title: string; state: "runs" | "done" | "failed" | "unknown"; began: number | null; ended: number | null }> = [],
) {
  return {
    goesOn: () => false as never,
    tasks: () => tasks,
    plan: [],
    made: new Set<string>(),
    titles: new Map<string, string>(),
    calls: new Map<string, string>(),
    queue: () => [],
    rings: () => [] as never,
    goal: undefined,
    worked: 0,
    whole: true,
    activity,
  } as unknown as ReturnType<NonNullable<Records["work"]>>;
}

describe("T-667 Fix 1: recordInTurn in changeModel(), sendMessage(), and screen+recordInTurn in getHelperChat()", () => {
  it("changeModel() succeeds and sendMessage() submits directly when tab=working, workActivity=undefined, and records.inTurn()=false", async () => {
    let inTurnResult = false;
    let inTurnCalls = 0;
    const sentInputs: MuxerInputRequest[] = [];
    let currentScreen = "Codex ready\n> ";

    const records: Records = {
      of: async () => ["/tmp/codex-session.jsonl"],
      own: async () => "/tmp/codex-session.jsonl",
      read: async () => ({
        entries: [{ type: "text", id: "a1", at: 1_000, text: "Done with foreground turn." }],
        shown: ["Done with foreground turn."],
        before: null,
        after: "100",
        runs: { model: { id: "gpt-5.3-codex", name: "GPT-5.3 Codex" }, effort: "medium" },
      }),
      work: async () => makeWorkResult(undefined),
      inTurn: async () => {
        inTurnCalls += 1;
        return inTurnResult;
      },
      detail: async () => null,
      mark: async () => "m1",
      about: async () => null,
    };

    const codexLikeAgent: Agent = {
      id: "codex-like",
      name: "CodexLike",
      records,
      queueKey: "tab",
      models: {
        list: async () => [
          { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", efforts: ["low", "medium", "high"], usual: "medium" },
          { id: "gpt-5.4", name: "GPT-5.4", efforts: ["low", "medium", "high"], usual: "medium" },
        ],
        change: (req) => ({
          words: `/model ${"model" in req ? req.model : req.effort}`,
          done: /Model changed/,
        }),
      },
    };

    const tab = makeTab("p-codex", { status: { state: "working" } });
    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "tmux", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req) {
        sentInputs.push(req);
        if (req.text?.startsWith("/model ")) {
          currentScreen = "Model changed to gpt-5.4\n> ";
        }
        return { ok: true };
      },
    };

    let nowMs = 10_000;
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "codex-like", name: "CodexLike" }, agent: codexLikeAgent }),
      modelPollMs: 1,
      modelPollMax: 2,
      now: () => new Date(nowMs),
      sleep: async () => {},
    });

    // 1. Cold sendMessage() before getPaneChat() should NOT falsely route through queueKey
    const coldSend = await service.sendMessage("p-codex", "Direct cold prompt");
    expect(coldSend).toEqual({ ok: true });
    expect(sentInputs).toEqual([{ text: "Direct cold prompt", submit: true }]);
    expect(inTurnCalls).toBe(1);

    // Advance past FRESH_SUBMIT_GRACE_MS so sentAt does not keep pane working
    nowMs += 5_000;
    sentInputs.length = 0;

    // 2. Warm cache via getPaneChat() confirms status is "done"
    const chat = await service.getPaneChat("p-codex");
    expect(chat.pane.status).toBe("done");

    // 3. changeModel() must NOT throw 409 when records.inTurn() === false
    const switched = await service.changeModel("p-codex", { model: "gpt-5.4" });
    expect(switched.ok).toBe(true);
    expect(switched.confirmed).toBe(true);
    expect(sentInputs).toEqual([{ text: "/model gpt-5.4", submit: true }]);

    // 4. Warm sendMessage() submits directly (no queued: true, no Tab queueKey)
    sentInputs.length = 0;
    const warmSend = await service.sendMessage("p-codex", "Direct warm prompt");
    expect(warmSend).toEqual({ ok: true });
    expect(sentInputs).toEqual([{ text: "Direct warm prompt", submit: true }]);

    // 5. Contrast: when records.inTurn() === true, changeModel() rejects with 409 and sendMessage() queues via queueKey
    nowMs += 5_000;
    inTurnResult = true;
    sentInputs.length = 0;
    let modelErr: unknown = null;
    try {
      await service.changeModel("p-codex", { model: "gpt-5.3-codex" });
    } catch (e) {
      modelErr = e;
    }
    expect(modelErr).toBeInstanceOf(ChatServiceError);
    expect((modelErr as ChatServiceError).status).toBe(409);

    const queuedSend = await service.sendMessage("p-codex", "Queued while genuinely in turn");
    expect(queuedSend).toEqual({ ok: true, queued: true });
    expect(sentInputs).toEqual([
      { text: "Queued while genuinely in turn" },
      { keys: ["Tab"] },
    ]);
  });

  it("getHelperChat() derives pane.status using both screen and recordInTurn", async () => {
    let inTurnResult = false;
    let screenText = "idle screen";
    let screenActivityResult: { working: boolean } | null = null;

    const records: Records = {
      of: async () => ["/tmp/parent.jsonl"],
      own: async () => "/tmp/parent.jsonl",
      helper: async (_parentPath, id) => (id === "sub-1" ? "/tmp/helper-sub-1.jsonl" : null),
      read: async (path) => ({
        entries: [{ type: "text", id: `${path}:1`, at: 2_000, text: "Helper output" }],
        shown: ["Helper output"],
        before: null,
        after: "10",
      }),
      work: async () =>
        makeWorkResult(undefined, [
          { id: "sub-1", title: "Subagent audit", state: "done", began: 1_000, ended: 2_000 },
        ]),
      inTurn: async () => inTurnResult,
      detail: async () => null,
      mark: async () => "m1",
      about: async () => null,
    };

    const customAgent: Agent = {
      id: "codex-like",
      name: "CodexLike",
      records,
      activity: (scr) => (scr === "active-screen" ? { working: true } : screenActivityResult),
    };

    const tab = makeTab("p-helper", { status: { state: "working" } });
    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "tmux", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: screenText };
      },
      async sendInput() {
        return { ok: true };
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "codex-like", name: "CodexLike" }, agent: customAgent }),
    });

    // recordInTurn === false with tab.status.state === "working" -> pane.status is "idle" (restStatus, NOT "working")
    const helperIdle = await service.getHelperChat("p-helper", "sub-1");
    expect(helperIdle.pane.status).toBe("idle");

    // screen reports working === true via agent.activity(screen) -> pane.status is "working"
    screenText = "active-screen";
    const helperScreenWorking = await service.getHelperChat("p-helper", "sub-1");
    expect(helperScreenWorking.pane.status).toBe("working");

    // screen reports working === false via agent.activity(screen) -> overrides tab.status.state === "working" even if inTurn=true
    screenText = "quiet-screen";
    inTurnResult = true;
    screenActivityResult = { working: false };
    const helperScreenIdle = await service.getHelperChat("p-helper", "sub-1");
    expect(helperScreenIdle.pane.status).toBe("idle");
  });
});

describe("T-667 Fix 2: #pruneCache() does not delete live in-flight #tabInputLocks", () => {
  it("preserves mutual exclusion when #pruneCache temporarily omits tabId mid-flight and cleans up once settled", async () => {
    const tab = makeTab("p-lock", { status: { state: "idle" } });
    let tabsVisible = true;
    const events: string[] = [];
    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    let firstSendEntered!: () => void;
    const firstSendStarted = new Promise<void>((resolve) => {
      firstSendEntered = resolve;
    });
    let sendCount = 0;

    const plainAgent: Agent = {
      id: "plain-agent",
      name: "PlainAgent",
    };

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "tmux", tabs: tabsVisible ? [tab] : [] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: "> " };
      },
      async sendInput(_tabId, req) {
        sendCount += 1;
        const label = req.text ?? "keys";
        events.push(`start:${label}`);
        if (sendCount === 1) {
          firstSendEntered();
          await firstSendGate;
        }
        events.push(`end:${label}`);
        return { ok: true };
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "plain-agent", name: "PlainAgent" }, agent: plainAgent }),
    });

    // 1. Start op1; wait until it is inside sendInput (holding #tabInputLocks["p-lock"])
    const op1 = service.sendMessage("p-lock", "first");
    await firstSendStarted;
    expect(events).toEqual(["start:first"]);

    // 2. Tab transiently vanishes and listPanes() triggers #pruneCache([])
    tabsVisible = false;
    const emptyList = await service.listPanes();
    expect(emptyList.panes).toHaveLength(0);

    // 3. Tab reappears while op1 is still in-flight; launch op2 on the same tabId
    tabsVisible = true;
    const op2 = service.sendMessage("p-lock", "second");
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 15));

    // op2 MUST still be waiting behind op1 (no interleaving!)
    expect(events).toEqual(["start:first"]);

    // 4. Release op1; op2 now runs strictly after op1 finishes
    releaseFirstSend();
    await Promise.all([op1, op2]);
    expect(events).toEqual(["start:first", "end:first", "start:second", "end:second"]);

    // 5. After settling, a subsequent op3 executes immediately with no stuck lock
    await service.sendMessage("p-lock", "third");
    expect(events).toEqual([
      "start:first",
      "end:first",
      "start:second",
      "end:second",
      "start:third",
      "end:third",
    ]);

    // Source contract: #pruneCache no longer deletes #tabInputLocks entries
    const serviceSrc = readFileSync(join(import.meta.dir, "../src/chat-service.ts"), "utf8");
    const pruneMatch = serviceSrc.match(/#pruneCache\(tabs: readonly MuxerTab\[\]\): Set<string> \{[\s\S]*?\n  \}/);
    expect(pruneMatch).toBeTruthy();
    expect(pruneMatch![0]).not.toContain("#tabInputLocks");
  });
});

describe("T-667 Fix 3: normalizeScreenForAgent applied consistently across remaining agy screen parser sites", () => {
  const rawAgyModeScreen = [
    "✦ Working…",
    "  ↑/↓ navigate · enter select · esc skip",
    RULE,
    "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
    RULE,
    "? for shortcuts                                         Gemini Carbon · medium",
  ].join("\n");

  const assertNormalizedAgy = (scr: string) => {
    expect(scr).not.toContain("Auto mode: edits & safe commands auto-approved");
    expect(scr).toContain(`\n${RULE}\n>\n${RULE}\n`);
  };

  it("normalizes agy screens for readTurnSeconds, changeModel typed.press, sendMessage (replyTo/picks/takes), readNow (readsNow/waiting), #extractScreenMeta, #interruptTab (turn/stop), and #answerOption (asksMore)", async () => {
    const seenScreens: Record<string, string[]> = {
      turn: [],
      modelPress: [],
      replyTo: [],
      picks: [],
      takes: [],
      readsNow: [],
      waiting: [],
      stop: [],
      asksMore: [],
    };

    const currentScreen = rawAgyModeScreen;
    let modelPollCount = 0;

    const agySpyAgent: Agent = {
      id: "agy",
      name: "Antigravity",
      turn: (scr) => {
        seenScreens.turn!.push(scr);
        return { seconds: null, open: true, stops: 0 };
      },
      stop: (scr) => {
        seenScreens.stop!.push(scr);
        return "esc";
      },
      replyTo: (scr) => {
        seenScreens.replyTo!.push(scr);
        return null;
      },
      picks: (scr) => {
        seenScreens.picks!.push(scr);
        return "taken";
      },
      takes: (scr) => {
        seenScreens.takes!.push(scr);
        return null;
      },
      readsNow: (scr) => {
        seenScreens.readsNow!.push(scr);
        return null;
      },
      waiting: (scr) => {
        seenScreens.waiting!.push(scr);
        return [];
      },
      question: () => ({
        text: "Approve action?",
        about: null,
        many: false,
        write: false,
        options: [{ id: "deny", label: "Reject", detail: null }],
      }),
      press: () => ({ at: "0", key: "enter", last: true }),
      asksMore: (scr) => {
        seenScreens.asksMore!.push(scr);
        return "enter";
      },
      models: {
        list: async () => [
          { id: "gemini-neon", name: "Gemini Neon", efforts: ["high"], usual: "high" },
        ],
        change: () => ({
          words: "/model gemini-neon",
          done: /Switched to Gemini Neon/,
          press: (scr) => {
            seenScreens.modelPress!.push(scr);
            return { at: "0", key: "enter" };
          },
        }),
      },
    };

    // 1. readTurnSeconds via deriveStatus
    const tab = makeTab("p-agy", {
      app: "agy",
      title: "agy",
      status: { state: "idle" },
      foreground: { pid: 8001, name: "agy", argv: ["agy"], cwd: "/tmp/p-agy" },
    });
    deriveStatus(tab, agySpyAgent, { screen: rawAgyModeScreen });
    expect(seenScreens.turn!.length).toBeGreaterThanOrEqual(1);
    assertNormalizedAgy(seenScreens.turn![0]!);

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "tmux", tabs: [tab] };
      },
      async getScreen() {
        if (modelPollCount > 0) {
          modelPollCount += 1;
          if (modelPollCount >= 4) {
            return { id: tab.id, ansi: true, screen: "Switched to Gemini Neon" };
          }
        }
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput() {
        return { ok: true };
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: agySpyAgent }),
      modelPollMs: 1,
      modelPollMax: 4,
      sleep: async () => {},
    });

    // 2. #extractScreenMeta via getPaneChat
    await service.getPaneChat("p-agy");
    expect(seenScreens.waiting!.length).toBeGreaterThanOrEqual(1);
    expect(seenScreens.readsNow!.length).toBeGreaterThanOrEqual(1);
    expect(seenScreens.replyTo!.length).toBeGreaterThanOrEqual(1);

    // 3. sendMessage: replyTo, picks (@skill), and takes (/cmd)
    await service.sendMessage("p-agy", "/review @audit");
    expect(seenScreens.picks!.length).toBeGreaterThanOrEqual(1);
    expect(seenScreens.takes!.length).toBeGreaterThanOrEqual(1);

    // 4. readNow: readsNow + waiting
    await service.readNow("p-agy");
    expect(seenScreens.readsNow!.length).toBeGreaterThanOrEqual(2);
    expect(seenScreens.waiting!.length).toBeGreaterThanOrEqual(2);

    // 5. #interruptTab: turn + stop
    await service.sendAction("p-agy", { interrupt: true });
    expect(seenScreens.stop!.length).toBeGreaterThanOrEqual(1);

    // 6. #answerOption: asksMore
    await service.sendAction("p-agy", { option_id: "deny" });
    expect(seenScreens.asksMore!.length).toBeGreaterThanOrEqual(1);

    // 7. changeModel: typed.press
    agySpyAgent.question = undefined;
    modelPollCount = 1;
    await service.changeModel("p-agy", { model: "gemini-neon" });
    expect(seenScreens.modelPress!.length).toBeGreaterThanOrEqual(1);

    for (const [site, screens] of Object.entries(seenScreens)) {
      expect(screens.length, `${site} should have been called`).toBeGreaterThan(0);
      for (const scr of screens) {
        assertNormalizedAgy(scr);
      }
    }
  });
});

describe("T-667 Fix 4: QuestionBar conversation key & synchronous initial given state", () => {
  it("initializes multi-select selectedIds and customText synchronously on initial SSR render from question.given", () => {
    const html = renderToStaticMarkup(
      React.createElement(QuestionBar, {
        question: {
          text: "Choose targets",
          about: null,
          many: true,
          write: true,
          given: {
            options: ["opt-b"],
            text: "preserve my note",
          },
          options: [
            { id: "opt-a", label: "Alpha", detail: null },
            { id: "opt-b", label: "Beta", detail: "Preselected option" },
          ],
        },
        busy: false,
        onSelect: () => {},
        onSubmitMulti: () => {},
      }),
    );

    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("opt-choice selected");
    expect(html).toContain("Submit (1)");
    expect(html).toContain('value="preserve my note"');
    expect(html).not.toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });

  it("initializes single-select customText synchronously on initial SSR render from question.given", () => {
    const html = renderToStaticMarkup(
      React.createElement(QuestionBar, {
        question: {
          text: "Provide a reason",
          about: null,
          many: false,
          write: true,
          given: {
            options: [],
            text: "already drafted",
          },
          options: [{ id: "yes", label: "Yes", detail: null }],
        },
        busy: false,
        onSelect: () => {},
        onSubmitText: () => {},
      }),
    );

    expect(html).toContain('value="already drafted"');
    expect(html).not.toMatch(/<button[^>]*class="question-write-send"[^>]*disabled/);
  });

  it("App.tsx keys QuestionBar by both paneId and conversation", () => {
    const appSrc = readFileSync(join(import.meta.dir, "../web/src/App.tsx"), "utf8");
    expect(appSrc).toContain('key={`question:${route.paneId ?? "none"}:${chat?.conversation ?? ""}`}');
  });
});

describe("T-667 Fix 5: SubagentView Escape layering & onInspectHelper cleanup", () => {
  it("App.tsx clears confirmClosePaneId and drawerOpen in onInspectHelper and delegates modal Escape to Base UI Dialog", () => {
    const appSrc = readFileSync(join(import.meta.dir, "../web/src/App.tsx"), "utf8");

    const inspectMatch = appSrc.match(/onInspectHelper=\{\(task\) => \{[\s\S]*?\}\}/);
    expect(inspectMatch).toBeTruthy();
    expect(inspectMatch![0]).toContain("setConfirmClosePaneId(null);");
    expect(inspectMatch![0]).toContain("setDrawerOpen(false);");
    expect(inspectMatch![0]).toContain("setActiveHelper(task);");

    const escapeEffectMatch = appSrc.match(
      /\/\/ Global Escape ergonomics:[\s\S]*?window\.addEventListener\("keydown", onKeyDown\);/,
    );
    expect(escapeEffectMatch).toBeTruthy();
    expect(escapeEffectMatch![0]).not.toContain("setActiveHelper(null)");
    expect(escapeEffectMatch![0]).not.toContain("newPaneOpen");
    expect(escapeEffectMatch![0]).not.toContain("activeHelper");
  });
});
