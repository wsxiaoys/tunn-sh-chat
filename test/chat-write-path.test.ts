import { afterEach, describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChatService,
  ChatServiceError,
  deriveStatus,
  extractPaneTitleAndTopic,
  matchesPastedText,
  readAgyQueuedMessages,
} from "../src/chat-service.ts";
import {
  type MuxerClientLike,
  type MuxerInputRequest,
  type MuxerInputResponse,
  type MuxerScreenResponse,
  type MuxerTab,
  type MuxerTabsResponse,
  normalizeMuxerKey,
} from "../src/muxer-client.ts";
import { startServer } from "../src/server.ts";
import type { Agent, Asked } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import { MORE, UNREADABLE } from "../vendor/ovis/packages/agents/screen.ts";
import { Work } from "../vendor/ovis/packages/agents/work.ts";
import { KEYS } from "../vendor/ovis/packages/wire/v1.ts";
import { resolveEmptyStateKind } from "../web/src/loading-placeholder.ts";
import { formatPaneDisplay } from "../web/src/pane-display.ts";
import { formatCountdown, QuestionBar, screenKeyLabel } from "../web/src/QuestionBar.tsx";
import { extractCommandQuery, filterSlashCommands } from "../web/src/slash-commands.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

class ScriptedMuxer implements MuxerClientLike {
  readonly sockPath = "/tmp/scripted.sock";
  muxerName: string;
  tabs: MuxerTab[];
  screens: Record<string, string>;
  inputs: Array<{ id: string; req: MuxerInputRequest }> = [];
  onSendInput?: (id: string, req: MuxerInputRequest, muxer: ScriptedMuxer) => void;

  constructor(tabs: MuxerTab[], screens: Record<string, string>, muxerName = "scripted") {
    this.tabs = tabs;
    this.screens = { ...screens };
    this.muxerName = muxerName;
  }

  async listTabs(): Promise<MuxerTabsResponse> {
    return { muxer: this.muxerName, tabs: this.tabs };
  }

  async getScreen(tabId: string): Promise<MuxerScreenResponse> {
    return { id: tabId, ansi: true, screen: this.screens[tabId] ?? "" };
  }

  async sendInput(tabId: string, req: MuxerInputRequest): Promise<MuxerInputResponse> {
    this.inputs.push({ id: tabId, req });
    this.onSendInput?.(tabId, req, this);
    return { ok: true };
  }
}

function makeTab(id: string, overrides: Partial<MuxerTab> = {}): MuxerTab {
  return {
    id,
    title: "agent",
    app: "claude",
    workspace: "ws-1",
    workspace_label: "dev",
    cwd: "/tmp/repo",
    cwd_label: "repo",
    active: true,
    status: { state: "idle" },
    foreground: { pid: 1001, name: "claude", argv: ["claude"], cwd: "/tmp/repo" },
    ...overrides,
  };
}

describe("normalizeMuxerKey extended keys", () => {
  it("normalizes modifier and navigation keys used by Ovis agents", () => {
    expect(normalizeMuxerKey("shift+tab")).toBe("Shift-Tab");
    expect(normalizeMuxerKey("ctrl+enter")).toBe("Ctrl-Enter");
    expect(normalizeMuxerKey("alt+enter")).toBe("Alt-Enter");
    expect(normalizeMuxerKey("ctrl+q")).toBe("Ctrl-Q");
    expect(normalizeMuxerKey("alt+q")).toBe("Alt-Q");
    expect(normalizeMuxerKey("ctrl+x")).toBe("Ctrl-X");
    expect(normalizeMuxerKey("ctrl+s")).toBe("Ctrl-S");
    expect(normalizeMuxerKey("ctrl+end")).toBe("Ctrl-End");
    expect(normalizeMuxerKey("pageup")).toBe("PageUp");
    expect(normalizeMuxerKey("delete")).toBe("Delete");
  });
});

