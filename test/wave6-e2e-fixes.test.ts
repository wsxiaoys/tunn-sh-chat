import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ChatService,
  ChatServiceError,
  mergeLiveRuns,
  readAgyNoEffortFooterModel,
} from "../src/chat-service.ts";
import type { MuxerClientLike, MuxerInputRequest, MuxerTab } from "../src/muxer-client.ts";
import type { ModelChoiceItem } from "../src/types.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import { resolveDismissDraftConflict } from "../web/src/App.tsx";
import {
  type ComposerAttachment,
  getPaneAttachments,
  type PaneAttachmentsMap,
  updatePaneAttachmentsMap,
} from "../web/src/Composer.tsx";
import {
  createPendingMessage,
  markPendingFailed,
  type PendingMessage,
} from "../web/src/pending-messages.ts";
import { TimelineList } from "../web/src/Timeline.tsx";

const RULE = "─".repeat(80);

function makeAgyScreen(promptLine: string, footerLine: string, header = "✦ Ready."): string {
  return [
    header,
    RULE,
    promptLine,
    RULE,
    footerLine,
  ].join("\n");
}

const AGY_MODELS: ModelChoiceItem[] = [
  {
    id: "gemini-4-carbon",
    name: "Gemini Carbon",
    efforts: ["low", "medium", "high"],
    usual: "medium",
  },
  {
    id: "orchestrator-neon",
    name: "Orchestrator (Neon)",
    efforts: [],
    usual: null,
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Gemini Neon",
    efforts: ["low", "medium", "high"],
    usual: "high",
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

describe("Defect 1: changeModel guards against unsent TUI draft and non-ready prompt", () => {
  it("refuses with 409 code=draft and sends ZERO muxer input when agy prompt contains unsent draft", async () => {
    const realAgy = agentOf("agy")!;
    const sentInputs: MuxerInputRequest[] = [];
    const tab = makeTab("p-draft");
    const draftScreen = makeAgyScreen(
      "> UNSENT_TUI_DRAFT",
      "? for shortcuts                                         Gemini Carbon · medium",
    );

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: draftScreen };
      },
      async sendInput(_tabId, req) {
        sentInputs.push(req);
        return { ok: true };
      },
    };

    const stubAgy: Agent = {
      ...realAgy,
      models: {
        ...realAgy.models!,
        list: async () => AGY_MODELS,
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    let caught: unknown;
    try {
      await service.changeModel("p-draft", { model: "gemini-4-carbon" });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ChatServiceError);
    const err = caught as ChatServiceError;
    expect(err.status).toBe(409);
    expect(err.code).toBe("draft");
    expect(err.draft).toBe("UNSENT_TUI_DRAFT");
    expect(sentInputs).toHaveLength(0);
  });

  it("refuses with 409 code=no_input and sends ZERO muxer input when prompt is not ready (agent.input === null)", async () => {
    const realAgy = agentOf("agy")!;
    const sentInputs: MuxerInputRequest[] = [];
    const tab = makeTab("p-modal");
    const modalScreen = [
      "Settings Menu",
      "Loading configuration...",
      "Please wait",
    ].join("\n");

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: modalScreen };
      },
      async sendInput(_tabId, req) {
        sentInputs.push(req);
        return { ok: true };
      },
    };

    const stubAgy: Agent = {
      ...realAgy,
      models: {
        ...realAgy.models!,
        list: async () => AGY_MODELS,
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    let caught: unknown;
    try {
      await service.changeModel("p-modal", { model: "orchestrator-neon" });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(ChatServiceError);
    const err = caught as ChatServiceError;
    expect(err.status).toBe(409);
    expect(err.code).toBe("no_input");
    expect(sentInputs).toHaveLength(0);
  });
});

describe("Defect 2: per-tab FIFO input serialization mutex", () => {
  it("serializes concurrent sendMessage and changeModel on the same tabId in FIFO order without interleaving", async () => {
    const tab = makeTab("p-same");
    const events: string[] = [];
    let releaseFirstPaste!: () => void;
    const firstPasteGate = new Promise<void>((resolve) => {
      releaseFirstPaste = resolve;
    });

    let currentScreen = makeAgyScreen(
      ">",
      "? for shortcuts                                         Gemini Carbon · medium",
    );
    let pastedOnce = false;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req) {
        if (req.text === "first long message") {
          events.push("send1:paste:start");
          currentScreen = makeAgyScreen(
            "> first long message",
            "                                                        Gemini Carbon · medium",
          );
          if (!pastedOnce) {
            pastedOnce = true;
            await firstPasteGate;
          }
          events.push("send1:paste:end");
          return { ok: true };
        }
        if (req.keys?.includes("Enter")) {
          events.push("send1:enter");
          currentScreen = makeAgyScreen(
            ">",
            "? for shortcuts                                         Gemini Carbon · medium",
          );
          return { ok: true };
        }
        if (req.text?.startsWith("/model ")) {
          events.push("model:send");
          currentScreen = [
            "⎿ Model set to Orchestrator (Neon)",
            RULE,
            ">",
            RULE,
            "? for shortcuts                                            Orchestrator (Neon)",
          ].join("\n");
          return { ok: true };
        }
        if (req.text === "second message") {
          events.push("send2:paste");
          currentScreen = makeAgyScreen(
            "> second message",
            "                                                           Orchestrator (Neon)",
          );
          return { ok: true };
        }
        return { ok: true };
      },
    };

    const realAgy = agentOf("agy")!;
    const stubAgy: Agent = {
      ...realAgy,
      models: {
        ...realAgy.models!,
        list: async () => AGY_MODELS,
      },
      records: undefined,
    };

    const service = new ChatService(muxer, {
      modelPollMs: 1,
      modelPollMax: 3,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    // Fire 3 overlapping mutations on the SAME tabId
    const p1 = service.sendMessage("p-same", "first long message");
    const p2 = service.changeModel("p-same", { model: "orchestrator-neon" });
    const p3 = service.sendMessage("p-same", "second message");

    // Yield briefly so p1 reaches firstPasteGate while p2 & p3 queue behind it
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toEqual(["send1:paste:start"]);

    releaseFirstPaste();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r2.confirmed).toBe(true);
    expect(r3.ok).toBe(true);

    // Strictly FIFO: send1 finishes Enter before model:send starts, and model finishes before send2 starts
    const enter1Idx = events.indexOf("send1:enter");
    const modelIdx = events.indexOf("model:send");
    const send2Idx = events.indexOf("send2:paste");
    expect(enter1Idx).toBeGreaterThan(0);
    expect(modelIdx).toBeGreaterThan(enter1Idx);
    expect(send2Idx).toBeGreaterThan(modelIdx);
  });

  it("allows concurrent terminal input operations on DIFFERENT tabIds to run in parallel", async () => {
    const tabA = makeTab("p-A");
    const tabB = makeTab("p-B");
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let bCompleted = false;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "hc", tabs: [tabA, tabB] };
      },
      async getScreen(tabId) {
        return {
          id: tabId,
          ansi: true,
          screen: makeAgyScreen(">", "? for shortcuts    Gemini Carbon · medium"),
        };
      },
      async sendInput(tabId) {
        if (tabId === "p-A") {
          await gateA;
        } else if (tabId === "p-B") {
          bCompleted = true;
        }
        return { ok: true };
      },
    };

    const service = new ChatService(muxer, {
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "stub", name: "Stub" }, agent: undefined }),
    });

    const pA = service.sendMessage("p-A", "hello A");
    const pB = service.sendMessage("p-B", "hello B");

    // pB must finish even while pA is still blocked on gateA
    const resB = await pB;
    expect(resB.ok).toBe(true);
    expect(bCompleted).toBe(true);

    releaseA();
    const resA = await pA;
    expect(resA.ok).toBe(true);
  });
});

