import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ChatService,
  conversationIdFromPath,
} from "../src/chat-service.ts";
import type { MuxerClientLike, MuxerTab } from "../src/muxer-client.ts";
import { startServer } from "../src/server.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import { buildPictureUrl, EntryPictures } from "../web/src/EntryPictures.tsx";

const agyAgent = agentOf("agy")!;
const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makeAgyTranscriptLine(step: number, role: "user" | "assistant", text: string): string {
  if (role === "user") {
    return JSON.stringify({
      step_index: step,
      type: "USER_INPUT",
      status: "DONE",
      created_at: `2027-01-02T00:00:0${step}Z`,
      content: `<USER_REQUEST>${text}</USER_REQUEST>`,
    });
  }
  return JSON.stringify({
    step_index: step,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: `2027-01-02T00:00:0${step}Z`,
    content: text,
  });
}

describe("T-647 Fix 1: conversationIdFromPath", () => {
  it("derives unique IDs for fixed-basename agent layouts while preserving standard basenames and flat fixtures", () => {
    // agy: main sessions & subagent helpers under brain/<id>/.system_generated/logs/transcript_full.jsonl
    expect(
      conversationIdFromPath(
        "/home/dev/.gemini/antigravity/brain/session-a/.system_generated/logs/transcript_full.jsonl",
      ),
    ).toBe("session-a");
    expect(
      conversationIdFromPath(
        "/home/dev/.gemini/antigravity/brain/session-b/.system_generated/logs/transcript_full.jsonl",
      ),
    ).toBe("session-b");
    expect(
      conversationIdFromPath(
        "C:\\Users\\dev\\.gemini\\brain\\win-session\\.system_generated\\logs\\transcript_full.jsonl",
      ),
    ).toBe("win-session");
    expect(
      conversationIdFromPath("rel-session/.system_generated/logs/transcript_full.jsonl"),
    ).toBe("rel-session");
    // Flat agy fixture path intentionally stays basename for backward compatibility
    expect(
      conversationIdFromPath("/tmp/tunn-chat-fresh-model-abc/transcript_full.jsonl"),
    ).toBe("transcript_full.jsonl");

    // kimi: main and helper agents under <session>/agents/<agent>/wire.jsonl
    expect(
      conversationIdFromPath("/home/dev/.kimi/sessions/proj/sess-1/agents/main/wire.jsonl"),
    ).toBe("sess-1:main");
    expect(
      conversationIdFromPath("/home/dev/.kimi/sessions/proj/sess-1/agents/task-7/wire.jsonl"),
    ).toBe("sess-1:task-7");

    // grok: sessions/<group>/<id>/updates.jsonl and fallback <id>/updates.jsonl
    expect(
      conversationIdFromPath("/home/dev/.grok/sessions/grp-alpha/id-42/updates.jsonl"),
    ).toBe("grp-alpha:id-42");
    expect(conversationIdFromPath("/tmp/id-99/updates.jsonl")).toBe("id-99:updates.jsonl");

    // muse subagents: subagent/<child>/session.jsonl; flat session.jsonl remains basename
    expect(
      conversationIdFromPath(
        "/home/dev/.muse/sessions/2027-01-01/parent/subagent/child-uuid-1/session.jsonl",
      ),
    ).toBe("subagent:child-uuid-1");
    expect(conversationIdFromPath("/tmp/repro-claude/session.jsonl")).toBe("session.jsonl");

    // Composite # DB paths: opencode, hermes, devin main & helpers
    expect(
      conversationIdFromPath("/home/dev/.local/share/opencode/opencode.db#ses_1"),
    ).toBe("opencode.db#ses_1");
    expect(conversationIdFromPath("/home/dev/.hermes/state.db#c1")).toBe("state.db#c1");
    expect(
      conversationIdFromPath("/home/dev/.devin/cli/sessions.db#conv1/helper1"),
    ).toBe("sessions.db#conv1/helper1");
    expect(
      conversationIdFromPath("/home/dev/.devin/cli/sessions.db#conv2/helper1"),
    ).toBe("sessions.db#conv2/helper1");
    expect(conversationIdFromPath("sessions.db#conv1/helper1")).toBe(
      "sessions.db#conv1/helper1",
    );

    // Standard claude / codex basenames
    expect(
      conversationIdFromPath("/home/dev/.claude/projects/repo/1234-5678.jsonl"),
    ).toBe("1234-5678.jsonl");
    expect(
      conversationIdFromPath("/home/dev/.codex/sessions/2027/01/02/rollout-2027-01-02-abcd.jsonl"),
    ).toBe("rollout-2027-01-02-abcd.jsonl");
  });
});