describe("sendMessage safety guards & terminal input verification", () => {
  it("refuses with no_input when modal covers prompt and draft with existing draft text, allowing explicit override", async () => {
    const tab = makeTab("t1");
    const muxer = new ScriptedMuxer([tab], {
      t1: "CONFIG MODAL OPEN",
    });

    const mockAgent: Agent = {
      id: "mock",
      name: "Mock",
      shell: " ",
      input: (s) => (s.includes("MODAL") ? null : s.includes("DRAFT:") ? "draft" : "empty"),
      typed: (s) => (s.includes("DRAFT:") ? s.split("DRAFT:")[1]!.trim() : ""),
      written: (s) => (s.includes("DRAFT:") ? s.split("DRAFT:")[1]!.trim() : ""),
    };

    const sleeps: number[] = [];
    const service = new ChatService(muxer, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      resolveAgent: () => ({ info: { id: "mock", name: "Mock" }, agent: mockAgent }),
    });

    // 1. Modal covers prompt -> 409 no_input
    let err: unknown = null;
    try {
      await service.sendMessage("t1", "Hello");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).status).toBe(409);
    expect((err as ChatServiceError).code).toBe("no_input");
    expect(muxer.inputs).toHaveLength(0);

    // 2. Existing draft -> 409 draft with draft payload
    muxer.screens["t1"] = "PROMPT DRAFT: unfinished thought";
    err = null;
    try {
      await service.sendMessage("t1", "New message");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).status).toBe(409);
    expect((err as ChatServiceError).code).toBe("draft");
    expect((err as ChatServiceError).draft).toBe("unfinished thought");
    expect(muxer.inputs).toHaveLength(0);

    // 3. Mismatched `over` string still refuses
    err = null;
    try {
      await service.sendMessage("t1", "New message", { over: "different text" });
    } catch (e) {
      err = e;
    }
    expect((err as ChatServiceError).code).toBe("draft");

    // 4. Matching `over` clears draft via Ctrl-U/Ctrl-K then sends
    muxer.onSendInput = (id, req, m) => {
      if (req.keys?.includes("Ctrl-U")) {
        m.screens[id] = "PROMPT EMPTY";
      }
    };
    const res = await service.sendMessage("t1", "New message", { over: "unfinished thought" });
    expect(res).toEqual({ ok: true });
    expect(muxer.inputs[0]?.req).toEqual({ keys: ["Ctrl-U", "Ctrl-K"] });
    expect(muxer.inputs[1]?.req).toEqual({ text: "New message", submit: true });
  });

  it("enforces mayRun / asWords for shell-prefixed messages (`!` and custom `signs`)", async () => {
    const tabUnsafe = makeTab("t-unsafe");
    const tabSafe = makeTab("t-safe");
    const muxer = new ScriptedMuxer([tabUnsafe, tabSafe], {
      "t-unsafe": "READY",
      "t-safe": "READY",
    });

    const unsafeAgent: Agent = { id: "unsafe", name: "Unsafe" }; // shell === undefined
    const safeAgent: Agent = {
      id: "safe",
      name: "Safe",
      shell: " ",
      signs: /^\s*[!$]/,
    };

    const service = new ChatService(muxer, {
      resolveAgent: (t) =>
        t.id === "t-unsafe"
          ? { info: { id: "unsafe", name: "Unsafe" }, agent: unsafeAgent }
          : { info: { id: "safe", name: "Safe" }, agent: safeAgent },
    });

    // Unsafe agent refuses `!rm -rf /`
    let err: unknown = null;
    try {
      await service.sendMessage("t-unsafe", "!ls -la");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).status).toBe(409);
    expect((err as ChatServiceError).code).toBe("command");
    expect(muxer.inputs).toHaveLength(0);

    // Safe agent escapes `!` and custom `$` via asWords
    await service.sendMessage("t-safe", "!ls -la");
    expect(muxer.inputs.at(-1)?.req).toEqual({ text: " !ls -la", submit: true });

    await service.sendMessage("t-safe", "$echo hi");
    expect(muxer.inputs.at(-1)?.req).toEqual({ text: " $echo hi", submit: true });
  });

  it("respects entersAfter delay, checks typed first, and falls back to agent.pasted when typed is null", async () => {
    const tab = makeTab("t1");
    const muxer = new ScriptedMuxer([tab], { t1: "EMPTY" });
    const sleeps: number[] = [];
    let pastedResult: boolean | undefined = false;
    let pastedCalls = 0;

    const agent: Agent = {
      id: "timed",
      name: "Timed",
      shell: "",
      entersAfter: 100,
      input: (s) => (s === "EMPTY" ? "empty" : s === "AMBIGUOUS" ? null : "draft"),
      typed: (s) => (s === "EMPTY" ? "" : s.startsWith("TYPED:") ? s.slice(6) : null),
      pasted: () => {
        pastedCalls++;
        return pastedResult;
      },
    };

    muxer.onSendInput = (id, req, m) => {
      if (req.text) m.screens[id] = "AMBIGUOUS";
    };

    const service = new ChatService(muxer, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      resolveAgent: () => ({ info: { id: "timed", name: "Timed" }, agent }),
    });

    // 1. When typed(afterScreen) is null (ambiguous) and pasted returns false -> Enter is withheld
    let err: unknown = null;
    try {
      await service.sendMessage("t1", "hello world");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).code).toBe("unclear");
    expect((err as ChatServiceError).noEnter).toBe(true);
    expect(sleeps).toContain(100);
    expect(pastedCalls).toBeGreaterThan(0);
    expect(muxer.inputs).toEqual([{ id: "t1", req: { text: "hello world" } }]);

    // 2. When typed(afterScreen) is null and pasted returns true -> pastes, waits 100ms, sends Enter
    muxer.screens["t1"] = "EMPTY";
    muxer.inputs = [];
    sleeps.length = 0;
    pastedCalls = 0;
    pastedResult = true;

    const res = await service.sendMessage("t1", "hello world");
    expect(res).toEqual({ ok: true });
    expect(sleeps).toContain(100);
    expect(pastedCalls).toBe(1);
    expect(muxer.inputs).toEqual([
      { id: "t1", req: { text: "hello world" } },
      { id: "t1", req: { keys: ["Enter"] } },
    ]);

    // 3. When typed(afterScreen) positively matches -> succeeds without letting pasted override to false
    muxer.screens["t1"] = "EMPTY";
    muxer.inputs = [];
    sleeps.length = 0;
    pastedCalls = 0;
    pastedResult = false;
    muxer.onSendInput = (id, req, m) => {
      if (req.text) m.screens[id] = `TYPED:${req.text}`;
    };

    const typedRes = await service.sendMessage("t1", "hello world");
    expect(typedRes).toEqual({ ok: true });
    expect(pastedCalls).toBe(0);
    expect(muxer.inputs).toEqual([
      { id: "t1", req: { text: "hello world" } },
      { id: "t1", req: { keys: ["Enter"] } },
    ]);

    // matchesPastedText handles paste summaries and normalized text
    expect(matchesPastedText("[paste #1 +12 lines]", "line1\nline2")).toBe(true);
    expect(matchesPastedText("completely different", "hello world")).toBe(false);
  });

  it("verifies real agy working-turn pastes via typed() with settle polling while preserving safety guards", async () => {
    const agy = agentOf("agy");
    expect(agy).toBeDefined();
    expect(agy?.typed).toBeDefined();
    expect(agy?.pasted).toBeDefined();

    const rule = "─".repeat(48);
    const makeAgyScreen = (headerLines: string[], promptLine: string, footer = "esc to cancel        Gemini 2.5 Pro") =>
      [...headerLines, rule, promptLine, rule, footer].join("\n");

    const beforeWorking = makeAgyScreen(["⠋ Running tests (10s)"], ">");
    const afterWorking = makeAgyScreen(
      ["⠙ Running tests (11s)", "  24 pass, 0 fail"],
      "> check the failing log",
    );

    // Confirm the real agy.pasted() returns false because lines above prompt changed while working,
    // whereas agy.typed() cleanly identifies the pasted prompt text.
    expect(agy!.pasted!(beforeWorking, afterWorking, "check the failing log")).toBe(false);
    expect(agy!.typed!(afterWorking)).toBe("check the failing log");

    const tab = makeTab("agy-1", {
      app: "agy",
      status: { state: "working" },
      foreground: { pid: 2001, name: "agy", argv: ["agy"], cwd: "/tmp/repo" },
    });
    const muxer = new ScriptedMuxer([tab], { "agy-1": beforeWorking });
    const sleeps: number[] = [];

    muxer.onSendInput = (id, req, m) => {
      if (req.text) m.screens[id] = afterWorking;
    };

    const service = new ChatService(muxer, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: agy! }),
    });

    // 1. Working turn with spinner/output changes above prompt -> succeeds via typed()
    const ok = await service.sendMessage("agy-1", "check the failing log");
    expect(ok).toEqual({ ok: true, queued: true });
    expect(muxer.inputs).toEqual([
      { id: "agy-1", req: { text: "check the failing log" } },
      { id: "agy-1", req: { keys: ["Enter"] } },
    ]);

    // 2. Delayed echo -> bounded settle polling succeeds once typed() shows the pasted text
    muxer.screens["agy-1"] = beforeWorking;
    muxer.inputs = [];
    sleeps.length = 0;
    let readsAfterPaste = 0;
    const origGetScreen = muxer.getScreen.bind(muxer);
    let pasted = false;
    let entered = false;
    muxer.onSendInput = (id, req) => {
      if (req.text) pasted = true;
      if (req.keys?.includes("Enter")) {
        entered = true;
        muxer.screens[id] = beforeWorking;
      }
    };
    muxer.getScreen = async (id: string) => {
      if (pasted && !entered) {
        readsAfterPaste++;
        if (readsAfterPaste >= 3) {
          muxer.screens[id] = afterWorking;
        }
      }
      return origGetScreen(id);
    };

    const settled = await service.sendMessage("agy-1", "check the failing log");
    expect(settled).toEqual({ ok: true, queued: true });
    expect(readsAfterPaste).toBe(3);
    expect(sleeps.filter((ms) => ms === 50)).toHaveLength(2);
    expect(muxer.inputs.at(-1)?.req).toEqual({ keys: ["Enter"] });

    // Restore getScreen for remaining cases
    muxer.getScreen = origGetScreen;

    // 3. Stopped-job ambiguous prompt (typed() returns null) -> falls back to agy.pasted()
    const beforeStoppedJob = [
      rule,
      "> previous stopped prompt",
      rule,
      ">",
      rule,
      "? for shortcuts      Gemini 2.5 Pro",
    ].join("\n");
    const afterStoppedJobValid = [
      rule,
      "> previous stopped prompt",
      rule,
      "> resume task",
      rule,
      "                     Gemini 2.5 Pro",
    ].join("\n");
    const afterStoppedJobBad = [
      rule,
      "> previous stopped prompt (mutated)",
      rule,
      "> resume task",
      rule,
      "                     Gemini 2.5 Pro",
    ].join("\n");

    expect(agy!.typed!(afterStoppedJobValid)).toBeNull();
    expect(agy!.pasted!(beforeStoppedJob, afterStoppedJobValid, "resume task")).toBe(true);
    expect(agy!.typed!(afterStoppedJobBad)).toBeNull();
    expect(agy!.pasted!(beforeStoppedJob, afterStoppedJobBad, "resume task")).toBe(false);

    // 3a. Valid stopped-job paste -> succeeds via pasted() === true
    muxer.screens["agy-1"] = beforeStoppedJob;
    muxer.inputs = [];
    muxer.onSendInput = (id, req, m) => {
      if (req.text) m.screens[id] = afterStoppedJobValid;
    };
    expect(await service.sendMessage("agy-1", "resume task")).toEqual({ ok: true });
    expect(muxer.inputs.at(-1)?.req).toEqual({ keys: ["Enter"] });

    // 3b. Invalid stopped-job paste -> withholds Enter via pasted() === false
    muxer.screens["agy-1"] = beforeStoppedJob;
    muxer.inputs = [];
    muxer.onSendInput = (id, req, m) => {
      if (req.text) m.screens[id] = afterStoppedJobBad;
    };
    let stoppedErr: unknown = null;
    try {
      await service.sendMessage("agy-1", "resume task");
    } catch (e) {
      stoppedErr = e;
    }
    expect(stoppedErr).toBeInstanceOf(ChatServiceError);
    expect((stoppedErr as ChatServiceError).status).toBe(409);
    expect((stoppedErr as ChatServiceError).noEnter).toBe(true);
    expect(muxer.inputs).toEqual([{ id: "agy-1", req: { text: "resume task" } }]);

    // 4. Mismatched/corrupted prompt text after settle retries -> withholds Enter
    const afterCorrupted = makeAgyScreen(
      ["⠙ Running tests (11s)"],
      "> totally different text",
    );
    muxer.screens["agy-1"] = beforeWorking;
    muxer.inputs = [];
    muxer.onSendInput = (id, req, m) => {
      if (req.text) m.screens[id] = afterCorrupted;
    };
    let mismatchErr: unknown = null;
    try {
      await service.sendMessage("agy-1", "check the failing log");
    } catch (e) {
      mismatchErr = e;
    }
    expect(mismatchErr).toBeInstanceOf(ChatServiceError);
    expect((mismatchErr as ChatServiceError).status).toBe(409);
    expect((mismatchErr as ChatServiceError).noEnter).toBe(true);
    expect(muxer.inputs).toEqual([{ id: "agy-1", req: { text: "check the failing log" } }]);

    // 5. Prompt disappeared (modal replaced prompt) -> withholds Enter
    const modalScreen = "PERMISSION MODAL\nPress 1 to allow";
    const modalAgent: Agent = {
      id: "modal-check",
      name: "ModalCheck",
      shell: "",
      entersAfter: 10,
      input: (s) => (s === "EMPTY" ? "empty" : null),
      typed: (s) => (s === "EMPTY" ? "" : null),
    };
    const modalMuxer = new ScriptedMuxer([tab], { "agy-1": "EMPTY" });
    modalMuxer.onSendInput = (id, req, m) => {
      if (req.text) m.screens[id] = modalScreen;
    };
    const modalService = new ChatService(modalMuxer, {
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "modal-check", name: "ModalCheck" }, agent: modalAgent }),
    });
    let disappearedErr: unknown = null;
    try {
      await modalService.sendMessage("agy-1", "hello");
    } catch (e) {
      disappearedErr = e;
    }
    expect(disappearedErr).toBeInstanceOf(ChatServiceError);
    expect((disappearedErr as ChatServiceError).status).toBe(409);
    expect((disappearedErr as ChatServiceError).noEnter).toBe(true);
    expect(modalMuxer.inputs).toEqual([{ id: "agy-1", req: { text: "hello" } }]);
  });

  it("uses single-phase sendInput on hc muxer for agy without post-paste verification or duplicate Enter", async () => {
    const agy = agentOf("agy");
    expect(agy).toBeDefined();
    expect(agy?.pasted).toBeDefined();
    expect(agy?.typed).toBeDefined();

    const rule = "─".repeat(48);
    const makeAgyScreen = (headerLines: string[], promptLine: string) =>
      [...headerLines, rule, promptLine, rule, "? for shortcuts      Gemini 2.5 Pro"].join("\n");

    const emptyPromptScreen = makeAgyScreen(["Ready"], ">");
    const submittedEmptyScreen = makeAgyScreen(["⠋ Thinking (1s)"], ">");

    for (const muxerLabel of ["hc", " HC "]) {
      const tab = makeTab("agy-hc", {
        app: "agy",
        status: { state: "idle" },
        foreground: { pid: 2002, name: "agy", argv: ["agy"], cwd: "/tmp/repo" },
      });
      const muxer = new ScriptedMuxer([tab], { "agy-hc": emptyPromptScreen }, muxerLabel);
      const sleeps: number[] = [];
      let screenReads = 0;
      const origGetScreen = muxer.getScreen.bind(muxer);
      muxer.getScreen = async (id: string) => {
        screenReads++;
        return origGetScreen(id);
      };
      // Simulate hc terminal.send immediately submitting the message and clearing the prompt to ">"
      muxer.onSendInput = (id, req, m) => {
        if (req.text) m.screens[id] = submittedEmptyScreen;
      };

      const service = new ChatService(muxer, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: agy! }),
      });

      const res = await service.sendMessage("agy-hc", "ship the fix");
      expect(res).toEqual({ ok: true });
      expect(muxer.inputs).toEqual([{ id: "agy-hc", req: { text: "ship the fix", submit: true } }]);
      expect(screenReads).toBe(1);
      expect(sleeps).toHaveLength(0);
    }

    // Also verifies hc skips two-phase for entersAfter / queueKey / writesDown while keeping hasRow canonicalization
    const customTab = makeTab("hc-cmd", { status: { state: "working" } });
    const customMuxer = new ScriptedMuxer([customTab], { "hc-cmd": "EMPTY" }, "hc");
    const customSleeps: number[] = [];
    const customAgent: Agent = {
      id: "hc-custom",
      name: "HCCustom",
      shell: " ",
      entersAfter: 100,
      queueKey: "tab",
      writesDown: true,
      input: (s) => (s === "EMPTY" ? "empty" : "draft"),
      typed: () => "",
      pasted: () => false,
      hasRow: async (name) => (name === "deploy" ? "/skill:deploy" : "own"),
      takes: () => 1,
    };
    const customService = new ChatService(customMuxer, {
      sleep: async (ms) => {
        customSleeps.push(ms);
      },
      resolveAgent: () => ({ info: { id: "hc-custom", name: "HCCustom" }, agent: customAgent }),
    });

    const cmdRes = await customService.sendMessage("hc-cmd", "/deploy");
    expect(cmdRes).toEqual({ ok: true });
    expect(customMuxer.inputs).toEqual([
      { id: "hc-cmd", req: { text: "/skill:deploy", submit: true } },
    ]);
    expect(customSleeps).toHaveLength(0);
  });

  it("still enforces pre-send safety guards (conversation, no_input, draft, shell escaping) on hc muxer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-hc-guards-"));
    cleanupDirs.push(dir);
    const activeRecord = join(dir, "conv-active.jsonl");

    const tabSafe = makeTab("hc-safe");
    const tabUnsafe = makeTab("hc-unsafe");
    const muxer = new ScriptedMuxer(
      [tabSafe, tabUnsafe],
      { "hc-safe": "MODAL", "hc-unsafe": "READY" },
      "hc",
    );

    const safeAgent: Agent = {
      id: "hc-safe-agent",
      name: "HCSafe",
      shell: " ",
      signs: /^\s*[!$]/,
      input: (s) => (s.includes("MODAL") ? null : s.includes("DRAFT:") ? "draft" : "empty"),
      typed: (s) => (s.includes("DRAFT:") ? s.split("DRAFT:")[1]!.trim() : ""),
      written: (s) => (s.includes("DRAFT:") ? s.split("DRAFT:")[1]!.trim() : ""),
      pasted: () => false,
      records: {
        of: async () => [activeRecord],
        own: async () => activeRecord,
        read: async () => ({ entries: [], shown: [], before: null, after: "0" }),
        detail: async () => null,
        mark: async () => "1",
        about: async () => null,
      },
    };
    const unsafeAgent: Agent = { id: "hc-unsafe-agent", name: "HCUnsafe" };

    const service = new ChatService(muxer, {
      sleep: async () => {},
      resolveAgent: (t) =>
        t.id === "hc-unsafe"
          ? { info: { id: "hc-unsafe-agent", name: "HCUnsafe" }, agent: unsafeAgent }
          : { info: { id: "hc-safe-agent", name: "HCSafe" }, agent: safeAgent },
    });

    // 1. Conversation mismatch -> 409 conversation
    let err: unknown = null;
    try {
      await service.sendMessage("hc-safe", "hello", { conversation: "conv-stale.jsonl" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).status).toBe(409);
    expect((err as ChatServiceError).code).toBe("conversation");
    expect(muxer.inputs).toHaveLength(0);

    // 2. Modal covering prompt -> 409 no_input
    err = null;
    try {
      await service.sendMessage("hc-safe", "hello");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).status).toBe(409);
    expect((err as ChatServiceError).code).toBe("no_input");
    expect(muxer.inputs).toHaveLength(0);

    // 3. Existing draft -> 409 draft
    muxer.screens["hc-safe"] = "DRAFT: keep me";
    err = null;
    try {
      await service.sendMessage("hc-safe", "hello");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).status).toBe(409);
    expect((err as ChatServiceError).code).toBe("draft");
    expect((err as ChatServiceError).draft).toBe("keep me");
    expect(muxer.inputs).toHaveLength(0);

    // 4. Unsafe shell prefix -> 409 command
    err = null;
    try {
      await service.sendMessage("hc-unsafe", "!rm -rf /");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).status).toBe(409);
    expect((err as ChatServiceError).code).toBe("command");
    expect(muxer.inputs).toHaveLength(0);

    // 5. Safe shell escaping -> single-phase send with escaped text and submit: true
    muxer.screens["hc-safe"] = "EMPTY";
    const ok = await service.sendMessage("hc-safe", "!ls -la", {
      conversation: "conv-active.jsonl",
    });
    expect(ok).toEqual({ ok: true });
    expect(muxer.inputs).toEqual([{ id: "hc-safe", req: { text: " !ls -la", submit: true } }]);
  });

  it("preserves two-phase paste verification and Enter submit on tmux and rex muxers", async () => {
    const agy = agentOf("agy");
    expect(agy).toBeDefined();

    const rule = "─".repeat(48);
    const makeAgyScreen = (headerLines: string[], promptLine: string) =>
      [...headerLines, rule, promptLine, rule, "? for shortcuts      Gemini 2.5 Pro"].join("\n");

    const beforeScreen = makeAgyScreen(["Ready"], ">");
    const afterMatched = makeAgyScreen(["Ready"], "> verify two-phase");
    const afterEmpty = makeAgyScreen(["Ready"], ">");

    for (const muxerName of ["tmux", "rex"]) {
      const tab = makeTab(`agy-${muxerName}`, {
        app: "agy",
        status: { state: "idle" },
        foreground: { pid: 2003, name: "agy", argv: ["agy"], cwd: "/tmp/repo" },
      });

      // 1. Matching paste -> two-phase: paste without submit, then send Enter
      const okMuxer = new ScriptedMuxer([tab], { [tab.id]: beforeScreen }, muxerName);
      okMuxer.onSendInput = (id, req, m) => {
        if (req.text) m.screens[id] = afterMatched;
      };
      const okService = new ChatService(okMuxer, {
        sleep: async () => {},
        resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: agy! }),
      });

      const okRes = await okService.sendMessage(tab.id, "verify two-phase");
      expect(okRes).toEqual({ ok: true });
      expect(okMuxer.inputs).toEqual([
        { id: tab.id, req: { text: "verify two-phase" } },
        { id: tab.id, req: { keys: ["Enter"] } },
      ]);

      // 2. Empty/mismatched afterScreen (after screen changed) -> 409 and Enter withheld
      const failMuxer = new ScriptedMuxer([tab], { [tab.id]: beforeScreen }, muxerName);
      failMuxer.onSendInput = (id, req, m) => {
        if (req.text) m.screens[id] = makeAgyScreen(["Changed line"], ">");
      };
      const failService = new ChatService(failMuxer, {
        sleep: async () => {},
        resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: agy! }),
      });

      let err: unknown = null;
      try {
        await failService.sendMessage(tab.id, "verify two-phase");
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ChatServiceError);
      expect((err as ChatServiceError).status).toBe(409);
      expect((err as ChatServiceError).noEnter).toBe(true);
      expect(failMuxer.inputs).toEqual([{ id: tab.id, req: { text: "verify two-phase" } }]);

      // Keep afterEmpty referenced cleanly: unchanged prompt still withholds when pasted() returns false
      expect(agy!.typed!(afterEmpty)).toBe("");
    }
  });

  it("handles slash command completion safety (hasRow, takes, writesDown, opensList: anywhere) and @skill picks", async () => {
    const tab = makeTab("t1");
    const muxer = new ScriptedMuxer([tab], { t1: "EMPTY" });
    let listOpen = false;
    let pickStep = 0;

    const agent: Agent = {
      id: "cmd-agent",
      name: "CmdAgent",
      shell: "",
      opensList: "anywhere",
      writesDown: true,
      input: (s) => (s === "EMPTY" ? "empty" : "draft"),
      typed: (s) => (s.startsWith("TYPED:") ? s.slice(6) : ""),
      hasRow: async (name) => {
        if (name === "deploy") return "/skill:deploy";
        if (name === "wrong") return "none";
        return "own";
      },
      takes: (s, name) => {
        if (!listOpen) return null;
        if (name === "wrong") return 0;
        return 1;
      },
      commands: async () => [{ name: "my-skill", about: "My skill", sign: "@" }],
      picks: (s, name) => {
        if (!s.includes(`@${name}`)) return null;
        if (pickStep === 0) return { at: "0", key: "down" };
        if (pickStep === 1) return { at: "1", key: "tab", last: true };
        return "taken";
      },
    };

    muxer.onSendInput = (id, req, m) => {
      if (req.text) {
        m.screens[id] = `TYPED:${req.text}`;
        if (req.text.trimStart().startsWith("/") || req.text.includes("/foo")) {
          listOpen = true;
        }
      }
      if (req.keys?.includes("Escape") || req.text === " ") {
        listOpen = false;
      }
      if (req.keys?.includes("Enter")) {
        if (listOpen) {
          listOpen = false;
        } else {
          m.screens[id] = "EMPTY";
        }
      }
      if (req.keys?.includes("Down")) pickStep = 1;
      if (req.keys?.includes("Tab")) pickStep = 2;
    };

    const service = new ChatService(muxer, {
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "cmd-agent", name: "CmdAgent" }, agent }),
    });

    // 1. hasRow rewrites /deploy -> /skill:deploy, writesDown sends double Enter
    await service.sendMessage("t1", "/deploy");
    expect(muxer.inputs[0]?.req).toEqual({ text: "/skill:deploy" });
    expect(muxer.inputs.filter((i) => i.req.keys?.includes("Enter"))).toHaveLength(2);

    // 2. opensList: "anywhere" dismisses accidental list on trailing /foo before Enter
    muxer.screens["t1"] = "EMPTY";
    muxer.inputs = [];
    listOpen = false;
    await service.sendMessage("t1", "check /foo");
    expect(muxer.inputs.map((i) => i.req)).toEqual([
      { text: "check /foo" },
      { keys: ["Escape"] },
      { keys: ["Enter"] },
    ]);

    // 3. @skill picks navigates Down -> Tab -> Enter
    muxer.screens["t1"] = "EMPTY";
    muxer.inputs = [];
    listOpen = false;
    pickStep = 0;
    await service.sendMessage("t1", "use @my-skill");
    expect(muxer.inputs.map((i) => i.req)).toEqual([
      { text: "use @my-skill" },
      { keys: ["Down"] },
      { keys: ["Tab"] },
      { keys: ["Enter"] },
    ]);
  });

  it("enforces optional conversation assertion (409) on /send, /action, /model, and /now", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-conv-check-"));
    cleanupDirs.push(dir);
    const activeRecord = join(dir, "conv-actual.jsonl");

    const tab = makeTab("t1", { status: { state: "idle" } });
    const muxer = new ScriptedMuxer([tab], { t1: "EMPTY" });
    const agent: Agent = {
      id: "mock",
      name: "Mock",
      shell: " ",
      input: () => "empty",
      typed: () => "",
      readsNow: () => "ctrl+x ctrl+s",
      models: {
        list: async () => [{ id: "m1", name: "M1", efforts: ["high"], usual: "high" }],
        change: () => ({ words: "/model m1", done: /M1/ }),
      },
      records: {
        of: async () => [activeRecord],
        own: async () => activeRecord,
        read: async () => ({ entries: [], shown: [], before: null, after: "0" }),
        detail: async () => null,
        mark: async () => "1",
        about: async () => null,
      },
    };

    const service = new ChatService(muxer, {
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "mock", name: "Mock" }, agent }),
    });
    const srv = startServer({ port: 0, service });

    try {
      for (const [path, body] of [
        ["/api/panes/t1/send", { text: "hi", conversation: "conv-stale.jsonl" }],
        ["/api/panes/t1/action", { interrupt: true, conversation: "conv-stale.jsonl" }],
        ["/api/panes/t1/model", { model: "m1", conversation: "conv-stale.jsonl" }],
        ["/api/panes/t1/now", { conversation: "conv-stale.jsonl" }],
      ] as const) {
        const res = await fetch(`${srv.url}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(409);
        const payload = (await res.json()) as { code?: string };
        expect(payload.code).toBe("conversation");
      }

      // Matching conversation succeeds on /send
      const okRes = await fetch(`${srv.url}/api/panes/t1/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hi", conversation: "conv-actual.jsonl" }),
      });
      expect(okRes.status).toBe(200);
    } finally {
      srv.stop();
    }
  });
});