describe("Defect 3: agy no-effort footer model detection, caching, and confirmed model retention", () => {
  it("readAgyNoEffortFooterModel parses Orchestrator (Neon) across idle, mode-prefixed, typing, working, and dialog footers", () => {
    const idle = makeAgyScreen(
      ">",
      "? for shortcuts                                            Orchestrator (Neon)",
    );
    expect(readAgyNoEffortFooterModel(idle, AGY_MODELS)).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    const withMode = makeAgyScreen(
      ">",
      "? for shortcuts                                     plan · Orchestrator (Neon)",
    );
    expect(readAgyNoEffortFooterModel(withMode, AGY_MODELS)).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    const typing = makeAgyScreen(
      "> draft text",
      "                                                    auto · Orchestrator (Neon)",
    );
    expect(readAgyNoEffortFooterModel(typing, AGY_MODELS)).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    const working = makeAgyScreen(
      ">",
      "esc to cancel                                              Orchestrator (Neon)",
    );
    expect(readAgyNoEffortFooterModel(working, AGY_MODELS)).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    const dialog = [
      "Question",
      RULE,
      "  1. Yes",
      "  2. No",
      "↑/↓ Navigate · enter Select · esc Back",
      "esc to cancel                                              Orchestrator (Neon)",
    ].join("\n");
    expect(readAgyNoEffortFooterModel(dialog, AGY_MODELS)).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    // Does NOT override models that already display `name · level`
    const effortful = makeAgyScreen(
      ">",
      "? for shortcuts                                         Gemini Carbon · medium",
    );
    expect(readAgyNoEffortFooterModel(effortful, AGY_MODELS)).toBeNull();
  });

  it("mergeLiveRuns resolves Orchestrator (Neon) and overrides stale recorded model/effort while preserving context", () => {
    const realAgy = agentOf("agy")!;
    const screen = makeAgyScreen(
      ">",
      "? for shortcuts                                            Orchestrator (Neon)",
    );

    // Fresh session (no recorded runs)
    expect(mergeLiveRuns(realAgy, screen, undefined, AGY_MODELS)).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    // Existing session with stale recorded Gemini Carbon · medium + context
    const staleRecorded = {
      model: { id: "gemini-4-carbon", name: "Gemini Carbon" },
      effort: "medium",
      context: { used: 12_000, window: 200_000 },
    };
    expect(mergeLiveRuns(realAgy, screen, staleRecorded, AGY_MODELS)).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
      context: { used: 12_000, window: 200_000 },
    });
  });

  it("ChatService opportunistically warms agy models cache and retains confirmed changeModel selection until screen/conversation diverges", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-orch");
    let listCalls = 0;
    let screen = makeAgyScreen(
      ">",
      "? for shortcuts                                            Orchestrator (Neon)",
    );

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen };
      },
      async sendInput(_tabId, req) {
        if (req.text?.includes("orchestrator-neon")) {
          // Confirm message without a readable footer (e.g. narrow pane or transient screen)
          screen = "⎿ Model set to Orchestrator (Neon)\n";
        }
        return { ok: true };
      },
    };

    let activeConv: string | null = "conv-1.jsonl";
    const recordedRuns = {
      model: { id: "gemini-4-carbon", name: "Gemini Carbon" },
      effort: "medium",
    };

    const stubAgy: Agent = {
      ...realAgy,
      models: {
        ...realAgy.models!,
        list: async () => {
          listCalls++;
          return AGY_MODELS;
        },
      },
      records: {
        of: async () => (activeConv ? [`/tmp/${activeConv}`] : []),
        own: async () => (activeConv ? `/tmp/${activeConv}` : undefined),
        read: async () => ({
          entries: [],
          before: null,
          after: "1",
          shown: [],
          runs: recordedRuns,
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

    // 1. Cold start getPaneChat opportunistically warms models cache and overrides stale recorded runs
    const chat1 = await service.getPaneChat("p-orch");
    expect(listCalls).toBe(1);
    expect(chat1.runs).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    // 2. Subsequent poll reuses cached models without re-calling agent.models.list()
    const poll1 = await service.pollPaneState("p-orch", {
      recordPath: "/tmp/conv-1.jsonl",
      mark: "m1",
      after: "1",
    });
    expect(listCalls).toBe(1);
    expect(poll1.chat.runs).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    // 3. Confirmed changeModel selection is retained even when screen transiently lacks a footer
    screen = makeAgyScreen(
      ">",
      "? for shortcuts                                         Gemini Carbon · medium",
    );
    const switched = await service.changeModel("p-orch", { model: "orchestrator-neon" });
    expect(switched.confirmed).toBe(true);
    expect(switched.runs).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    // Screen now has no footer readout at all, recordedRuns is still stale Gemini Carbon · medium
    screen = "";
    const chatFallback = await service.getPaneChat("p-orch");
    expect(chatFallback.runs).toEqual({
      model: { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
      effort: null,
    });

    // 4. Once live screen reports a different model (e.g. switched in TUI), confirmed fallback yields
    screen = makeAgyScreen(
      ">",
      "? for shortcuts                                           Gemini Neon · high",
    );
    const chatLiveDiverged = await service.getPaneChat("p-orch");
    expect(chatLiveDiverged.runs).toEqual({
      model: { id: "Gemini Neon", name: "Gemini Neon" },
      effort: "high",
    });

    // 5. Re-confirm, then change conversation -> confirmed selection clears
    screen = makeAgyScreen(
      ">",
      "? for shortcuts                                         Gemini Carbon · medium",
    );
    await service.changeModel("p-orch", { model: "orchestrator-neon" });
    activeConv = "conv-2.jsonl";
    screen = "";
    const chatNewConv = await service.getPaneChat("p-orch");
    expect(chatNewConv.runs).toEqual(recordedRuns);
  });
});

describe("Defect 4: per-pane attachments persistence and pane-scoped UI keys", () => {
  it("persists Pane A attachments across Pane A -> Pane B -> Pane A without leaking onto B, and lands in-flight uploads in Pane A", () => {
    let map: PaneAttachmentsMap = {};
    const attA: ComposerAttachment = {
      id: "att-1",
      name: "a.png",
      status: "uploading",
    };

    // Start upload in Pane A
    map = updatePaneAttachmentsMap(map, "pane-A", (prev) => [...prev, attA]);
    expect(getPaneAttachments(map, "pane-A")).toHaveLength(1);
    expect(getPaneAttachments(map, "pane-B")).toEqual([]);

    // User switches to Pane B while Pane A upload completes in flight -> lands in Pane A's bucket
    map = updatePaneAttachmentsMap(map, "pane-A", (prev) =>
      prev.map((item) =>
        item.id === "att-1"
          ? { ...item, status: "ready", reference: "@/tmp/a.png", size: 128 }
          : item,
      ),
    );
    expect(getPaneAttachments(map, "pane-B")).toEqual([]);
    expect(getPaneAttachments(map, "pane-A")).toEqual([
      { id: "att-1", name: "a.png", status: "ready", reference: "@/tmp/a.png", size: 128 },
    ]);

    // Add attachment to Pane B, then clear Pane A on send -> Pane B stays intact
    map = updatePaneAttachmentsMap(map, "pane-B", (prev) => [
      ...prev,
      { id: "att-2", name: "b.png", status: "ready", reference: "@/tmp/b.png" },
    ]);
    map = updatePaneAttachmentsMap(map, "pane-A", () => []);
    expect(getPaneAttachments(map, "pane-A")).toEqual([]);
    expect(getPaneAttachments(map, "pane-B")).toHaveLength(1);
    expect("pane-A" in map).toBe(false);
  });

  it("scopes TimelineList block keys by paneId and conversation, keys TimelineList/QuestionBar by route.paneId, and resets Going/Pages popovers on paneId or conversation change", () => {
    const appSrc = readFileSync(join(import.meta.dir, "../web/src/App.tsx"), "utf8");
    const composerSrc = readFileSync(join(import.meta.dir, "../web/src/Composer.tsx"), "utf8");
    const timelineSrc = readFileSync(join(import.meta.dir, "../web/src/Timeline.tsx"), "utf8");

    expect(appSrc).toMatch(/<TimelineList\s+key=\{route\.paneId \?\? "none"\}/);
    expect(appSrc).toMatch(/<QuestionBar\s+key=\{`question:\$\{route\.paneId \?\? "none"\}:\$\{chat\?\.conversation \?\? ""\}`\}/);
    expect(appSrc).toContain("conversation={chat?.conversation ?? null}");
    expect(appSrc).toContain("goal={chat?.goal ?? null}");
    expect(appSrc).toContain("plan={chat?.plan ?? null}");
    expect(appSrc).toContain("tasks={chat?.tasks ?? []}");
    expect(appSrc).toContain("pages={chat?.pages ?? []}");
    expect(composerSrc).toMatch(/setGoingOpen\(false\);[\s\S]*?setPagesOpen\(false\);[\s\S]*?\}, \[paneId\]\);/);
    expect(composerSrc).toMatch(/setGoingOpen\(false\);[\s\S]*?setPagesOpen\(false\);[\s\S]*?\}, \[conversation\]\);/);
    expect(timelineSrc).toContain('const scopedKey = `${paneId ?? ""}:${conversation ?? ""}:${block.key}`;');
  });
});