describe("T-647 Fix 1 e2e: agy conversation switching, guards, model cache invalidation, and helpers", () => {
  it("emits distinct conversations, enforces 409 guards across HTTP endpoints, invalidates confirmedModelByTab, and isolates helper IDs", async () => {
    const dir = makeTempDir("tunn-chat-t647-agy-");
    const sessionADir = join(dir, "brain", "session-a", ".system_generated", "logs");
    const sessionBDir = join(dir, "brain", "session-b", ".system_generated", "logs");
    const helper1Dir = join(dir, "brain", "helper-1", ".system_generated", "logs");
    const helper2Dir = join(dir, "brain", "helper-2", ".system_generated", "logs");
    mkdirSync(sessionADir, { recursive: true });
    mkdirSync(sessionBDir, { recursive: true });
    mkdirSync(helper1Dir, { recursive: true });
    mkdirSync(helper2Dir, { recursive: true });

    const pathA = join(sessionADir, "transcript_full.jsonl");
    const pathB = join(sessionBDir, "transcript_full.jsonl");
    const helperPath1 = join(helper1Dir, "transcript_full.jsonl");
    const helperPath2 = join(helper2Dir, "transcript_full.jsonl");

    writeFileSync(
      pathA,
      `${makeAgyTranscriptLine(0, "user", "Alpha question")}\n${makeAgyTranscriptLine(1, "assistant", "Alpha answer")}\n`,
    );
    writeFileSync(
      pathB,
      `${makeAgyTranscriptLine(0, "user", "Beta question")}\n${makeAgyTranscriptLine(1, "assistant", "Beta answer")}\n`,
    );
    writeFileSync(
      helperPath1,
      `${makeAgyTranscriptLine(0, "user", "Helper one")}\n${makeAgyTranscriptLine(1, "assistant", "Helper one done")}\n`,
    );
    writeFileSync(
      helperPath2,
      `${makeAgyTranscriptLine(0, "user", "Helper two")}\n${makeAgyTranscriptLine(1, "assistant", "Helper two done")}\n`,
    );

    let activePath = pathA;
    let screen = "> ";
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ).toString("base64");

    const tab: MuxerTab = {
      id: "agy-1",
      title: "agy",
      app: "agy",
      workspace: "ws-1",
      workspace_label: "dev",
      cwd: dir,
      cwd_label: "demo",
      active: true,
      status: { state: "idle" },
      foreground: { pid: 9001, name: "agy", argv: ["agy"], cwd: dir },
    };

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/t647-agy.sock",
      async listTabs() {
        return { muxer: "fake", tabs: [tab] };
      },
      async getScreen() {
        return { id: tab.id, ansi: true, screen };
      },
      async sendInput(_id, input) {
        if (input.text?.includes("/model gemini-pro-orchestrator-neon")) {
          screen = "Switched to Gemini Neon\n> ";
        }
        return { ok: true };
      },
    };

    const stubAgy: Agent = {
      ...agyAgent,
      input: () => "empty" as const,
      typed: () => null,
      runs: undefined,
      readsNow: () => "Enter",
      models: {
        list: async () => [
          {
            id: "gemini-4-carbon",
            name: "Gemini Carbon",
            efforts: ["low", "medium", "high"],
            usual: "medium",
          },
          {
            id: "gemini-pro-orchestrator-neon",
            name: "Gemini Neon",
            efforts: ["low", "medium", "high"],
            usual: "medium",
          },
        ],
        change: (to) => ({
          words: "model" in to ? `/model ${to.model}` : `/effort ${to.effort}`,
          done: /Switched to Gemini Neon/i,
        }),
      },
      records: {
        ...agyAgent.records!,
        of: async () => [activePath],
        own: async () => activePath,
        mark: async (p) => `mark:${p}`,
        read: async (p, from) => {
          const isA = p === pathA;
          const isH1 = p === helperPath1;
          const isH2 = p === helperPath2;
          const label = isH1 ? "Helper 1" : isH2 ? "Helper 2" : isA ? "Session A" : "Session B";
          if (from && "before" in from && from.before) {
            return {
              entries: [
                { id: "0.0", type: "user", at: 1_700_000_000_000, text: `${label} older`, files: [] },
              ],
              shown: [`${label} older`],
              before: null,
              after: "100",
            };
          }
          return {
            entries: [
              {
                id: "0.0",
                type: "user",
                at: 1_700_000_000_000,
                text: `${label} msg`,
                files: ["shot.png"],
                pictures: 1,
              },
              {
                id: "1.0",
                type: "tool",
                at: 1_700_000_001_000,
                name: "read_file",
                summary: `${label}.ts`,
                ok: true,
                detail: true,
              },
            ],
            shown: [`${label} msg`],
            before: "cursor-0",
            after: "200",
            runs: isA
              ? { model: { id: "gemini-4-carbon", name: "Gemini Carbon" }, effort: "medium" }
              : { model: { id: "gemini-4-carbon", name: "Gemini Carbon" }, effort: "low" },
          };
        },
        detail: async (p) => ({
          given: { info: p === pathA ? "detail-from-A" : "detail-from-B" },
          answer: null,
        }),
        picture: async (p) => ({
          type: "image/png",
          data: p === pathA ? pngBytes : Buffer.from("PNG-B-PAYLOAD").toString("base64"),
        }),
        helper: async (_parent, taskId) => {
          if (taskId === "task-1") return helperPath1;
          if (taskId === "task-2") return helperPath2;
          return null;
        },
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({
        info: { id: "agy", name: "Antigravity" },
        agent: stubAgy,
      }),
      modelPollMs: 1,
      modelPollMax: 5,
    });
    const srv = startServer({ port: 0, service });

    try {
      // 1. Session A initial chat & pollPaneState
      const chatA = await service.getPaneChat("agy-1");
      expect(chatA.conversation).toBe("session-a");

      const pollA = await service.pollPaneState("agy-1", {
        recordPath: null,
        mark: null,
        after: null,
        fileStamp: null,
      });
      expect(pollA.chat.conversation).toBe("session-a");

      // Confirm model change on session-a (populates #confirmedModelByTab with conversation: "session-a")
      const modelRes = await service.changeModel("agy-1", {
        model: "gemini-pro-orchestrator-neon",
        conversation: "session-a",
      });
      expect(modelRes.confirmed).toBe(true);
      expect(modelRes.runs?.model?.id).toBe("gemini-pro-orchestrator-neon");
      screen = "> ";

      // Still on session-a: confirmedModelByTab pins Gemini Neon over recorded Gemini Carbon
      const chatAAfterModel = await service.getPaneChat("agy-1");
      expect(chatAAfterModel.conversation).toBe("session-a");
      expect(chatAAfterModel.runs?.model?.id).toBe("gemini-pro-orchestrator-neon");

      // Helper chats return distinct agy subagent conversation IDs
      const helper1 = await service.getHelperChat("agy-1", "task-1");
      const helper2 = await service.getHelperChat("agy-1", "task-2");
      expect(helper1.conversation).toBe("helper-1");
      expect(helper2.conversation).toBe("helper-2");

      // 2. Switch pane from session-a to session-b
      activePath = pathB;

      // pollPaneState & getPaneChat emit "session-b" and invalidate #confirmedModelByTab
      const pollB = await service.pollPaneState("agy-1", {
        recordPath: pathA,
        mark: `mark:${pathA}`,
        after: "200",
        fileStamp: null,
      });
      expect(pollB.chat.conversation).toBe("session-b");
      expect(pollB.chat.runs?.model?.id).toBe("gemini-4-carbon");
      expect(pollB.chat.runs?.effort).toBe("low");

      const chatB = await service.getPaneChat("agy-1");
      expect(chatB.conversation).toBe("session-b");
      expect(chatB.runs?.model?.id).toBe("gemini-4-carbon");

      // 3. Stale "session-a" is rejected with 409 { code: "conversation" } on /send, /action, /model, /now
      const sendStale = await fetch(`${srv.url}/api/panes/agy-1/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello", conversation: "session-a" }),
      });
      expect(sendStale.status).toBe(409);
      expect(((await sendStale.json()) as { code?: string }).code).toBe("conversation");

      const actionStale = await fetch(`${srv.url}/api/panes/agy-1/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ interrupt: true, conversation: "session-a" }),
      });
      expect(actionStale.status).toBe(409);
      expect(((await actionStale.json()) as { code?: string }).code).toBe("conversation");

      const modelStale = await fetch(`${srv.url}/api/panes/agy-1/model`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini-4-carbon", conversation: "session-a" }),
      });
      expect(modelStale.status).toBe(409);
      expect(((await modelStale.json()) as { code?: string }).code).toBe("conversation");

      const nowStale = await fetch(`${srv.url}/api/panes/agy-1/now`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversation: "session-a" }),
      });
      expect(nowStale.status).toBe(409);
      expect(((await nowStale.json()) as { code?: string }).code).toBe("conversation");

      // 4. Stale "session-a" is rejected with 409 on getToolDetail, getEntryPicture, and ?before=
      const detailStale = await fetch(
        `${srv.url}/api/panes/agy-1/chat/1.0?conversation=session-a`,
      );
      expect(detailStale.status).toBe(409);

      const detailFresh = await fetch(
        `${srv.url}/api/panes/agy-1/chat/1.0?conversation=session-b`,
      );
      expect(detailFresh.status).toBe(200);
      expect(((await detailFresh.json()) as { args_preview?: string }).args_preview).toContain(
        "detail-from-B",
      );

      const picStale = await fetch(
        `${srv.url}/api/panes/agy-1/chat/0.0/0?conversation=session-a`,
      );
      expect(picStale.status).toBe(409);

      const picFresh = await fetch(
        `${srv.url}/api/panes/agy-1/chat/0.0/0?conversation=session-b`,
      );
      expect(picFresh.status).toBe(200);
      expect(await picFresh.text()).toBe("PNG-B-PAYLOAD");

      const beforeStale = await fetch(
        `${srv.url}/api/panes/agy-1/chat?before=cursor-0&conversation=session-a`,
      );
      expect(beforeStale.status).toBe(409);

      const beforeFresh = await fetch(
        `${srv.url}/api/panes/agy-1/chat?before=cursor-0&conversation=session-b`,
      );
      expect(beforeFresh.status).toBe(200);
      const beforeJson = (await beforeFresh.json()) as { conversation: string; entries: Array<{ text?: string }> };
      expect(beforeJson.conversation).toBe("session-b");
      expect(beforeJson.entries[0]?.text).toBe("Session B older");
    } finally {
      srv.stop();
    }
  });
});

