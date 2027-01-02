import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ChatService,
  computePostSubmitSettleMaxMs,
} from "../src/chat-service.ts";
import {
  type MuxerClientLike,
  type MuxerInputRequest,
  type MuxerTab,
} from "../src/muxer-client.ts";
import type { ChatEntry } from "../src/types.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import {
  type DraftConflictsByPane,
  getPaneDraftConflict,
  reconcileDraftConflictsOnSnapshot,
  setPaneDraftConflict,
} from "../web/src/App.tsx";
import type { DraftConflictState } from "../web/src/Composer.tsx";
import {
  createPendingMessage,
  getPendingForPane,
  markPendingFailed,
  markPendingQueued,
  reconcilePendingMessages,
} from "../web/src/pending-messages.ts";

const RULE = "─".repeat(80);

function makeAgyScreen(promptLine: string, footerLine: string, header = "✦ Ready."): string {
  return [header, RULE, promptLine, RULE, footerLine].join("\n");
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
    foreground: { pid: 5000, name: "agy", argv: ["agy"], cwd: `/tmp/${id}` },
    ...overrides,
  };
}

function userEntry(id: string, text: string, at: number | null = 1_000): ChatEntry {
  return { type: "user", id, at, text, files: [] };
}

describe("Wave 8 Fix 1: #waitForPostSubmitClear authoritative agent.input and scaled settle cap", () => {
  it("computes scaled default settle cap from preparedText.length while honoring explicit overrides", () => {
    // Default scaled cap (no explicit override)
    expect(computePostSubmitSettleMaxMs(0)).toBe(600);
    expect(computePostSubmitSettleMaxMs(10)).toBe(640);
    expect(computePostSubmitSettleMaxMs(1_150)).toBe(5_200);
    expect(computePostSubmitSettleMaxMs(1_350)).toBe(6_000);
    expect(computePostSubmitSettleMaxMs(2_500)).toBe(6_000);

    // Explicit overrides (including 0) are respected directly
    expect(computePostSubmitSettleMaxMs(1_150, 0)).toBe(0);
    expect(computePostSubmitSettleMaxMs(1_150, 20)).toBe(20);
    expect(computePostSubmitSettleMaxMs(10, 150)).toBe(150);
    expect(computePostSubmitSettleMaxMs(1_150, -10)).toBe(0);
  });

  it("does NOT exit early when agent.input returns draft even if agent.typed returns a partial/scrolled slice of a long multi-line paste", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-long-multiline");
    const longMessage = Array.from(
      { length: 18 },
      (_, i) =>
        `Line ${String(i + 1).padStart(2, "0")}: streaming long multi-line paste payload for rex+agy settle check`,
    ).join("\n");
    expect(longMessage.length).toBeGreaterThan(1_100);
    const followUp = "Follow-up immediately after long paste";

    const footerIdle = "? for shortcuts                                         Gemini Carbon · medium";
    const footerBusy = "esc to cancel                                           Gemini Carbon · medium";

    const events: string[] = [];
    let currentScreen = makeAgyScreen(">", footerIdle);
    let send1Submitted = false;
    let send1Cleared = false;
    let send1PostSubmitPolls = 0;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        if (send1Submitted && !send1Cleared) {
          send1PostSubmitPolls++;
          if (send1PostSubmitPolls <= 30) {
            // Simulate scrolled/truncated tail of an 18-line paste where agent.typed does NOT
            // match the beginning of preparedText, while agent.input still reports "draft".
            return {
              id: tab.id,
              ansi: true,
              screen: makeAgyScreen(
                `> ...scrolled tail chunk #${send1PostSubmitPolls}: lines 15..18 still ingesting`,
                footerIdle,
              ),
            };
          }
          // Poll 31 (~3.1s at 100ms step): Enter has cleared the prompt!
          send1Cleared = true;
          currentScreen = makeAgyScreen(">", footerBusy);
          events.push(`send1:cleared-at-poll-${send1PostSubmitPolls}`);
        }
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req: MuxerInputRequest) {
        if (req.text === longMessage) {
          events.push("send1:paste");
          // Show initial scrolled snippet while PTY is still ingesting
          currentScreen = makeAgyScreen(
            "> Line 01: streaming long multi-line paste payload for rex+agy settle check",
            footerIdle,
          );
          return { ok: true };
        }
        if (req.text === followUp) {
          events.push("send2:paste");
          currentScreen = makeAgyScreen(`> ${followUp}`, footerBusy);
          return { ok: true };
        }
        if (req.keys?.includes("Enter")) {
          if (events.includes("send2:paste")) {
            events.push("send2:enter");
            currentScreen = makeAgyScreen(">", footerBusy);
          } else {
            events.push("send1:enter");
            send1Submitted = true;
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

    // Omit postSubmitSettleMaxMs so the scaled default cap (~5,200ms) is exercised!
    const service = new ChatService(muxer, {
      postSubmitSettleStepMs: 100,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    const [res1, res2] = await Promise.all([
      service.sendMessage("p-long-multiline", longMessage),
      service.sendMessage("p-long-multiline", followUp),
    ]);

    expect(res1).toEqual({ ok: true });
    expect(res2).toEqual({ ok: true, queued: true });
    expect(send1PostSubmitPolls).toBe(31);
    expect(events).toEqual([
      "send1:paste",
      "send1:enter",
      "send1:cleared-at-poll-31",
      "send2:paste",
      "send2:enter",
    ]);
  });

  it("caps default settle polling at 6,000ms for huge pastes and honors explicit postSubmitSettleMaxMs (including 0)", async () => {
    const realAgy = agentOf("agy")!;
    const footerIdle = "? for shortcuts                                         Gemini Carbon · medium";
    const hugeMessage = "x".repeat(2_500);

    async function countStuckPolls(options: {
      postSubmitSettleStepMs: number;
      postSubmitSettleMaxMs?: number;
      text: string;
    }): Promise<number> {
      const tab = makeTab("p-cap-scale");
      let currentScreen = makeAgyScreen(">", footerIdle);
      let submitted = false;
      let postSubmitPolls = 0;

      const muxer: MuxerClientLike = {
        sockPath: "/tmp/test.sock",
        async listTabs() {
          return { muxer: "rex", tabs: [tab] };
        },
        async getScreen() {
          if (submitted) {
            postSubmitPolls++;
          }
          return { id: tab.id, ansi: true, screen: currentScreen };
        },
        async sendInput(_tabId, req: MuxerInputRequest) {
          if (req.text === options.text) {
            currentScreen = makeAgyScreen(`> ${options.text.slice(0, 40)}`, footerIdle);
          }
          if (req.keys?.includes("Enter")) {
            submitted = true;
            currentScreen = makeAgyScreen("> ...scrolled partial draft still stuck", footerIdle);
          }
          return { ok: true };
        },
      };

      const stubAgy: Agent = { ...realAgy, records: undefined };
      const service = new ChatService(muxer, {
        postSubmitSettleStepMs: options.postSubmitSettleStepMs,
        ...(options.postSubmitSettleMaxMs !== undefined
          ? { postSubmitSettleMaxMs: options.postSubmitSettleMaxMs }
          : {}),
        sleep: async () => {},
        resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
      });

      const res = await service.sendMessage("p-cap-scale", options.text);
      expect(res).toEqual({ ok: true });
      return postSubmitPolls;
    }

    // Default huge message (2,500 chars): capped at 6,000ms -> 6,000 / 100 = 60 maxPolls -> 61 polls (0..60)
    expect(
      await countStuckPolls({ postSubmitSettleStepMs: 100, text: hugeMessage }),
    ).toBe(61);

    // Explicit postSubmitSettleMaxMs: 0 skips settle polling completely
    expect(
      await countStuckPolls({
        postSubmitSettleStepMs: 100,
        postSubmitSettleMaxMs: 0,
        text: hugeMessage,
      }),
    ).toBe(0);

    // Explicit small postSubmitSettleMaxMs: 20 is honored directly for deterministic unit tests
    expect(
      await countStuckPolls({
        postSubmitSettleStepMs: 10,
        postSubmitSettleMaxMs: 20,
        text: hugeMessage,
      }),
    ).toBe(3);
  });

  it("falls back to agent.typed only when agent.input throws transiently", async () => {
    const realAgy = agentOf("agy")!;
    const tab = makeTab("p-input-throws");
    const footerIdle = "? for shortcuts                                         Gemini Carbon · medium";
    let currentScreen = makeAgyScreen(">", footerIdle);
    let submitted = false;
    let postSubmitPolls = 0;

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "rex", tabs: [tab] };
      },
      async getScreen() {
        if (submitted) {
          postSubmitPolls++;
          if (postSubmitPolls === 2) {
            currentScreen = makeAgyScreen("> completely different draft", footerIdle);
          }
        }
        return { id: tab.id, ansi: true, screen: currentScreen };
      },
      async sendInput(_tabId, req: MuxerInputRequest) {
        if (req.text === "hello world") {
          currentScreen = makeAgyScreen("> hello world", footerIdle);
        }
        if (req.keys?.includes("Enter")) {
          submitted = true;
        }
        return { ok: true };
      },
    };

    const stubAgy: Agent = {
      ...realAgy,
      records: undefined,
      input(screen: string) {
        if (submitted && postSubmitPolls === 2) {
          throw new Error("transient parser failure");
        }
        return realAgy.input!(screen);
      },
      typed: realAgy.typed!,
    };

    const service = new ChatService(muxer, {
      postSubmitSettleStepMs: 10,
      postSubmitSettleMaxMs: 200,
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    const res = await service.sendMessage("p-input-throws", "hello world");
    expect(res).toEqual({ ok: true });
    expect(postSubmitPolls).toBe(2);
  });
});

describe("Wave 8 Fix 2: clear stale failed pending messages and draftConflicts on conversation reset", () => {
  it("reconcilePendingMessages clears failed pending messages for paneId on fresh empty snapshot without affecting other panes", () => {
    const initial: ChatEntry[] = [userEntry("u1", "Old prompt", 1_000)];
    const failedA = markPendingFailed(
      [createPendingMessage("pane-A", "Stale failed send", initial, 2_000, "p-fail-A")],
      "p-fail-A",
      "409 draft conflict",
    )[0]!;
    const queuedSlashA = markPendingQueued(
      [createPendingMessage("pane-A", "/new", initial, 2_500, "p-new-A")],
      "p-new-A",
      2_550,
    )[0]!;
    const failedB = markPendingFailed(
      [createPendingMessage("pane-B", "Other pane failure", initial, 2_100, "p-fail-B")],
      "p-fail-B",
      "Network error",
    )[0]!;

    const afterReset = reconcilePendingMessages(
      [failedA, queuedSlashA, failedB],
      "pane-A",
      [],
      3_000,
      { fresh: true, conversationChanged: false },
    );

    expect(getPendingForPane(afterReset, "pane-A")).toEqual([]);
    expect(getPendingForPane(afterReset, "pane-B")).toEqual([failedB]);
  });

  it("reconcilePendingMessages clears failed pending messages on conversationChanged even when new conversation is non-empty, while keeping normal failed messages intact", () => {
    const oldEntries: ChatEntry[] = [userEntry("u1", "Old session", 1_000)];
    const newEntries: ChatEntry[] = [userEntry("u2", "Different conversation", 5_000)];

    const failedA = markPendingFailed(
      [createPendingMessage("pane-A", "Old failed msg", oldEntries, 2_000, "p-fail-A")],
      "p-fail-A",
      "Failed in old conversation",
    )[0]!;
    const failedB = markPendingFailed(
      [createPendingMessage("pane-B", "Other pane failure", oldEntries, 2_000, "p-fail-B")],
      "p-fail-B",
      "Still failed",
    )[0]!;

    // Normal non-reset delta (fresh: false, conversationChanged: false) with empty entries preserves failed message
    const afterNormalEmpty = reconcilePendingMessages(
      [failedA, failedB],
      "pane-A",
      [],
      3_000,
      { fresh: false, conversationChanged: false },
    );
    expect(afterNormalEmpty.map((m) => m.id)).toEqual(["p-fail-A", "p-fail-B"]);

    // Normal fresh non-empty snapshot on same conversation preserves failed message
    const afterNormalFresh = reconcilePendingMessages(
      [failedA, failedB],
      "pane-A",
      oldEntries,
      3_000,
      { fresh: true, conversationChanged: false },
    );
    expect(afterNormalFresh.map((m) => m.id)).toEqual(["p-fail-A", "p-fail-B"]);

    // conversationChanged: true clears failed message for pane-A even when new conversation has entries
    const afterSwitch = reconcilePendingMessages(
      [failedA, failedB],
      "pane-A",
      newEntries,
      6_000,
      { fresh: true, conversationChanged: true },
    );
    expect(getPendingForPane(afterSwitch, "pane-A")).toEqual([]);
    expect(getPendingForPane(afterSwitch, "pane-B")).toEqual([failedB]);
  });

  it("reconcileDraftConflictsOnSnapshot clears draftConflictsByPane[paneId] on conversationChanged or freshEmpty without touching other panes", () => {
    const conflictA: DraftConflictState = {
      pendingId: "p-fail-A",
      text: "Blocked send on pane A",
      terminalDraft: "UNSENT_DRAFT_A",
    };
    const conflictB: DraftConflictState = {
      pendingId: "p-fail-B",
      text: "Blocked send on pane B",
      terminalDraft: "UNSENT_DRAFT_B",
    };

    let map: DraftConflictsByPane = {};
    map = setPaneDraftConflict(map, "pane-A", conflictA);
    map = setPaneDraftConflict(map, "pane-B", conflictB);

    // Non-reset snapshot preserves both conflicts and keeps reference equality
    const unchanged = reconcileDraftConflictsOnSnapshot(map, "pane-A", {
      conversationChanged: false,
      freshEmpty: false,
    });
    expect(unchanged).toBe(map);
    expect(getPaneDraftConflict(unchanged, "pane-A")).toEqual(conflictA);
    expect(getPaneDraftConflict(unchanged, "pane-B")).toEqual(conflictB);

    // freshEmpty clears pane-A conflict and keeps pane-B intact
    const afterFreshEmpty = reconcileDraftConflictsOnSnapshot(map, "pane-A", {
      conversationChanged: false,
      freshEmpty: true,
    });
    expect(getPaneDraftConflict(afterFreshEmpty, "pane-A")).toBeNull();
    expect("pane-A" in afterFreshEmpty).toBe(false);
    expect(getPaneDraftConflict(afterFreshEmpty, "pane-B")).toEqual(conflictB);

    // conversationChanged clears pane-A conflict and keeps pane-B intact
    const afterConvChange = reconcileDraftConflictsOnSnapshot(map, "pane-A", {
      conversationChanged: true,
      freshEmpty: false,
    });
    expect(getPaneDraftConflict(afterConvChange, "pane-A")).toBeNull();
    expect(getPaneDraftConflict(afterConvChange, "pane-B")).toEqual(conflictB);

    // Clearing a pane with no active conflict returns the same map reference
    const noOp = reconcileDraftConflictsOnSnapshot(afterFreshEmpty, "pane-A", {
      conversationChanged: true,
      freshEmpty: true,
    });
    expect(noOp).toBe(afterFreshEmpty);
  });

  it("App.tsx wires reconcileDraftConflictsOnSnapshot inside onReaderSnapshotApplied for conversationChanged || freshEmpty", () => {
    const appSrc = readFileSync(join(import.meta.dir, "../web/src/App.tsx"), "utf8");
    const readerSrc = readFileSync(join(import.meta.dir, "../web/src/chat-reader.ts"), "utf8");
    expect(readerSrc).toContain(
      "const freshEmpty = Boolean(incoming.fresh) && merged.entries.length === 0;",
    );
    expect(appSrc).toContain("if (conversationChanged || freshEmpty) {");
    expect(appSrc).toContain(
      "reconcileDraftConflictsOnSnapshot(prevConflicts, currentPaneId, {",
    );
  });
});