describe("Defect 5: single-surface draft-conflict UI and draft-conflict dismiss behavior", () => {
  it("resolveDismissDraftConflict removes pendingId and restores text only when composer draft is empty", () => {
    const p1 = markPendingFailed(
      [createPendingMessage("pane-1", "My unsent prompt", [], 1_000, "p-conflict")],
      "p-conflict",
      "Unsent draft text is already in the terminal prompt.",
    )[0]!;
    const pOther = createPendingMessage("pane-1", "Other message", [], 1_100, "p-other");

    // Empty composer draft -> removes p-conflict and restores "My unsent prompt"
    const resEmpty = resolveDismissDraftConflict({
      conflict: {
        pendingId: "p-conflict",
        text: "My unsent prompt",
        terminalDraft: "UNSENT_TUI_DRAFT",
      },
      pendingMessages: [p1, pOther],
      currentDraft: "   ",
    });
    expect(resEmpty.nextPending.map((m) => m.id)).toEqual(["p-other"]);
    expect(resEmpty.restoredDraft).toBe("My unsent prompt");

    // Non-empty composer draft -> removes p-conflict without clobbering user's new draft
    const resNonEmpty = resolveDismissDraftConflict({
      conflict: {
        pendingId: "p-conflict",
        text: "My unsent prompt",
        terminalDraft: "UNSENT_TUI_DRAFT",
      },
      pendingMessages: [p1, pOther],
      currentDraft: "Already typing something else",
    });
    expect(resNonEmpty.nextPending.map((m) => m.id)).toEqual(["p-other"]);
    expect(resNonEmpty.restoredDraft).toBeNull();
  });

  it("TimelineList suppresses duplicate error/Retry/Dismiss on conflict-owned pending bubble while keeping normal failed bubbles actionable", () => {
    const conflictMsg: PendingMessage = markPendingFailed(
      [createPendingMessage("pane-1", "Blocked by TUI draft", [], 1_000, "p-conflict")],
      "p-conflict",
      "Unsent draft text is already in the terminal prompt.",
    )[0]!;
    const normalFailed: PendingMessage = markPendingFailed(
      [createPendingMessage("pane-1", "Network timeout", [], 1_100, "p-net")],
      "p-net",
      "Socket offline",
    )[0]!;

    const htmlConflict = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries: [],
        status: "idle",
        paneId: "pane-1",
        pendingMessages: [conflictMsg],
        draftConflictPendingId: "p-conflict",
        onRetryPending: () => {},
        onDismissPending: () => {},
      }),
    );

    expect(htmlConflict).toContain("Blocked by TUI draft");
    expect(htmlConflict).toContain("Waiting for terminal draft");
    expect(htmlConflict).toContain("state-conflict");
    expect(htmlConflict).not.toContain("pending-error-text");
    expect(htmlConflict).not.toContain(">Retry<");
    expect(htmlConflict).not.toContain(">Dismiss<");

    const htmlNormalFailed = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries: [],
        status: "idle",
        paneId: "pane-1",
        pendingMessages: [normalFailed],
        draftConflictPendingId: "p-conflict",
        onRetryPending: () => {},
        onDismissPending: () => {},
      }),
    );

    expect(htmlNormalFailed).toContain("Socket offline");
    expect(htmlNormalFailed).toContain(">Retry<");
    expect(htmlNormalFailed).toContain(">Dismiss<");
  });
});