describe("T-647 Fix 2: #pruneCache cleans #sentAtByTab and #commandsCache for externally closed tabs", () => {
  it("evicts #sentAtByTab and #commandsCache when a tab disappears from listTabs() and is later reused", async () => {
    const dir = makeTempDir("tunn-chat-t647-prune-");
    const recPath = join(dir, "conv-prune.jsonl");
    writeFileSync(recPath, "{}\n");
    let nowMs = 1_700_000_000_000;
    let commandFetches = 0;

    const makeTab = (pid: number): MuxerTab => ({
      id: "tab-reused",
      title: "claude",
      app: "claude",
      workspace: "ws-1",
      workspace_label: "dev",
      cwd: dir,
      cwd_label: "demo",
      active: true,
      status: { state: "working" },
      foreground: { pid, name: "claude", argv: ["claude"], cwd: dir },
    });

    let tabs: MuxerTab[] = [makeTab(5001)];
    const muxer: MuxerClientLike = {
      sockPath: "/tmp/t647-prune.sock",
      async listTabs() {
        return { muxer: "fake", tabs };
      },
      async getScreen() {
        return { id: "tab-reused", ansi: true, screen: "> " };
      },
      async sendInput() {
        return { ok: true };
      },
    };

    const stubAgent: Agent = {
      id: "claude",
      name: "Claude Code",
      input: () => "empty" as const,
      typed: () => null,
      commands: async () => {
        commandFetches += 1;
        return [{ name: `cmd-${commandFetches}`, about: "test" }];
      },
      records: {
        of: async () => [recPath],
        own: async () => recPath,
        mark: async () => "m1",
        read: async () => ({
          entries: [{ id: "0.0", type: "user", at: nowMs - 5_000, text: "hi", files: [] }],
          shown: ["hi"],
          before: null,
          after: "10",
        }),
        detail: async () => null,
        about: async () => null,
        work: async () => ({
          goesOn: () => ({}),
          tasks: () => [],
          plan: [],
          made: new Set<string>(),
          titles: new Map<string, string>(),
          calls: new Map<string, string>(),
          queue: () => [],
          rings: () => false,
          goal: undefined,
          worked: 0,
          whole: true,
          activity: { type: "activity" as const, working: false, at: nowMs - 5_000, prompt: nowMs - 6_000 },
        }),
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({
        info: { id: "claude", name: "Claude Code" },
        agent: stubAgent,
      }),
      now: () => new Date(nowMs),
    });

    // Populate #cache, #sentAtByTab via sendMessage, and #commandsCache via listCommands
    await service.getPaneChat("tab-reused");
    await service.sendMessage("tab-reused", "hello");
    const cmds1 = await service.listCommands("tab-reused");
    expect(cmds1.commands[0]?.name).toBe("cmd-1");
    expect(commandFetches).toBe(1);

    // While still live within FRESH_SUBMIT_GRACE_MS, #sentAtByTab triggers inSubmitGrace -> "working",
    // and #commandsCache serves the cached command list without invoking agent.commands again.
    nowMs += 500;
    const chatBeforeClose = await service.getPaneChat("tab-reused");
    expect(chatBeforeClose.pane.status).toBe("working");
    const cmdsCached = await service.listCommands("tab-reused");
    expect(cmdsCached.commands[0]?.name).toBe("cmd-1");
    expect(commandFetches).toBe(1);

    // Tab disappears externally from muxer -> listPanes() triggers #pruneCache
    tabs = [];
    const panesWhileGone = await service.listPanes();
    expect(panesWhileGone.panes).toHaveLength(0);

    // Muxer reuses the same tab ID (even same cwd/pid!) within FRESH_SUBMIT_GRACE_MS
    tabs = [makeTab(5001)];
    nowMs += 500;
    const chatAfterReuse = await service.getPaneChat("tab-reused");
    // #sentAtByTab was pruned so inSubmitGrace does NOT falsely report "working"
    expect(chatAfterReuse.pane.status).toBe("idle");

    // #commandsCache was pruned so commands are re-fetched instead of serving stale entries
    const cmdsAfterReuse = await service.listCommands("tab-reused");
    expect(cmdsAfterReuse.commands[0]?.name).toBe("cmd-2");
    expect(commandFetches).toBe(2);
  });
});

