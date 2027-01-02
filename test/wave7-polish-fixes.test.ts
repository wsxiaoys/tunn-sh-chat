import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ChatService,
  mergeLiveRuns,
  readAgyNoEffortFooterModel,
} from "../src/chat-service.ts";
import {
  type MuxerClientLike,
  MuxerClientError,
  type MuxerInputRequest,
  type MuxerTab,
} from "../src/muxer-client.ts";
import type { ModelChoiceItem } from "../src/types.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import {
  clearPaneDraftConflictByPendingId,
  type DraftConflictsByPane,
  getPaneDraftConflict,
  setPaneDraftConflict,
} from "../web/src/App.tsx";
import { Composer, type DraftConflictState } from "../web/src/Composer.tsx";
import {
  createPendingMessage,
  getPendingForPane,
  markPendingFailed,
} from "../web/src/pending-messages.ts";
import { TimelineList } from "../web/src/Timeline.tsx";

const RULE = "─".repeat(80);

function makeAgyScreen(promptLine: string, footerLine: string, header = "✦ Ready."): string {
  return [header, RULE, promptLine, RULE, footerLine].join("\n");
}

const AGY_167_MODELS: ModelChoiceItem[] = [
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    efforts: [],
    usual: null,
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    efforts: [],
    usual: null,
  },
  {
    id: "gemini-neon",
    name: "Gemini Neon",
    efforts: ["low", "medium", "high"],
    usual: "high",
  },
  {
    id: "gemini-carbon",
    name: "Gemini Carbon",
    efforts: ["low", "medium", "high"],
    usual: "medium",
  },
];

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
    foreground: { pid: 5000, name: "agy", argv: ["agy"], cwd: `/tmp/${id}` },
    ...overrides,
  };
}