describe("working-turn message queueing & POST /api/panes/:id/now", () => {
  it("surfaces queue, queued_count, clears, now on ChatResponse, sends queueKey while working (respecting queuesWords & replyTo), and executes /now", async () => {
    const recordPath = "/tmp/queue-conv.jsonl";
    const tab = makeTab("t1", { status: { state: "working" } });
    const muxer = new ScriptedMuxer([tab], {
      t1: "RUNNING_BASH\nQueued · ctrl+enter to send now",
    });

    const work = new Work(true, false);
    work.take({ type: "call", call: "c1", name: "Bash", input: { command: "bun test" }, at: 1000 });
    work.take({ type: "queued", text: "/clear", at: 1001 });
    work.take({ type: "queued", text: "then fix lint", at: 1002 });

    let replyPrompt: string | null = null;
    let allowReadNow = true;

    const agent: Agent = {
      id: "q-agent",
      name: "QueueAgent",
      shell: " ",
      input: () => "empty",
      typed: () => "",
      queueKey: "tab",
      queuesWords: true,
      queued: () => 2,
      clears: (words) => /^\/clear\b/.test(words),
      readsNow: (screen, calls) =>
        allowReadNow && calls.includes("Bash") && screen.includes("Queued")
          ? "ctrl+x ctrl+s"
          : null,
      replyTo: () => replyPrompt,
      asides: () => (replyPrompt ? 1 : 0),
      records: {
        of: async () => [recordPath],
        own: async () => recordPath,
        read: async () => ({ entries: [], shown: [], before: null, after: "0" }),
        work: async () => work,
        detail: async () => null,
        mark: async () => "m1",
        about: async () => null,
      },
    };

    const service = new ChatService(muxer, {
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "q-agent", name: "QueueAgent" }, agent }),
    });
    const srv = startServer({ port: 0, service });

    try {
      const chat = await service.getPaneChat("t1");
      expect(chat.queue).toEqual(["/clear", "then fix lint"]);
      expect(chat.queued_count).toBe(2);
      expect(chat.waits).toBe(true);
      expect(chat.clears).toBe(true);
      expect(chat.now).toBe(true);

      // 1. Follow-up message while working uses queueKey ("Tab")
      const queuedRes = await service.sendMessage("t1", "follow up note");
      expect(queuedRes).toEqual({ ok: true, queued: true });
      expect(muxer.inputs.slice(-2).map((i) => i.req)).toEqual([
        { text: "follow up note" },
        { keys: ["Tab"] },
      ]);

      // 2. Slash command while working with `queuesWords: true` still uses Enter
      muxer.inputs = [];
      const cmdRes = await service.sendMessage("t1", "/status");
      expect(cmdRes).toEqual({ ok: true });
      expect(muxer.inputs.at(-1)?.req).toEqual({ text: "/status", submit: true });

      // 3. When `replyTo` is active, reply goes directly with Enter (not queued)
      replyPrompt = "Which port should I bind?";
      const chatWithReply = await service.getPaneChat("t1");
      expect(chatWithReply.reply_to).toBe("Which port should I bind?");
      expect(chatWithReply.asides).toBe(1);
      muxer.inputs = [];
      const directRes = await service.sendMessage("t1", "Use port 8080");
      expect(directRes).toEqual({ ok: true });
      expect(muxer.inputs.at(-1)?.req).toEqual({ text: "Use port 8080", submit: true });
      replyPrompt = null;

      // 4. POST /api/panes/:id/now triggers readsNow keys ["Ctrl-X", "Ctrl-S"]
      muxer.inputs = [];
      const nowRes = await fetch(`${srv.url}/api/panes/t1/now`, { method: "POST" });
      expect(nowRes.status).toBe(200);
      expect(await nowRes.json()).toEqual({ ok: true, triggered: true });
      expect(muxer.inputs.at(-1)?.req).toEqual({ keys: ["Ctrl-X", "Ctrl-S"] });

      // 5. When readsNow returns null while messages are still queued -> 409 no_queue
      allowReadNow = false;
      const blockedNow = await fetch(`${srv.url}/api/panes/t1/now`, { method: "POST" });
      expect(blockedNow.status).toBe(409);
      expect(((await blockedNow.json()) as { code?: string }).code).toBe("no_queue");
    } finally {
      srv.stop();
    }
  });
});