describe("T-647 Fix 3 & 4: EntryPictures key reset, SubagentView lifecycle, and App loadingEarlier/scroll reset", () => {
  it("EntryPictures changes item key whenever src changes so failed images remount and retry", () => {
    const elA = EntryPictures({
      paneId: "p1",
      conversation: "session-a",
      entryId: "0.0",
      count: 2,
    }) as React.ReactElement<{ children: React.ReactElement[] }>;
    const elB = EntryPictures({
      paneId: "p1",
      conversation: "session-b",
      entryId: "0.0",
      count: 2,
    }) as React.ReactElement<{ children: React.ReactElement[] }>;

    const srcA0 = buildPictureUrl("p1", "0.0", 0, "session-a");
    const srcB0 = buildPictureUrl("p1", "0.0", 0, "session-b");
    expect(srcA0).not.toBe(srcB0);

    expect(elA.props.children[0]?.key).toBe(`0:${srcA0}`);
    expect(elB.props.children[0]?.key).toBe(`0:${srcB0}`);
    expect(elA.props.children[0]?.key).not.toBe(elB.props.children[0]?.key);

    // Also verifies SSR output includes updated conversation query param
    const htmlB = renderToStaticMarkup(
      React.createElement(EntryPictures, {
        paneId: "p1",
        conversation: "session-b",
        entryId: "0.0",
        count: 1,
      }),
    );
    expect(htmlB).toContain("conversation=session-b");
  });

  it("SubagentView aborts in-flight polling and load-earlier fetches on unmount/cleanup and App keys SubagentView per pane+task", () => {
    const subagentSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "SubagentView.tsx"),
      "utf8",
    );
    const appSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "App.tsx"),
      "utf8",
    );

    // Polling effect uses AbortController and aborts in cleanup
    expect(subagentSrc).toContain("let activeController: AbortController | null = null;");
    expect(subagentSrc).toContain("{ signal: controller.signal }");
    expect(subagentSrc).toContain("activeController?.abort();");

    // handleLoadEarlier uses loadEarlierAbortRef + mountedRef cleanup
    expect(subagentSrc).toContain("loadEarlierAbortRef.current?.abort();");
    expect(subagentSrc).toContain("{ cache: \"no-store\", signal: controller.signal }");
    expect(subagentSrc).toContain("if (!mountedRef.current || controller.signal.aborted) return;");

    // App mounts SubagentView with pane+task key
    expect(appSrc).toContain("key={`${route.paneId}:${currentHelperTask.id}`}");
  });

  it("ChatReader & App reset loadingEarlier on pane switch/dispose, conversationChanged, and loadEarlier finally; and reset scroll/jump state on conversationChanged || freshEmpty", () => {
    const appSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "App.tsx"),
      "utf8",
    );
    const readerSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "chat-reader.ts"),
      "utf8",
    );

    // App subscribes to ChatReader via useSyncExternalStore
    expect(appSrc).toContain("useSyncExternalStore(reader.subscribe, reader.getSnapshot)");
    expect(appSrc).toContain("reader.loadEarlier();");

    // Scroll/jump reset happens on conversationChanged || freshEmpty before hasConversationAdvanced
    const convBlockIdx = appSrc.indexOf("if (conversationChanged || freshEmpty) {");
    const advancedIdx = appSrc.indexOf("hasConversationAdvanced(prev, currentPaneId, nextSig)");
    expect(convBlockIdx).toBeGreaterThan(-1);
    expect(advancedIdx).toBeGreaterThan(convBlockIdx);

    const resetSlice = appSrc.slice(convBlockIdx, advancedIdx);
    expect(resetSlice).toContain("scrollAnchorRef.current.stuck = true;");
    expect(resetSlice).toContain("setShowJump(false);");
    expect(resetSlice).toContain("setHasNewOutput(false);");

    // App clears activeHelper on conversationChanged
    const convChangedMatch = appSrc.match(/if \(conversationChanged\) \{[\s\S]*?\}/);
    expect(convChangedMatch?.[0]).toContain("setActiveHelper(null);");

    // ChatReader aborts loadEarlier and resets loadingEarlier on conversationChanged || freshEmpty, selectPane, refresh, and dispose
    const readerResetMatch = readerSrc.match(/if \(conversationChanged \|\| freshEmpty\) \{[\s\S]*?\n    \}/);
    expect(readerResetMatch?.[0]).toContain("abortLoadEarlier();");

    const abortHelperMatch = readerSrc.match(/const abortLoadEarlier = \(\) => \{[\s\S]*?\};/);
    expect(abortHelperMatch?.[0]).toContain("ctrl.abort();");
    expect(abortHelperMatch?.[0]).toContain("loadingEarlier = false;");

    // loadEarlier resets controller and loadingEarlier in finally
    const loadEarlierMatch = readerSrc.match(/loadEarlier\(\): void \{[\s\S]*?\n    \},/);
    expect(loadEarlierMatch?.[0]).toContain("} finally {");
    expect(loadEarlierMatch?.[0]).toContain("if (loadEarlierController === controller) {");
    expect(loadEarlierMatch?.[0]).toContain("loadingEarlier = false;");
  });
});