describe("Wave 7 Fix 1: agy 1.6.7 Orchestrator footer readout and fresh #confirmedModelByTab", () => {
  it("parses Orchestrator · Gemini Neon · high and Orchestrator · Gemini Carbon · medium", () => {
    const neonScreen = makeAgyScreen(
      ">",
      "? for shortcuts                                Orchestrator · Gemini Neon · high",
    );
    expect(readAgyNoEffortFooterModel(neonScreen, AGY_167_MODELS)).toEqual({
      model: { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    const carbonScreen = makeAgyScreen(
      ">",
      "? for shortcuts                              Orchestrator · Gemini Carbon · medium",
    );
    expect(readAgyNoEffortFooterModel(carbonScreen, AGY_167_MODELS)).toEqual({
      model: { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      effort: null,
    });

    // Mode prefix before Orchestrator · <sub-model> · <effort>
    const planPrefixed = makeAgyScreen(
      ">",
      "? for shortcuts                         plan · Orchestrator · Gemini Neon · high",
    );
    expect(readAgyNoEffortFooterModel(planPrefixed, AGY_167_MODELS)).toEqual({
      model: { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    // Sub-model without effort or with trailing context percentage
    const noEffortSuffix = makeAgyScreen(
      ">",
      "? for shortcuts                                       Orchestrator · Gemini Neon",
    );
    expect(readAgyNoEffortFooterModel(noEffortSuffix, AGY_167_MODELS)).toEqual({
      model: { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    const withContext = makeAgyScreen(
      ">",
      "? for shortcuts                            Orchestrator · Gemini Neon · high 42%",
    );
    expect(readAgyNoEffortFooterModel(withContext, AGY_167_MODELS)).toEqual({
      model: { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });
  });

  it("keeps bare Orchestrator (Neon) and standard Gemini Neon · high parsing intact without false positives", () => {
    const realAgy = agentOf("agy")!;

    // Bare Orchestrator (Neon) exact match still works
    const bareOrch = makeAgyScreen(
      ">",
      "? for shortcuts                                            Orchestrator (Neon)",
    );
    expect(readAgyNoEffortFooterModel(bareOrch, AGY_167_MODELS)).toEqual({
      model: { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    // Standard model · effort is NOT hijacked by readAgyNoEffortFooterModel
    const standardNeon = makeAgyScreen(
      ">",
      "? for shortcuts                                               Gemini Neon · high",
    );
    expect(readAgyNoEffortFooterModel(standardNeon, AGY_167_MODELS)).toBeNull();
    expect(mergeLiveRuns(realAgy, standardNeon, undefined, AGY_167_MODELS)).toEqual({
      model: { id: "Gemini Neon", name: "Gemini Neon" },
      effort: "high",
    });

    // Unknown sub-model qualifier does not false-match Neon or Carbon
    const unknownSub = makeAgyScreen(
      ">",
      "? for shortcuts                             Orchestrator · Gemini Neonatal · high",
    );
    expect(readAgyNoEffortFooterModel(unknownSub, AGY_167_MODELS)).toBeNull();

    // Ambiguous bare "Orchestrator" with multiple Orchestrator models returns null
    const ambiguousBare = makeAgyScreen(
      ">",
      "? for shortcuts                                                     Orchestrator",
    );
    expect(readAgyNoEffortFooterModel(ambiguousBare, AGY_167_MODELS)).toBeNull();

    // Single Orchestrator model in list with bare "Orchestrator" resolves cleanly
    const singleOrchList: ModelChoiceItem[] = [
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [], usual: null },
      { id: "gemini-neon", name: "Gemini Neon", efforts: ["high"], usual: "high" },
    ];
    expect(readAgyNoEffortFooterModel(ambiguousBare, singleOrchList)).toEqual({
      model: { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });
  });

  it("mergeLiveRuns resolves Orchestrator · Gemini Neon · high and overrides stale recorded runs while keeping context", () => {
    const realAgy = agentOf("agy")!;
    const screen = makeAgyScreen(
      ">",
      "? for shortcuts                                Orchestrator · Gemini Neon · high",
    );
    const staleRecorded = {
      model: { id: "gemini-carbon", name: "Gemini Carbon" },
      effort: "medium",
      context: { used: 18_500, window: 200_000 },
    };

    expect(mergeLiveRuns(realAgy, screen, staleRecorded, AGY_167_MODELS)).toEqual({
      model: { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
      context: { used: 18_500, window: 200_000 },
    });
  });

  it("retains #confirmedModelByTab on a fresh pane across initial conversation creation and invalidates on later switch", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-fresh-orch");
    let screen = makeAgyScreen(
      ">",
      "? for shortcuts                                         Gemini Carbon · medium",
    );
    let ownResult: string | { begun: string } | undefined = undefined;
    let readRuns: { model?: { id: string; name: string }; effort?: string | null } | undefined =
      undefined;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen };
      },
      async sendInput(_tabId, req) {
        if (req.text?.includes("gemini-pro-orchestrator-neon")) {
          // Transiently show confirmation without a readable footer (e.g. narrow pane)
          screen = "⎿ Model set to Orchestrator (Neon)\n";
        }
        return { ok: true };
      },
    };

    const stubAgy: Agent = {
      ...realAgy,
      models: {
        ...realAgy.models!,
        list: async () => AGY_167_MODELS,
      },
      records: {
        of: async () => (typeof ownResult === "string" ? [ownResult] : []),
        own: async () => ownResult,
        read: async () => ({
          entries: [],
          before: null,
          after: "1",
          shown: [],
          runs: readRuns,
        }),
        mark: async () => "m1",
        detail: async () => null,
        about: async () => null,
      },
    };

    const service = new ChatService(muxer, {
      modelPollMs: 1,
      modelPollMax: 2,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    // Switch on fresh pane (conversation === null)
    const changeRes = await service.changeModel("p-fresh-orch", {
      model: "gemini-pro-orchestrator-neon",
    });
    expect(changeRes.confirmed).toBe(true);
    expect(changeRes.runs?.model).toEqual({
      id: "gemini-pro-orchestrator-neon",
      name: "Orchestrator (Neon)",
    });

    // Tick 1: still fresh (conversation === null) -> confirmed model retained
    const freshChat = await service.getPaneChat("p-fresh-orch");
    expect(freshChat.runs?.model).toEqual({
      id: "gemini-pro-orchestrator-neon",
      name: "Orchestrator (Neon)",
    });
    expect(freshChat.runs?.effort).toBeNull();

    // Tick 2: fresh pane acquires initial begun/record conversation with no recorded runs yet -> still retained!
    ownResult = { begun: "/tmp/conv-first.jsonl" };
    const begunChat = await service.getPaneChat("p-fresh-orch");
    expect(begunChat.conversation).toBe("conv-first.jsonl");
    expect(begunChat.runs?.model).toEqual({
      id: "gemini-pro-orchestrator-neon",
      name: "Orchestrator (Neon)",
    });

    // Tick 3: user switches to a completely different conversation -> confirmed cache invalidates
    ownResult = "/tmp/conv-other.jsonl";
    readRuns = { model: { id: "gemini-carbon", name: "Gemini Carbon" }, effort: "medium" };
    const switchedChat = await service.getPaneChat("p-fresh-orch");
    expect(switchedChat.runs?.model).toEqual({ id: "gemini-carbon", name: "Gemini Carbon" });
    expect(switchedChat.runs?.effort).toBe("medium");
  });
});

describe("Wave 7 Fix 2: post-submit prompt-clear settle inside #withTabInputLock", () => {
  it("holds #withTabInputLock until prompt leaves draft after Enter so rapid follow-up succeeds without 409 draft", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-rapid");
    const longMessage = Array.from(
      { length: 18 },
      (_, i) => `Long line ${i + 1}: verifying two-phase paste lock`,
    ).join("\n");
    const followUp = "Immediate follow-up: reply ONLY FOLLOWUP_OK";

    const events: string[] = [];
    let currentScreen = makeAgyScreen(
      ">",
      "? for shortcuts                                         Gemini Carbon · medium",
    );
    let postEnterDraftPollsRemaining = 0;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        if (postEnterDraftPollsRemaining > 0) {
          postEnterDraftPollsRemaining--;
          events.push(`poll:draft-remaining-${postEnterDraftPollsRemaining}`);
          if (postEnterDraftPollsRemaining === 0) {
            const stillDraft = currentScreen;
            currentScreen = makeAgyScreen(
              ">",
              "esc to cancel                                           Gemini Carbon · medium",
            );
            return { id: tab.id, ansi: true, screen: stillDraft };
          }
        }
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req: MuxerInputRequest) {
        if (req.text === longMessage) {
          events.push("send1:paste");
          currentScreen = makeAgyScreen(
            "> Long line 1: verifying two-phase paste lock",
            "                                                        Gemini Carbon · medium",
          );
          return { ok: true };
        }
        if (req.text === followUp) {
          events.push("send2:paste");
          currentScreen = makeAgyScreen(
            `> ${followUp}`,
            "esc to cancel                                           Gemini Carbon · medium",
          );
          return { ok: true };
        }
        if (req.keys?.includes("Enter")) {
          if (events.includes("send2:paste")) {
            events.push("send2:enter");
            currentScreen = makeAgyScreen(
              ">",
              "esc to cancel                                           Gemini Carbon · medium",
            );
          } else {
            events.push("send1:enter");
            postEnterDraftPollsRemaining = 3;
          }
          return { ok: true };
        }
        return { ok: true };
      },
    };

    const stubAgy: Agent = {
      ...realAgy,
      records: undefined,
    };

    const service = new ChatService(muxer, {
      postSubmitSettleStepMs: 1,
      postSubmitSettleMaxMs: 20,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    const [res1, res2] = await Promise.all([
      service.sendMessage("p-rapid", longMessage),
      service.sendMessage("p-rapid", followUp),
    ]);

    expect(res1).toEqual({ ok: true });
    expect(res2).toEqual({ ok: true, queued: true });
    expect(events).toEqual([
      "send1:paste",
      "send1:enter",
      "poll:draft-remaining-2",
      "poll:draft-remaining-1",
      "poll:draft-remaining-0",
      "send2:paste",
      "send2:enter",
    ]);
  });

  it("ignores transient getScreen errors and never fails an already-submitted send when settle cap is reached", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-cap");
    let currentScreen = makeAgyScreen(
      ">",
      "? for shortcuts                                         Gemini Carbon · medium",
    );
    let submitted = false;
    let postSubmitCalls = 0;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        if (submitted) {
          postSubmitCalls++;
          if (postSubmitCalls === 1) {
            throw new MuxerClientError("http_error", "transient timeout", "/tmp/test.sock", 500);
          }
        }
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req: MuxerInputRequest) {
        if (req.text === "stuck prompt message") {
          currentScreen = makeAgyScreen(
            "> stuck prompt message",
            "                                                        Gemini Carbon · medium",
          );
        }
        if (req.keys?.includes("Enter")) {
          submitted = true;
        }
        return { ok: true };
      },
    };

    const stubAgy: Agent = { ...realAgy, records: undefined };
    const service = new ChatService(muxer, {
      postSubmitSettleStepMs: 10,
      postSubmitSettleMaxMs: 30,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    const res = await service.sendMessage("p-cap", "stuck prompt message");
    expect(res).toEqual({ ok: true });
    expect(postSubmitCalls).toBe(4);
  });

  it("stops post-submit settle early when agent.typed changes to different text on typed-only agents without agent.input", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-new-draft");
    let currentScreen = makeAgyScreen(
      ">",
      "? for shortcuts                                         Gemini Carbon · medium",
    );
    let submitted = false;
    let postSubmitCalls = 0;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        if (submitted) {
          postSubmitCalls++;
          if (postSubmitCalls === 2) {
            currentScreen = makeAgyScreen(
              "> user started typing a brand new draft",
              "? for shortcuts                                         Gemini Carbon · medium",
            );
          }
        }
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req: MuxerInputRequest) {
        if (req.text === "original submitted text") {
          currentScreen = makeAgyScreen(
            "> original submitted text",
            "                                                        Gemini Carbon · medium",
          );
        }
        if (req.keys?.includes("Enter")) {
          submitted = true;
        }
        return { ok: true };
      },
    };

    const stubAgy = { ...realAgy, input: undefined, records: undefined } as unknown as Agent;
    const service = new ChatService(muxer, {
      postSubmitSettleStepMs: 10,
      postSubmitSettleMaxMs: 200,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    const res = await service.sendMessage("p-new-draft", "original submitted text");
    expect(res).toEqual({ ok: true });
    expect(postSubmitCalls).toBe(2);
  });

  it("waits for prompt clear after queueKeySpec while working and skips settle poll on hc muxer", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-queue", { status: { state: "working" } });
    let currentScreen = makeAgyScreen(
      ">",
      "esc to cancel                                           Gemini Carbon · medium",
    );
    let queuedPolls = 0;
    let queueKeySent = false;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        if (queueKeySent) {
          queuedPolls++;
          if (queuedPolls >= 2) {
            currentScreen = makeAgyScreen(
              ">",
              "esc to cancel                                           Gemini Carbon · medium",
            );
          }
        }
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req: MuxerInputRequest) {
        if (req.text === "queued follow-up") {
          currentScreen = makeAgyScreen(
            "> queued follow-up",
            "esc to cancel                                           Gemini Carbon · medium",
          );
        }
        if (req.keys?.includes("Tab")) {
          queueKeySent = true;
        }
        return { ok: true };
      },
    };

    const stubAgy: Agent = {
      ...realAgy,
      queueKey: "tab",
      records: undefined,
    };

    const service = new ChatService(muxer, {
      postSubmitSettleStepMs: 5,
      postSubmitSettleMaxMs: 50,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    const res = await service.sendMessage("p-queue", "queued follow-up");
    expect(res).toEqual({ ok: true, queued: true });
    expect(queueKeySent).toBe(true);
    expect(queuedPolls).toBe(2);

    // On hc muxer (muxerAutoSubmitsText=true), post-submit settle poll is skipped
    let hcScreenCalls = 0;
    const hcMuxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "hc", tabs: [makeTab("p-hc")] };
      },
      async getScreen() {
        hcScreenCalls++;
        return {
          id: "p-hc",
          ansi: true,
          screen: makeAgyScreen(
            ">",
            "? for shortcuts                                         Gemini Carbon · medium",
          ),
        };
      },
      async sendInput() {
        return { ok: true };
      },
    };
    const hcService = new ChatService(hcMuxer, {
      postSubmitSettleStepMs: 5,
      postSubmitSettleMaxMs: 50,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });
    const hcRes = await hcService.sendMessage("p-hc", "hc message");
    expect(hcRes).toEqual({ ok: true });
    expect(hcScreenCalls).toBe(1);
  });
});

describe("Wave 7 Fix 3: per-pane draftConflictsByPane isolation and restoration", () => {
  it("keeps Pane B clean when Pane A has a draftConflict and restores Pane A across A -> B -> A switches", () => {
    const conflictA: DraftConflictState = {
      pendingId: "pending-A-1",
      text: "Send this to Pane A",
      terminalDraft: "UNSENT_TERMINAL_DRAFT_A",
    };

    let map: DraftConflictsByPane = {};
    map = setPaneDraftConflict(map, "pane-A", conflictA);

    expect(getPaneDraftConflict(map, "pane-A")).toEqual(conflictA);
    expect(getPaneDraftConflict(map, "pane-B")).toBeNull();
    expect(getPaneDraftConflict(map, "pane-A")).toEqual(conflictA);

    const conflictB: DraftConflictState = {
      pendingId: "pending-B-1",
      text: "Send this to Pane B",
      terminalDraft: "UNSENT_TERMINAL_DRAFT_B",
    };
    map = setPaneDraftConflict(map, "pane-B", conflictB);
    expect(getPaneDraftConflict(map, "pane-A")).toEqual(conflictA);
    expect(getPaneDraftConflict(map, "pane-B")).toEqual(conflictB);

    map = setPaneDraftConflict(map, "pane-A", null);
    expect(getPaneDraftConflict(map, "pane-A")).toBeNull();
    expect("pane-A" in map).toBe(false);
    expect(getPaneDraftConflict(map, "pane-B")).toEqual(conflictB);

    map = clearPaneDraftConflictByPendingId(map, "wrong-pending-id", "pane-B");
    expect(getPaneDraftConflict(map, "pane-B")).toEqual(conflictB);
    map = clearPaneDraftConflictByPendingId(map, "pending-B-1", "pane-B");
    expect(getPaneDraftConflict(map, "pane-B")).toBeNull();
    expect(map).toEqual({});
  });

  it("keeps TimelineList and Composer synchronized across A -> B -> A pane switches", () => {
    const pendingA = markPendingFailed(
      [createPendingMessage("pane-A", "Hello Pane A", [], 1_000, "p-A-1")],
      "p-A-1",
      "Unsent draft text is already in the terminal prompt.",
    );
    const conflicts: DraftConflictsByPane = setPaneDraftConflict({}, "pane-A", {
      pendingId: "p-A-1",
      text: "Hello Pane A",
      terminalDraft: "UNSENT_TUI_DRAFT",
    });

    const activeB = getPaneDraftConflict(conflicts, "pane-B");
    const composerHtmlB = renderToStaticMarkup(
      React.createElement(Composer, {
        paneId: "pane-B",
        draft: "",
        status: "idle",
        sending: false,
        actionBusy: false,
        sendError: null,
        onChangeDraft: () => {},
        onSend: () => {},
        onInterrupt: () => {},
        draftConflict: activeB,
      }),
    );
    expect(composerHtmlB).not.toContain("draft-conflict-bar");
    expect(getPendingForPane(pendingA, "pane-B")).toEqual([]);

    const activeA = getPaneDraftConflict(conflicts, "pane-A");
    const timelineHtmlA = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries: [],
        status: "idle",
        paneId: "pane-A",
        pendingMessages: getPendingForPane(pendingA, "pane-A"),
        draftConflictPendingId: activeA?.pendingId ?? null,
        onRetryPending: () => {},
        onDismissPending: () => {},
      }),
    );
    const composerHtmlA = renderToStaticMarkup(
      React.createElement(Composer, {
        paneId: "pane-A",
        draft: "",
        status: "idle",
        sending: false,
        actionBusy: false,
        sendError: null,
        onChangeDraft: () => {},
        onSend: () => {},
        onInterrupt: () => {},
        draftConflict: activeA,
        onOverrideDraft: () => {},
        onDismissDraftConflict: () => {},
      }),
    );

    expect(timelineHtmlA).toContain("Waiting for terminal draft");
    expect(timelineHtmlA).toContain("state-conflict");
    expect(timelineHtmlA).not.toContain(">Retry<");
    expect(composerHtmlA).toContain("draft-conflict-bar");
    expect(composerHtmlA).toContain("UNSENT_TUI_DRAFT");
  });

  it("App.tsx persists draftConflictsByPane across pane switches and records background 409 drafts per paneId", () => {
    const appSrc = readFileSync(join(import.meta.dir, "../web/src/App.tsx"), "utf8");
    expect(appSrc).toContain(
      "const [draftConflictsByPane, setDraftConflictsByPane] = useState<DraftConflictsByPane>({});",
    );
    expect(appSrc).toContain(
      "const activeDraftConflict = getPaneDraftConflict(draftConflictsByPane, route.paneId);",
    );
    expect(appSrc).not.toContain("setDraftConflict(null)");
    expect(appSrc).toContain('if (err.code === "draft") {\n            setDraftConflictsByPane((prev) =>');
  });
});