describe("Question / Approval card parity", () => {
  it("hydrates truncated questions via asksIn & records.detail, renders Markdown plans, supports multi-select, back, skip, shows, away, asksMore, and UNREADABLE keys", async () => {
    const recordPath = "/tmp/q-conv.jsonl";
    const tab = makeTab("t1", { status: { state: "blocked" } });
    const muxer = new ScriptedMuxer([tab], { t1: "QUESTION_MULTI" });

    let currentAsked: Asked | null = {
      text: "Which checks should run…",
      about: null,
      topic: "Checks",
      place: "1/2",
      many: true,
      write: true,
      optional: true,
      back: "left",
      left: 90,
      cut: true,
      options: [
        { id: "1", label: "Unit…", detail: null },
        { id: "2", label: "E2E…", detail: null },
      ],
    };

    const recordedChoices: Array<{ options: string[]; text: string | null; many?: boolean }> = [];
    let asksMorePrompt = false;

    const agent: Agent = {
      id: "q-full",
      name: "FullQ",
      question: () => currentAsked,
      press: (_screen, choice) => {
        recordedChoices.push({
          options: [...choice.options],
          text: choice.text,
          ...(choice.many ? { many: choice.many } : {}),
        });
        if (choice.options[0] === "show-opt") {
          return { at: "show", key: "right", last: true, shows: true };
        }
        if (choice.options[0] === "reject-opt") {
          asksMorePrompt = true;
          return { at: "rej", key: "2", last: true };
        }
        return { at: "done", key: "enter", last: true };
      },
      asksMore: (_screen, label) => (asksMorePrompt && label === "Reject" ? "enter" : undefined),
      records: {
        of: async () => [recordPath],
        own: async () => recordPath,
        read: async () => ({
          entries: [
            {
              type: "tool",
              id: "call-ask",
              at: 1000,
              name: "AskUserQuestion",
              summary: "Checks",
              ok: null,
              detail: true,
            },
            {
              type: "tool",
              id: "call-plan",
              at: 1001,
              name: "ExitPlanMode",
              summary: "Plan",
              ok: null,
              detail: true,
            },
          ],
          shown: [],
          before: null,
          after: "2",
        }),
        detail: async (_rec, entryId) => {
          if (entryId === "call-ask") {
            return {
              given: {
                questions: [
                  {
                    id: "q1",
                    header: "Checks",
                    question: "Which checks should run before opening the PR?",
                    multiSelect: true,
                    options: [
                      { label: "Unit tests", description: "Run bun test across all suites" },
                      { label: "E2E visual QA", description: "Capture Playwright screenshots" },
                    ],
                  },
                ],
              },
              answer: null,
            };
          }
          if (entryId === "call-plan") {
            return {
              given: { plan: "# Rollout Plan\n\n- Step 1\n- Step 2" },
              answer: null,
            };
          }
          return null;
        },
        mark: async () => "m1",
        about: async () => null,
      },
    };

    const fixedNow = 1_700_000_000_000;
    const service = new ChatService(muxer, {
      now: () => new Date(fixedNow),
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "q-full", name: "FullQ" }, agent }),
    });

    // 1. Hydrated multi-select question with countdown & back & optional
    const chat1 = await service.getPaneChat("t1");
    expect(chat1.question?.text).toBe("Which checks should run before opening the PR?");
    expect(chat1.question?.options.map((o) => o.label)).toEqual(["Unit tests", "E2E visual QA"]);
    expect(chat1.question?.options[0]?.detail).toBe("Run bun test across all suites");
    expect(chat1.question?.many).toBe(true);
    expect(chat1.question?.optional).toBe(true);
    expect(chat1.question?.back).toBe("left");
    expect(chat1.question?.ends).toBe(fixedNow + 90_000);

    // Multi-select submission
    await service.sendAction("t1", { options: ["1", "2"], answer_text: "fast mode" });
    expect(recordedChoices.at(-1)).toEqual({
      options: ["1", "2"],
      text: "fast mode",
      many: true,
    });

    // Back action sends asked.back key ("Left")
    muxer.inputs = [];
    await service.sendAction("t1", { back: true });
    expect(muxer.inputs.at(-1)?.req).toEqual({ keys: ["Left"] });

    // Skip optional question
    await service.sendAction("t1", { skip: true });
    expect(recordedChoices.at(-1)).toEqual({ options: [], text: null, many: true });

    // 2. Markdown plan hydration (`asked.plan`)
    currentAsked = {
      text: "Ready to code?",
      about: "truncated plan…",
      plan: true,
      cut: true,
      many: false,
      write: true,
      options: [{ id: "1", label: "Approve", detail: null }],
    };
    const chatPlan = await service.getPaneChat("t1");
    expect(chatPlan.question?.plan).toBe(true);
    expect(chatPlan.question?.about).toBe("# Rollout Plan\n\n- Step 1\n- Step 2");

    // 3. Two-stage `press.shows`, `under` + `away` option refusal, and `asksMore` confirmation
    currentAsked = {
      text: "Permission required",
      about: "rm -rf build",
      many: false,
      write: false,
      options: [
        { id: "show-opt", label: "Always allow", detail: null },
        { id: "away-opt", label: "Allow all", detail: null },
        { id: "reject-opt", label: "Reject", detail: null },
      ],
      under: {
        "away-opt": `Allows everything${MORE}`,
      },
    };
    const chatUnder = await service.getPaneChat("t1");
    expect(chatUnder.question?.options.find((o) => o.id === "show-opt")?.shows).toBe(true);
    const awayOpt = chatUnder.question?.options.find((o) => o.label === "Allow all");
    expect(awayOpt?.away).toBe(true);

    // Clicking `shows` returns `{ ok: true, shows: true }` without confirming
    const showRes = await service.sendAction("t1", { option_id: "show-opt" });
    expect(showRes).toEqual({ ok: true, shows: true });

    // Clicking `away` option is refused with 409
    let awayErr: unknown = null;
    try {
      await service.sendAction("t1", { option_id: awayOpt!.id });
    } catch (e) {
      awayErr = e;
    }
    expect(awayErr).toBeInstanceOf(ChatServiceError);
    expect((awayErr as ChatServiceError).status).toBe(409);

    // Clicking Reject triggers `asksMore` confirmation Enter
    muxer.inputs = [];
    asksMorePrompt = false;
    await service.sendAction("t1", { option_id: "reject-opt" });
    expect(muxer.inputs.map((i) => i.req)).toEqual([{ text: "2" }, { keys: ["Enter"] }]);

    // 4. UNREADABLE fallback dialog + screen_key
    currentAsked = UNREADABLE;
    muxer.screens["t1"] = "Some custom TUI modal\n[1] Yes  [2] No";
    const chatUnreadable = await service.getPaneChat("t1");
    expect(chatUnreadable.question?.unreadable).toBe(true);
    expect(chatUnreadable.question?.screen_snippet).toContain("[1] Yes  [2] No");
    expect(chatUnreadable.question?.keys).toEqual([...KEYS]);

    muxer.inputs = [];
    await service.sendAction("t1", { screen_key: "1" });
    await service.sendAction("t1", { screen_key: "down" });
    expect(muxer.inputs.map((i) => i.req)).toEqual([{ text: "1" }, { keys: ["Down"] }]);

    let badScreenKeyErr: unknown = null;
    try {
      await service.sendAction("t1", { screen_key: "ctrl+z" });
    } catch (e) {
      badScreenKeyErr = e;
    }
    expect((badScreenKeyErr as ChatServiceError).status).toBe(400);
  });

  it("emits unreadable PendingQuestion fallback when tab is blocked on an unrecognized modal covering input", async () => {
    const trustScreen = [
      "\x1b[1mAccessing workspace:\x1b[0m",
      "",
      "  /home/dev/new-project",
      "",
      "Trust this folder?",
      "  > Yes, I trust this folder",
      "    No, exit",
      "",
      "\x1b[2m↑/↓ navigate · enter confirm\x1b[0m",
    ].join("\n");

    const recordPath = "/tmp/blocked-unreadable.jsonl";
    let tabStatus: { state: string; msg?: string } = {
      state: "blocked",
      msg: "Trust this folder?",
    };
    let questionResult: Asked | null | false = null;
    let inputResult: "empty" | "draft" | null = null;
    let hasRecord = false;

    const makeDynamicTab = () =>
      makeTab("t-trust", {
        app: "agy",
        title: "agy",
        status: tabStatus,
      });

    const muxer = new ScriptedMuxer([makeDynamicTab()], { "t-trust": trustScreen });
    const origListTabs = muxer.listTabs.bind(muxer);
    muxer.listTabs = async () => {
      const res = await origListTabs();
      return { ...res, tabs: [makeDynamicTab()] };
    };

    const agent: Agent = {
      id: "agy",
      name: "Antigravity",
      input: () => inputResult,
      typed: () => (inputResult === null ? null : ""),
      question: () => questionResult,
      records: {
        of: async () => (hasRecord ? [recordPath] : []),
        own: async () => (hasRecord ? recordPath : undefined),
        read: async () => ({
          entries: [{ type: "user", id: "u1", at: 1000, text: "hi", files: [] }],
          shown: ["hi"],
          before: null,
          after: "end-1",
        }),
        detail: async () => null,
        mark: async () => "m1",
        about: async () => null,
      },
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent }),
      sleep: async () => {},
    });

    // 1. Blocked + question === null + input === null + non-empty screen -> unreadable PendingQuestion (#readQuestion path)
    const freshChat = await service.getPaneChat("t-trust");
    expect(freshChat.pane.status).toBe("blocked");
    expect(freshChat.question).not.toBeNull();
    expect(freshChat.question?.unreadable).toBe(true);
    expect(freshChat.question?.topic).toBe("Trust this folder?");
    expect(freshChat.question?.screen_snippet).toContain("Trust this folder?");
    expect(freshChat.question?.screen_snippet).not.toContain("\x1b[");
    expect(freshChat.question?.keys).toEqual([...KEYS]);

    // 2. Also works on hydrated transcript path (#readAndHydrateQuestion) and pollPaneState
    hasRecord = true;
    const recordChat = await service.getPaneChat("t-trust");
    expect(recordChat.question?.unreadable).toBe(true);
    expect(recordChat.question?.topic).toBe("Trust this folder?");
    const polled = await service.pollPaneState("t-trust", {
      recordPath,
      after: "end-1",
      mark: "m1",
    });
    expect(polled.chat.question?.unreadable).toBe(true);
    expect(polled.chat.question?.topic).toBe("Trust this folder?");

    // 3. Fallback topic defaults to "Terminal dialog" when tab.status.msg is omitted
    tabStatus = { state: "blocked" };
    const noMsgChat = await service.getPaneChat("t-trust");
    expect(noMsgChat.question?.unreadable).toBe(true);
    expect(noMsgChat.question?.topic).toBe("Terminal dialog");

    // 4. Explicit `question(screen) === false` must NOT trigger unreadable fallback
    tabStatus = { state: "blocked", msg: "Trust this folder?" };
    questionResult = false;
    const falseChat = await service.getPaneChat("t-trust");
    expect(falseChat.question).toBeNull();

    // 5. Visible prompt (`input !== null`) must NOT trigger unreadable fallback
    questionResult = null;
    inputResult = "empty";
    const visibleInputChat = await service.getPaneChat("t-trust");
    expect(visibleInputChat.question).toBeNull();

    // 6. Non-blocked tab status must NOT trigger unreadable fallback
    inputResult = null;
    tabStatus = { state: "working", msg: "Thinking" };
    const workingChat = await service.getPaneChat("t-trust");
    expect(workingChat.question).toBeNull();

    // 7. Empty / ANSI-only screen must NOT trigger unreadable fallback
    tabStatus = { state: "blocked", msg: "Trust this folder?" };
    muxer.screens["t-trust"] = "\x1b[0m   \n  ";
    const emptyScreenChat = await service.getPaneChat("t-trust");
    expect(emptyScreenChat.question).toBeNull();

    // 8. Real `agy` agent parses lowercased agy 1.6.7 hints and returns UNREADABLE for non-standard trust layout
    muxer.screens["t-trust"] = trustScreen;
    const { agentOf } = await import("../vendor/ovis/packages/agents/index.ts");
    const realAgy = agentOf("agy")!;
    expect(realAgy.question!(trustScreen)).toEqual(UNREADABLE);
    expect(realAgy.input!(trustScreen)).toBeNull();
    const realAgyService = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });
    const realAgyChat = await realAgyService.getPaneChat("t-trust");
    expect(realAgyChat.pane.status).toBe("blocked");
    expect(realAgyChat.question?.unreadable).toBe(true);
    expect(realAgyChat.question?.topic).toBe("Trust this folder?");
    expect(realAgyChat.question?.screen_snippet).toContain("Yes, I trust this folder");
    muxer.inputs = [];
    await realAgyService.sendAction("t-trust", { screen_key: "enter" });
    expect(muxer.inputs.map((i) => i.req)).toEqual([{ keys: ["Enter"] }]);
  });
});

describe("Interrupt & status/title parity", () => {
  it("handles agent.turn(screen).open overlay absorption and agent.forgets double-stop window", async () => {
    const tabOpen = makeTab("t-open", { status: { state: "working" } });
    const tabForgets = makeTab("t-forgets", { status: { state: "working" } });
    const muxer = new ScriptedMuxer([tabOpen, tabForgets], {
      "t-open": "OVERLAY_OPEN",
      "t-forgets": "WORKING",
    });

    const sleeps: number[] = [];
    let nowMs = 10_000;

    const openAgent: Agent = {
      id: "open-agent",
      name: "OpenAgent",
      turn: (s) =>
        s === "OVERLAY_OPEN"
          ? { seconds: 12, stops: 0, open: true }
          : { seconds: 12, stops: 0, open: false },
    };

    const forgetsAgent: Agent = {
      id: "forgets-agent",
      name: "ForgetsAgent",
      stop: () => "esc esc",
      forgets: 5_000,
    };

    muxer.onSendInput = (id, req, m) => {
      if (id === "t-open" && req.keys?.includes("Escape")) {
        m.screens[id] = "WORKING_CLEAN";
      }
    };

    const service = new ChatService(muxer, {
      now: () => new Date(nowMs),
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
      resolveAgent: (t) =>
        t.id === "t-open"
          ? { info: { id: "open-agent", name: "OpenAgent" }, agent: openAgent }
          : { info: { id: "forgets-agent", name: "ForgetsAgent" }, agent: forgetsAgent },
    });

    // turn.open sends first Escape to dismiss overlay, then second Escape to interrupt
    await service.sendAction("t-open", { interrupt: true });
    expect(muxer.inputs.map((i) => i.req)).toEqual([
      { keys: ["Escape"] },
      { keys: ["Escape"] },
    ]);

    // forgets: first double-stop fires immediately; second right near 5000ms boundary waits to reset window
    muxer.inputs = [];
    sleeps.length = 0;
    await service.sendAction("t-forgets", { interrupt: true });
    expect(sleeps).toHaveLength(0);
    expect(muxer.inputs.at(-1)?.req).toEqual({ keys: ["Escape", "Escape"] });

    nowMs += 4_850; // 150ms left before forgets expires -> wait 170ms
    await service.sendAction("t-forgets", { interrupt: true });
    expect(sleeps).toContain(170);
  });

  it("handles fails(screen), isRemote(argv) -> reason cloud, isUp/isBeside, and topic(title)", async () => {
    const agyAgent = agentOf("agy")!;
    const codexAgent = agentOf("codex")!;

    // isRemote on real agy agent (`agy --remote-agent`)
    const cloudTab = makeTab("t-cloud", {
      app: "agy",
      title: "Antigravity CLI · Cloud Task",
      foreground: { pid: 2001, name: "agy", argv: ["agy", "--remote-agent"], cwd: "/tmp/repo" },
    });
    const failTab = makeTab("t-fail", {
      app: "omo",
      title: "pi · Fix auth",
      status: { state: "idle" },
      foreground: { pid: 2002, name: "omo", argv: ["omo"], cwd: "/tmp/repo" },
    });
    const upBesideTab = makeTab("t-up", {
      app: "codex",
      title: "Refactor auth | repo",
      status: { state: "idle" },
    });

    const muxer = new ScriptedMuxer([cloudTab, failTab, upBesideTab], {
      "t-cloud": "Connected to remote cloud agent",
      "t-fail": "  Error: API key invalid",
      "t-up": "SCROLLED_UP_AND_BESIDE",
    });

    const upAgent: Agent = {
      ...codexAgent,
      isUp: (s) => s.includes("SCROLLED_UP"),
      isBeside: (s) => s.includes("BESIDE"),
      records: undefined,
    };

    const service = new ChatService(muxer, {
      resolveAgent: (t) => {
        if (t.id === "t-cloud") return { info: { id: "agy", name: "Antigravity" }, agent: agyAgent };
        if (t.id === "t-fail") return { info: { id: "omo", name: "OmO" }, agent: agentOf("omo") };
        return { info: { id: "codex", name: "Codex" }, agent: upAgent };
      },
    });

    // Cloud session returns reason: "cloud" and clean extracted topic
    const cloudChat = await service.getPaneChat("t-cloud");
    expect(cloudChat.from).toBe("none");
    expect(cloudChat.reason).toBe("cloud");
    expect(cloudChat.pane.topic).toBe("Cloud Task");
    expect(cloudChat.pane.title).toBe("Cloud Task");
    expect(
      resolveEmptyStateKind({
        paneId: "t-cloud",
        chat: cloudChat,
        chatError: null,
        daemonOffline: false,
        showLoadingPlaceholder: false,
      }),
    ).toBe("cloud");

    // agent.fails(screen) -> status: "error" before transcript exists
    expect(deriveStatus(failTab, agentOf("omo"), { screen: "  Error: API key invalid" })).toBe(
      "error",
    );

    // isUp & isBeside surfaced + codex topic extracted cleanly
    const upChat = await service.getPaneChat("t-up");
    expect(upChat.scrolled_up).toBe(true);
    expect(upChat.beside).toBe(true);
    expect(upChat.pane.topic).toBe("Refactor auth");
    expect(upChat.pane.title).toBe("Refactor auth");

    // Transient status-only title (codex `[ ! ] Action Required`) falls back cleanly to cwd_label
    const fallbackTitle = extractPaneTitleAndTopic(
      makeTab("t-status-title", { title: "[ ! ] Action Required", cwd_label: "my-repo" }),
      codexAgent,
    );
    expect(fallbackTitle).toEqual({ title: "my-repo" });
  });
});

describe("Frontend helpers for commands, display topic, and question controls", () => {
  it("extracts and filters /, @, and $ commands including inline triggers", () => {
    const cmds = [
      { name: "compact", about: "Compact history" },
      { name: "review-pr", about: "Review skill", sign: "@" as const },
      { name: "deploy", about: "Deploy skill", sign: "$" as const, inside: true as const },
    ];

    expect(extractCommandQuery("/com", cmds)).toEqual({ sign: "/", query: "com", start: 0 });
    expect(extractCommandQuery("please run @rev", cmds)).toEqual({
      sign: "@",
      query: "rev",
      start: 11,
    });
    expect(extractCommandQuery("run $dep", cmds)).toEqual({ sign: "$", query: "dep", start: 4 });
    expect(filterSlashCommands(cmds, "rev", 10, "@").map((c) => c.name)).toEqual(["review-pr"]);
    expect(filterSlashCommands(cmds, "dep", 10, "$").map((c) => c.name)).toEqual(["deploy"]);
  });

  it("prefers pane.topic in formatPaneDisplay and formats question countdown & key labels", () => {
    const display = formatPaneDisplay({
      id: "p1",
      title: "Antigravity CLI · Fix login",
      topic: "Fix login",
      app: "agy",
      workspace: "ws",
      workspace_label: "Main",
      cwd: "/tmp/app",
      cwd_label: "app",
      active: true,
      agent: { id: "agy", name: "Antigravity" },
      status: "idle",
      has_transcript: true,
    });
    expect(display.title).toBe("Fix login");
    expect(formatCountdown(125)).toBe("2:05");
    expect(formatCountdown(0)).toBe("0:00");
    expect(screenKeyLabel("enter")).toBe("Enter");
    expect(screenKeyLabel("3")).toBe("3");
  });
});

describe("#answerOption redraw-aware polling & safe 409 refusal", () => {
  it("waits through stale redraw polls after Down before sending Enter on multi-step selection", async () => {
    const tab = makeTab("t-agy", {
      app: "agy",
      status: { state: "blocked", msg: "Waiting for input" },
      foreground: { pid: 5001, name: "agy", argv: ["agy"], cwd: "/tmp/repo" },
    });

    const row1Screen = [
      "Question",
      "─".repeat(80),
      "Question 1/1: Choose an option",
      "> 1. Alpha",
      "  2. Beta",
      "  3. Write-in...",
      "  ↑/↓ navigate · enter select · esc skip",
    ].join("\n");
    const row2Screen = row1Screen
      .replace("> 1. Alpha", "  1. Alpha")
      .replace("  2. Beta", "> 2. Beta");

    const muxer = new ScriptedMuxer([tab], { "t-agy": row1Screen });
    let downSent = false;
    let pollsAfterDown = 0;
    const origGetScreen = muxer.getScreen.bind(muxer);
    muxer.getScreen = async (tabId: string) => {
      if (downSent) {
        pollsAfterDown += 1;
        // First 2 reads after Down still show stale row 1 before TUI finishes redrawing row 2
        if (pollsAfterDown >= 3) {
          muxer.screens[tabId] = row2Screen;
        }
      }
      return origGetScreen(tabId);
    };
    muxer.onSendInput = (_id, req) => {
      if (req.keys?.includes("Down")) {
        downSent = true;
      }
    };

    let nowMs = 10_000;
    const sleeps: number[] = [];
    const realAgy = agentOf("agy")!;
    const service = new ChatService(muxer, {
      now: () => new Date(nowMs),
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
    });

    const res = await service.sendAction("t-agy", { option_id: "2" });
    expect(res).toEqual({ ok: true });
    expect(muxer.inputs.map((i) => i.req)).toEqual([
      { keys: ["Down"] },
      { keys: ["Enter"] },
    ]);
    // 1 sleep after Down + 2 sleeps for the 2 stale redraw polls
    expect(sleeps).toEqual([30, 30, 30]);
    expect(pollsAfterDown).toBe(3);
  });

  it("retries a non-text key only after DRAWN_MS (1000ms) if the screen never redrew", async () => {
    const tab = makeTab("t-retry", { status: { state: "blocked" } });
    const muxer = new ScriptedMuxer([tab], { "t-retry": "ROW_0" });

    let downCount = 0;
    muxer.onSendInput = (id, req, m) => {
      if (req.keys?.includes("Down")) {
        downCount += 1;
        if (downCount === 2) {
          m.screens[id] = "ROW_1";
        }
      }
    };

    const agent: Agent = {
      id: "retry-agent",
      name: "RetryAgent",
      press: (screen) =>
        screen === "ROW_1"
          ? { at: "row1", key: "enter", last: true }
          : { at: "row0", key: "down" },
    };

    let nowMs = 0;
    const service = new ChatService(muxer, {
      now: () => new Date(nowMs),
      sleep: async (ms) => {
        nowMs += ms;
      },
      resolveAgent: () => ({ info: { id: "retry-agent", name: "RetryAgent" }, agent }),
    });

    const res = await service.sendAction("t-retry", { option_id: "2" });
    expect(res).toEqual({ ok: true });
    expect(muxer.inputs.map((i) => i.req)).toEqual([
      { keys: ["Down"] },
      { keys: ["Down"] },
      { keys: ["Enter"] },
    ]);
    expect(nowMs).toBeGreaterThanOrEqual(1_000);
  });

  it("never re-types text press while waiting for redraw even past DRAWN_MS", async () => {
    const tab = makeTab("t-text", { status: { state: "blocked" } });
    const muxer = new ScriptedMuxer([tab], { "t-text": "TEXT_PROMPT" });

    let nowMs = 0;
    let typed = false;
    muxer.onSendInput = (_id, req) => {
      if (req.text) typed = true;
    };
    const origGetScreen = muxer.getScreen.bind(muxer);
    muxer.getScreen = async (tabId: string) => {
      // Simulate slow redraw taking 1500ms (> 1000ms DRAWN_MS) before text appears on screen
      if (typed && nowMs >= 1_500) {
        muxer.screens[tabId] = "TEXT_VISIBLE";
      }
      return origGetScreen(tabId);
    };

    const agent: Agent = {
      id: "text-agent",
      name: "TextAgent",
      press: (screen, choice) => {
        if (screen === "TEXT_VISIBLE") {
          return { at: "done", key: "enter", last: true };
        }
        return { at: "write", text: choice.text ?? "" };
      },
    };

    const service = new ChatService(muxer, {
      now: () => new Date(nowMs),
      sleep: async (ms) => {
        nowMs += ms;
      },
      resolveAgent: () => ({ info: { id: "text-agent", name: "TextAgent" }, agent }),
    });

    const res = await service.sendAction("t-text", { answer_text: "custom note" });
    expect(res).toEqual({ ok: true });
    // Text must be typed exactly ONCE even though redraw took > 1000ms
    expect(muxer.inputs.map((i) => i.req)).toEqual([
      { text: "custom note" },
      { keys: ["Enter"] },
    ]);
  });

  it("throws 409 (code: question) with zero sendInput calls when agent.press returns null on step 0, preserving fallback only for agents without agent.press", async () => {
    const tabWithPress = makeTab("t-with-press", { status: { state: "idle" } });
    const tabWithoutPress = makeTab("t-no-press", {
      app: "",
      foreground: { pid: 6002, name: "zsh", argv: ["-zsh"], cwd: "/tmp/repo" },
    });
    const muxer = new ScriptedMuxer([tabWithPress, tabWithoutPress], {
      "t-with-press": "NORMAL PROMPT (no dialog open)",
      "t-no-press": "PLAIN SHELL",
    });

    const agentWithPress: Agent = {
      id: "press-agent",
      name: "PressAgent",
      press: () => null,
    };
    const agentWithoutPress: Agent = {
      id: "plain-agent",
      name: "PlainAgent",
    };

    const service = new ChatService(muxer, {
      sleep: async () => {},
      resolveAgent: (t) =>
        t.id === "t-with-press"
          ? { info: { id: "press-agent", name: "PressAgent" }, agent: agentWithPress }
          : { info: { id: "plain-agent", name: "PlainAgent" }, agent: agentWithoutPress },
    });

    for (const action of [{ option_id: "2" }, { answer_text: "hello" }]) {
      let err: unknown = null;
      try {
        await service.sendAction("t-with-press", action);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ChatServiceError);
      expect((err as ChatServiceError).status).toBe(409);
      expect((err as ChatServiceError).code).toBe("question");
    }
    expect(muxer.inputs).toHaveLength(0);

    // Agents without agent.press retain raw fallback
    await service.sendAction("t-no-press", { option_id: "yes" });
    expect(muxer.inputs.map((i) => i.req)).toEqual([{ text: "yes", submit: true }]);
  });
});

describe("QuestionBar topic heading for prose questions vs approvals", () => {
  const baseQuestion = {
    text: "Choose an option",
    about: null,
    many: false,
    write: false,
    options: [
      { id: "1", label: "Alpha", detail: null },
      { id: "2", label: "Beta", detail: null },
    ],
  };

  it("renders 'Question' when prose is true and topic is unset, and 'Approval required' for standard approvals", () => {
    const proseHtml = renderToStaticMarkup(
      React.createElement(QuestionBar, {
        question: { ...baseQuestion, prose: true },
        busy: false,
        onSelect: () => {},
      }),
    );
    expect(proseHtml).toContain('<span class="question-topic">Question</span>');
    expect(proseHtml).toContain('aria-label="Question"');
    expect(proseHtml).not.toContain("Approval required");

    const approvalHtml = renderToStaticMarkup(
      React.createElement(QuestionBar, {
        question: { ...baseQuestion, command: "rm -rf dist" },
        busy: false,
        onSelect: () => {},
      }),
    );
    expect(approvalHtml).toContain('<span class="question-topic">Approval required</span>');
    expect(approvalHtml).toContain('aria-label="Pending approval"');
  });

  it("preserves topicLabel precedence: topic > unreadable > sends > plan > prose > Approval required", () => {
    const cases: Array<[Partial<typeof baseQuestion & {
      topic?: string;
      unreadable?: boolean;
      sends?: boolean;
      plan?: boolean;
      prose?: boolean;
    }>, string]> = [
      [{ topic: "Deployment", prose: true, plan: true, sends: true, unreadable: true }, "Deployment"],
      [{ unreadable: true, sends: true, plan: true, prose: true }, "Terminal prompt"],
      [{ sends: true, plan: true, prose: true }, "Review answers"],
      [{ plan: true, prose: true }, "Plan approval"],
      [{ prose: true }, "Question"],
      [{}, "Approval required"],
    ];

    for (const [overrides, expected] of cases) {
      const html = renderToStaticMarkup(
        React.createElement(QuestionBar, {
          question: { ...baseQuestion, ...overrides },
          busy: false,
          onSelect: () => {},
        }),
      );
      expect(html).toContain(`<span class="question-topic">${expected}</span>`);
    }
  });
});


describe("T-627: agy queued text extraction and Enter-to-queue send response", () => {
  const rule = "─".repeat(60);

  function makeAgyQueuedScreen(
    above: string[],
    promptLine = ">",
    footer = "esc to cancel                          Gemini 2.5 Pro",
  ): string {
    return [...above, rule, promptLine, rule, footer].join("\n");
  }

  it("readAgyQueuedMessages extracts single and multi-row queued items and strips suffix", () => {
    const single = makeAgyQueuedScreen([
      "⠋ Running tests (12s)",
      "▸ also check mobile layout (alt+m to send immediately)",
    ]);
    expect(readAgyQueuedMessages(single)).toEqual(["also check mobile layout"]);

    const multi = makeAgyQueuedScreen([
      "⠙ Working (20s)",
      "▸ first follow-up task",
      "▸ second follow-up task",
      "▸ third follow-up task (alt+m to send immediately)",
    ]);
    expect(readAgyQueuedMessages(multi)).toEqual([
      "first follow-up task",
      "second follow-up task",
      "third follow-up task",
    ]);

    // ANSI colors and empty placeholder rows are handled cleanly
    const ansiScreen = makeAgyQueuedScreen([
      "\x1b[2m▸ first colored\x1b[0m",
      "\x1b[2m▸   (alt+m to send immediately)\x1b[0m",
    ]);
    expect(readAgyQueuedMessages(ansiScreen)).toEqual(["first colored"]);

    // Scrolled off-screen: only footer hint is visible, no ▸ rows -> returns []
    const offscreen = makeAgyQueuedScreen(
      ["⠋ Working (45s)", "  Running integration tests..."],
      ">",
      "Press up to edit queued messages       Gemini 2.5 Pro",
    );
    expect(readAgyQueuedMessages(offscreen)).toEqual([]);

    // Unrelated ▸ bullet without trailing (alt+m to send immediately) is ignored
    const unrelated = makeAgyQueuedScreen([
      "▸ bullet point in assistant output",
    ]);
    expect(readAgyQueuedMessages(unrelated)).toEqual([]);
  });

  it("populates chat.queue for agy when queued rows are visible and falls back to queued_count when off-screen", async () => {
    const agy = agentOf("agy")!;
    const tab = makeTab("agy-q", {
      app: "agy",
      status: { state: "working" },
      foreground: { pid: 3001, name: "agy", argv: ["agy"], cwd: "/tmp/repo" },
    });
    const visibleScreen = makeAgyQueuedScreen([
      "⠋ Building (8s)",
      "▸ run lint after tests",
      "▸ update docs (alt+m to send immediately)",
    ]);
    const muxer = new ScriptedMuxer([tab], { "agy-q": visibleScreen });
    const service = new ChatService(muxer, {
      sleep: async () => {},
      resolveAgent: () => ({
        info: { id: "agy", name: "Antigravity" },
        agent: { ...agy, records: undefined },
      }),
    });

    const chatVisible = await service.getPaneChat("agy-q");
    expect(chatVisible.queue).toEqual(["run lint after tests", "update docs"]);
    expect(chatVisible.queued_count).toBe(2);
    expect(chatVisible.waits).toBe(true);

    // Off-screen fallback: only footer hint visible -> queued_count: 1, queue omitted
    muxer.screens["agy-q"] = makeAgyQueuedScreen(
      ["⠋ Building (25s)"],
      ">",
      "Press up to edit queued messages       Gemini 2.5 Pro",
    );
    const chatOffscreen = await service.getPaneChat("agy-q");
    expect(chatOffscreen.queue).toBeUndefined();
    expect(chatOffscreen.queued_count).toBe(1);
    expect(chatOffscreen.waits).toBe(true);
  });

  it("returns { ok: true, queued: true } for working-turn Enter-to-queue agents and { ok: true } for idle, slash, or replyTo sends", async () => {
    const agy = agentOf("agy")!;
    const workingScreen = makeAgyQueuedScreen(["⠋ Running tests (5s)"], ">");
    const idleScreen = makeAgyQueuedScreen(
      ["Done."],
      ">",
      "? for shortcuts                        Gemini 2.5 Pro",
    );

    // 1. hc fast-path working agy send -> { ok: true, queued: true }
    const hcTab = makeTab("agy-hc-work", {
      app: "agy",
      status: { state: "working" },
      foreground: { pid: 3002, name: "agy", argv: ["agy"], cwd: "/tmp/repo" },
    });
    const hcMuxer = new ScriptedMuxer([hcTab], { "agy-hc-work": workingScreen }, "hc");
    const hcService = new ChatService(hcMuxer, {
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: { ...agy, records: undefined } }),
    });
    expect(await hcService.sendMessage("agy-hc-work", "follow up")).toEqual({
      ok: true,
      queued: true,
    });

    // 2. Working slash command on Enter-to-queue agent -> { ok: true } (not queued: true)
    expect(await hcService.sendMessage("agy-hc-work", "/status")).toEqual({ ok: true });

    // 3. Idle send on agy -> { ok: true }
    hcMuxer.screens["agy-hc-work"] = idleScreen;
    hcTab.status = { state: "idle" };
    expect(await hcService.sendMessage("agy-hc-work", "hello")).toEqual({ ok: true });

    // 4. Enter-to-queue agent with readsNow (Claude-style) while working -> { ok: true, queued: true },
    //    and with replyTo active -> { ok: true }
    const claudeTab = makeTab("cl-work", { status: { state: "working" } });
    let replyToActive = false;
    const claudeStub: Agent = {
      id: "claude",
      name: "Claude Code",
      shell: " ",
      input: () => "empty",
      typed: () => "",
      readsNow: () => "ctrl+m",
      replyTo: () => (replyToActive ? "Enter password:" : null),
    };
    const claudeMuxer = new ScriptedMuxer([claudeTab], { "cl-work": "working screen" }, "hc");
    const claudeService = new ChatService(claudeMuxer, {
      sleep: async () => {},
      resolveAgent: () => ({ info: { id: "claude", name: "Claude Code" }, agent: claudeStub }),
    });
    expect(await claudeService.sendMessage("cl-work", "queue this")).toEqual({
      ok: true,
      queued: true,
    });

    replyToActive = true;
    expect(await claudeService.sendMessage("cl-work", "direct reply")).toEqual({ ok: true });
  });
});
