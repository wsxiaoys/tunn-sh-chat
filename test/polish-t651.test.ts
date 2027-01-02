import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ChatService,
  deriveStatus,
  FRESH_SUBMIT_GRACE_MS,
  isTaskActive,
} from "../src/chat-service.ts";
import type {
  MuxerClientLike,
  MuxerInputRequest,
  MuxerInputResponse,
  MuxerScreenResponse,
  MuxerTab,
  MuxerTabsResponse,
} from "../src/muxer-client.ts";
import type { ChatEntry } from "../src/types.ts";
import type { Agent, Records } from "../vendor/ovis/packages/agents/agent.ts";
import type { Work } from "../vendor/ovis/packages/agents/work.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import { areFilesEntriesEqual, FILES_COLLAPSE_LIMIT, FilesRow } from "../web/src/FilesRow.tsx";
import { GoingPopoverContent } from "../web/src/Going.tsx";
import { NoteRow } from "../web/src/NoteRow.tsx";
import {
  formatBytes,
  groupTimelineEntries,
  isGroupableUpdateEntry,
  summarizeWorkGroup,
} from "../web/src/work-groups.ts";

class StubMuxer implements MuxerClientLike {
  readonly sockPath = "/tmp/stub-t651.sock";
  tabs: MuxerTab[];
  screens: Record<string, string>;

  constructor(tabs: MuxerTab[], screens: Record<string, string> = {}) {
    this.tabs = tabs;
    this.screens = screens;
  }

  async listTabs(): Promise<MuxerTabsResponse> {
    return { muxer: "memory", tabs: this.tabs };
  }

  async getScreen(tabId: string): Promise<MuxerScreenResponse> {
    return { id: tabId, ansi: true, screen: this.screens[tabId] ?? "" };
  }

  async sendInput(_tabId: string, _req: MuxerInputRequest): Promise<MuxerInputResponse> {
    return { ok: true };
  }
}

function makeTab(overrides: Partial<MuxerTab> = {}): MuxerTab {
  return {
    id: "pane-1",
    title: "codex",
    app: "codex",
    workspace: "ws-1",
    workspace_label: "dev",
    cwd: "/work/repo",
    cwd_label: "repo",
    active: true,
    status: { state: "idle" },
    foreground: { pid: 4242, name: "codex", argv: ["codex"], cwd: "/work/repo" },
    ...overrides,
  };
}

describe("FilesRow diff stats and collapse toggle", () => {
  it("renders A/D indicators, per-file +N -M counts, and aggregate total when all lines are non-null", () => {
    const entry: Extract<ChatEntry, { type: "files" }> = {
      type: "files",
      id: "f1",
      at: 1_000,
      changed: ["/work/repo/src/new.ts", "/work/repo/src/mod.ts", "/work/repo/src/old.ts"],
      added: ["/work/repo/src/new.ts"],
      deleted: ["/work/repo/src/old.ts"],
      lines: [
        { added: 42, removed: 0 },
        { added: 10, removed: 4 },
        { added: 0, removed: 18 },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(FilesRow, { entry, cwd: "/work/repo" }),
    );
    expect(html).toContain("Edited 3 files");
    expect(html).toContain('class="files-row-total"');
    expect(html).toContain("+52");
    expect(html).toContain("-22");
    expect(html).toContain('aria-label="Added">A</span>');
    expect(html).toContain('aria-label="Deleted">D</span>');
    expect(html).toContain("src/new.ts");
    expect(html).toContain("+42");
    expect(html).toContain("+10");
    expect(html).toContain("-4");
    expect(html).toContain("-18");
    expect(html).not.toContain("files-more-btn");
  });

  it("omits aggregate total when any entry in lines is null while keeping per-file stats", () => {
    const entry: Extract<ChatEntry, { type: "files" }> = {
      type: "files",
      id: "f2",
      at: 2_000,
      changed: ["/work/repo/a.ts", "/work/repo/b.ts"],
      lines: [{ added: 7, removed: 2 }, null],
    };

    const html = renderToStaticMarkup(
      React.createElement(FilesRow, { entry, cwd: "/work/repo" }),
    );
    expect(html).toContain("Edited 2 files");
    expect(html).not.toContain("files-row-total");
    expect(html).toContain("+7");
    expect(html).toContain("-2");
  });

  it("collapses file lists longer than 6 items with a +N more inline toggle button", () => {
    const files = Array.from({ length: 10 }, (_, i) => `/work/repo/src/file-${i + 1}.ts`);
    const entry: Extract<ChatEntry, { type: "files" }> = {
      type: "files",
      id: "f3",
      at: 3_000,
      changed: files,
      lines: files.map((_, i) => ({ added: i + 1, removed: 0 })),
    };

    const html = renderToStaticMarkup(
      React.createElement(FilesRow, { entry, cwd: "/work/repo", compact: true }),
    );
    expect(html).toContain("files-row compact");
    expect(html).toContain("Edited 10 files");
    expect(html).toContain(`src/file-${FILES_COLLAPSE_LIMIT}.ts`);
    expect(html).not.toContain(`src/file-${FILES_COLLAPSE_LIMIT + 1}.ts`);
    expect(html).toContain(`+${10 - FILES_COLLAPSE_LIMIT} more`);
  });

  it("compares added, deleted, and lines accurately in areFilesEntriesEqual", () => {
    const base: Extract<ChatEntry, { type: "files" }> = {
      type: "files",
      id: "f1",
      at: 1_000,
      changed: ["a.ts", "b.ts"],
      added: ["a.ts"],
      deleted: [],
      lines: [{ added: 5, removed: 0 }, { added: 1, removed: 2 }],
    };

    expect(
      areFilesEntriesEqual(base, {
        ...base,
        lines: [{ added: 5, removed: 0 }, { added: 1, removed: 2 }],
      }),
    ).toBe(true);
    expect(areFilesEntriesEqual(base, { ...base, added: ["b.ts"] })).toBe(false);
    expect(areFilesEntriesEqual(base, { ...base, deleted: ["b.ts"] })).toBe(false);
    expect(
      areFilesEntriesEqual(base, {
        ...base,
        lines: [{ added: 6, removed: 0 }, { added: 1, removed: 2 }],
      }),
    ).toBe(false);
    expect(
      areFilesEntriesEqual(base, {
        ...base,
        lines: [{ added: 5, removed: 0 }, null],
      }),
    ).toBe(false);
  });
});

describe("update: true turn-work grouping", () => {
  it("folds intermediate update entries between and beside tools into one cohesive WorkGroup", () => {
    const entries: ChatEntry[] = [
      { type: "user", id: "u1", at: 1_000, text: "Refactor parser", files: [] },
      { type: "text", id: "up0", at: 2_000, text: "Checking existing parser tests.", update: true },
      { type: "tool", id: "t1", at: 3_000, name: "Read", summary: "src/parser.ts", ok: true, detail: true },
      { type: "text", id: "up1", at: 4_000, text: "Now updating edge cases in parser.", update: true },
      { type: "tool", id: "t2", at: 5_000, name: "Edit", summary: "src/parser.ts", ok: true, detail: true },
      { type: "text", id: "up2", at: 6_000, text: "Running full test suite.", update: true },
      { type: "text", id: "a1", at: 8_000, text: "Refactored the parser and verified tests pass." },
    ];

    const blocks = groupTimelineEntries(entries, "done");
    expect(blocks.map((b) => b.kind)).toEqual(["entry", "work", "entry"]);
    const work = blocks[1];
    expect(work?.kind).toBe("work");
    if (work?.kind === "work") {
      expect(work.entries.map((e) => e.id)).toEqual(["up0", "t1", "up1", "t2", "up2"]);
      const summary = summarizeWorkGroup(work.entries, false);
      expect(summary.preview).toBe("Running full test suite.");
    }
  });

  it("does not swallow standalone final update text, hands, asks, or picture entries", () => {
    const standaloneOnly: ChatEntry[] = [
      { type: "user", id: "u1", at: 1_000, text: "Hi", files: [] },
      { type: "text", id: "up1", at: 2_000, text: "Hello there!", update: true },
    ];
    const blocksStandalone = groupTimelineEntries(standaloneOnly, "done");
    expect(blocksStandalone.map((b) => b.kind)).toEqual(["entry", "entry"]);

    const trailingCompleted: ChatEntry[] = [
      { type: "user", id: "u1", at: 1_000, text: "Check", files: [] },
      { type: "tool", id: "t1", at: 2_000, name: "Read", summary: "a.ts", ok: true, detail: false },
      { type: "text", id: "up-last", at: 3_000, text: "All checked.", update: true },
    ];
    const blocksDone = groupTimelineEntries(trailingCompleted, "done");
    expect(blocksDone.map((b) => b.kind)).toEqual(["entry", "work", "entry"]);
    expect(blocksDone[2]?.kind === "entry" && blocksDone[2].entry.id).toBe("up-last");

    // Same trailing update while still working stays inside the active WorkGroup
    const blocksWorking = groupTimelineEntries(trailingCompleted, "working");
    expect(blocksWorking.map((b) => b.kind)).toEqual(["entry", "work"]);
    expect(blocksWorking[1]?.kind === "work" && blocksWorking[1].active).toBe(true);
    expect(blocksWorking[1]?.kind === "work" && blocksWorking[1].entries.map((e) => e.id)).toEqual([
      "t1",
      "up-last",
    ]);

    // hands / asks / pictures must never be grouped even with update: true
    const specialEntries: ChatEntry[] = [
      { type: "tool", id: "t1", at: 1_000, name: "Bash", summary: "build", ok: true, detail: false },
      { type: "text", id: "h1", at: 2_000, text: "Artifact ready", update: true, hands: true },
      { type: "tool", id: "t2", at: 3_000, name: "Bash", summary: "check", ok: true, detail: false },
      { type: "text", id: "q1", at: 4_000, text: "Should I deploy?", update: true, asks: true },
      { type: "tool", id: "t3", at: 5_000, name: "Bash", summary: "draw", ok: true, detail: false },
      { type: "text", id: "p1", at: 6_000, text: "Chart", update: true, pictures: 1 },
      { type: "tool", id: "t4", at: 7_000, name: "Read", summary: "done", ok: true, detail: false },
    ];
    expect(isGroupableUpdateEntry(specialEntries[1]!)).toBe(false);
    expect(isGroupableUpdateEntry(specialEntries[3]!)).toBe(false);
    expect(isGroupableUpdateEntry(specialEntries[5]!)).toBe(false);
    const specialBlocks = groupTimelineEntries(specialEntries, "done");
    expect(specialBlocks.map((b) => b.kind)).toEqual([
      "work",
      "entry",
      "work",
      "entry",
      "work",
      "entry",
      "work",
    ]);
  });
});

describe("NoteRow semantics for cut and session notes", () => {
  it("renders of=cut even when text is empty, and shows custom text when provided", () => {
    const emptyCutHtml = renderToStaticMarkup(
      React.createElement(NoteRow, {
        entry: { type: "note", id: "c1", at: 1_000, of: "cut", text: "" },
      }),
    );
    expect(emptyCutHtml).toContain("note-cut-row");
    expect(emptyCutHtml).toContain("Session ended unexpectedly");

    const customCutHtml = renderToStaticMarkup(
      React.createElement(NoteRow, {
        entry: { type: "note", id: "c2", at: 2_000, of: "cut", text: "Process terminated by SIGKILL" },
      }),
    );
    expect(customCutHtml).toContain("note-cut-row");
    expect(customCutHtml).toContain("Process terminated by SIGKILL");
  });

  it("renders of=session with sender title, one-line preview, and fallback label", () => {
    const sessionHtml = renderToStaticMarkup(
      React.createElement(NoteRow, {
        entry: {
          type: "note",
          id: "s1",
          at: 1_000,
          of: "session",
          title: "researcher-1",
          text: "**Found the root cause** in `src/chat-service.ts`\nSecond line details.",
        },
      }),
    );
    expect(sessionHtml).toContain("note-session-row");
    expect(sessionHtml).toContain("researcher-1");
    expect(sessionHtml).toContain("Found the root cause in src/chat-service.ts");
    expect(sessionHtml).toContain('aria-expanded="false"');

    const fallbackHtml = renderToStaticMarkup(
      React.createElement(NoteRow, {
        entry: {
          type: "note",
          id: "s2",
          at: 2_000,
          of: "session",
          text: "Ping from peer agent",
        },
      }),
    );
    expect(fallbackHtml).toContain("Session message");
    expect(fallbackHtml).toContain("Ping from peer agent");
  });
});

describe("formatBytes, GoingPopover footer, and ChatService records.size() caching", () => {
  it("formats byte sizes compactly without 1024-unit overflow", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1_024)).toBe("1 KB");
    expect(formatBytes(1_536)).toBe("1.5 KB");
    expect(formatBytes(48_128)).toBe("47 KB");
    expect(formatBytes(1_023.8 * 1_024)).toBe("1 MB");
    expect(formatBytes(1.4 * 1_024 * 1_024)).toBe("1.4 MB");
    expect(formatBytes(2.5 * 1_024 * 1_024 * 1_024)).toBe("2.5 GB");
  });

  it("renders worked duration + byte size, or byte size alone, in GoingPopover footer", () => {
    const plan = { steps: [{ title: "Ship polish", state: "now" }] };
    const bothHtml = renderToStaticMarkup(
      React.createElement(GoingPopoverContent, {
        plan,
        worked: 252_000,
        workedWhole: true,
        workedBytes: Math.round(1.4 * 1_024 * 1_024),
        onInspectHelper: () => {},
      }),
    );
    expect(bothHtml).toContain("Worked 4m 12s · 1.4 MB");

    const bytesOnlyHtml = renderToStaticMarkup(
      React.createElement(GoingPopoverContent, {
        plan,
        workedBytes: 48_128,
        onInspectHelper: () => {},
      }),
    );
    expect(bytesOnlyHtml).toContain("going-popover-footer");
    expect(bytesOnlyHtml).toContain("47 KB");
    expect(bytesOnlyHtml).not.toContain("Worked ");
  });

  it("populates worked_bytes via records.size() and reuses cached value when mark is unchanged", async () => {
    let markValue = "m1";
    let sizeValue = 1_468_006; // ~1.4 MB
    let sizeCalls = 0;

    const records: Records = {
      of: async () => ["/tmp/conv-size.jsonl"],
      own: async () => "/tmp/conv-size.jsonl",
      read: async () => ({
        entries: [
          { type: "user", id: "u1", at: 1_000, text: "Hello", files: [] },
          { type: "text", id: "a1", at: 2_000, text: "Done." },
        ],
        shown: ["Done."],
        before: null,
        after: "100",
      }),
      detail: async () => null,
      mark: async () => markValue,
      size: async () => {
        sizeCalls += 1;
        return sizeValue;
      },
      about: async () => null,
    };

    const customAgent: Agent = {
      id: "custom",
      name: "Custom",
      records,
    };

    const muxer = new StubMuxer([makeTab()], { "pane-1": "Done." });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "custom", name: "Custom" }, agent: customAgent }),
    });

    const initial = await service.getPaneChat("pane-1");
    expect(initial.worked_bytes).toBe(1_468_006);
    expect(sizeCalls).toBe(1);

    // Unchanged mark fast path must NOT call records.size() again
    const fast = await service.pollPaneState("pane-1", {
      recordPath: "/tmp/conv-size.jsonl",
      after: "100",
      mark: "m1",
    });
    expect(fast.unchangedTranscript).toBe(true);
    expect(fast.chat.worked_bytes).toBe(1_468_006);
    expect(sizeCalls).toBe(1);

    // Changed mark refreshes size
    markValue = "m2";
    sizeValue = 2_097_152;
    const updated = await service.pollPaneState("pane-1", {
      recordPath: "/tmp/conv-size.jsonl",
      after: "100",
      mark: "m1",
    });
    expect(updated.unchangedTranscript).toBe(false);
    expect(updated.chat.worked_bytes).toBe(2_097_152);
    expect(sizeCalls).toBe(2);
  });
});

describe("records.family() question hydration", () => {
  it("hydrates a truncated approval prompt from a child transcript when main pendingTools has no match", async () => {
    const readPaths: string[] = [];
    const records: Records = {
      of: async () => ["/tmp/db#root"],
      own: async () => "/tmp/db#root",
      read: async (recordPath) => {
        readPaths.push(recordPath);
        if (recordPath === "/tmp/db#root") {
          return {
            entries: [
              { type: "user", id: "u1", at: 1_000, text: "Run helper", files: [] },
              { type: "tool", id: "root-done", at: 2_000, name: "Agent", summary: "helper", ok: true, detail: true },
            ],
            shown: ["Run helper"],
            before: null,
            after: "10",
          };
        }
        if (recordPath === "/tmp/db#child-target") {
          return {
            entries: [
              { type: "tool", id: "child-call-1", at: 3_000, name: "Bash", summary: "git push...", ok: null, detail: true },
            ],
            shown: [],
            before: null,
            after: "20",
          };
        }
        return { entries: [], shown: [], before: null, after: "0" };
      },
      family: async () => [
        "/tmp/db#root",
        "/tmp/db#old-1",
        "/tmp/db#old-2",
        "/tmp/db#child-a",
        "/tmp/db#child-b",
        "/tmp/db#child-target",
        "/tmp/db#child-c",
      ],
      detail: async (recordPath, entryId) => {
        if (recordPath === "/tmp/db#child-target" && entryId === "child-call-1") {
          return {
            given: { command: "git push origin feature/t651 --force-with-lease" },
            answer: null,
          };
        }
        return null;
      },
      mark: async () => "m1",
      about: async () => null,
    };

    const customAgent: Agent = {
      id: "opencode",
      name: "OpenCode",
      records,
      question: () => ({
        text: "Allow Bash command?",
        about: "git push origin feat…",
        command: "git push origin feat…",
        cut: true,
        many: false,
        write: false,
        options: [
          { id: "allow", label: "Allow", detail: null },
          { id: "deny", label: "Deny", detail: null },
        ],
      }),
    };

    const muxer = new StubMuxer([makeTab({ id: "p-fam" })], {
      "p-fam": "Allow Bash command?\ngit push origin feat…",
    });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "opencode", name: "OpenCode" }, agent: customAgent }),
    });

    const chat = await service.getPaneChat("p-fam");
    expect(chat.pane.status).toBe("blocked");
    expect(chat.question?.command).toBe("git push origin feature/t651 --force-with-lease");
    expect(chat.question?.about).toBe("git push origin feature/t651 --force-with-lease");
    // Bounded to 4 most recent non-main family records: old-1 and old-2 must not be read
    expect(readPaths).not.toContain("/tmp/db#old-1");
    expect(readPaths).not.toContain("/tmp/db#old-2");
  });
});

describe("deriveStatus & ChatService with records.inTurn() and agent.leaves()", () => {
  it("resolves done/idle when fromTab=working, turnSeconds=null, and recordInTurn=false or agent.leaves=true", () => {
    const codex = agentOf("codex")!;
    const workingTab = makeTab({ status: { state: "working" } });
    const leavesScreen = "Done with edits.\n\n  2 background terminals running\n› ";

    // recordInTurn === false -> restStatus()
    expect(
      deriveStatus(workingTab, codex, {
        screen: "Done.\n› ",
        recordInTurn: false,
        hasCompletedAssistantEntry: true,
      }),
    ).toBe("done");
    expect(
      deriveStatus(workingTab, codex, {
        screen: "› ",
        recordInTurn: false,
        hasCompletedAssistantEntry: false,
      }),
    ).toBe("idle");

    // agent.leaves(plainScreen) === true & recordInTurn !== true -> restStatus()
    expect(codex.leaves?.(leavesScreen)).toBe(true);
    expect(
      deriveStatus(workingTab, codex, {
        screen: `\x1b[2m${leavesScreen}\x1b[0m`,
        hasCompletedAssistantEntry: true,
      }),
    ).toBe("done");

    // recordInTurn === true overrides leaves
    expect(
      deriveStatus(workingTab, codex, {
        screen: leavesScreen,
        recordInTurn: true,
        hasCompletedAssistantEntry: true,
      }),
    ).toBe("working");

    // Preserves FRESH_SUBMIT_GRACE_MS
    const nowMs = 100_000;
    expect(
      deriveStatus(workingTab, codex, {
        screen: leavesScreen,
        recordInTurn: false,
        hasCompletedAssistantEntry: true,
        sentAt: nowMs - (FRESH_SUBMIT_GRACE_MS - 100),
        nowMs,
      }),
    ).toBe("working");
    expect(
      deriveStatus(workingTab, codex, {
        screen: leavesScreen,
        recordInTurn: false,
        hasCompletedAssistantEntry: true,
        sentAt: nowMs - FRESH_SUBMIT_GRACE_MS,
        nowMs,
      }),
    ).toBe("done");
  });

  it("calls records.inTurn() only when fromTab=working and work.activity is absent", async () => {
    let inTurnCalls = 0;
    let inTurnResult = false;
    let workActivity: Work["activity"] = undefined;

    const records: Records = {
      of: async () => ["/tmp/codex-turn.jsonl"],
      own: async () => "/tmp/codex-turn.jsonl",
      read: async () => ({
        entries: [{ type: "text", id: "a1", at: 2_000, text: "Finished." }],
        shown: ["Finished."],
        before: null,
        after: "50",
      }),
      work: async () => ({
        goesOn: () => false as never,
        tasks: () => [],
        plan: [],
        made: new Set<string>(),
        titles: new Map<string, string>(),
        calls: new Map<string, string>(),
        queue: () => [],
        rings: () => [] as never,
        goal: undefined,
        worked: 0,
        whole: true,
        activity: workActivity,
      }) as unknown as ReturnType<NonNullable<Records["work"]>>, 
      inTurn: async () => {
        inTurnCalls += 1;
        return inTurnResult;
      },
      detail: async () => null,
      mark: async () => "m1",
      about: async () => null,
    };

    const customAgent: Agent = {
      id: "codex-like",
      name: "CodexLike",
      records,
    };

    const tab = makeTab({ status: { state: "idle" } });
    const muxer = new StubMuxer([tab], { "pane-1": "Finished." });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "codex-like", name: "CodexLike" }, agent: customAgent }),
    });

    // Idle pane -> zero inTurn() calls
    const idleChat = await service.getPaneChat("pane-1");
    expect(idleChat.pane.status).toBe("idle");
    expect(inTurnCalls).toBe(0);

    // Working pane with work.activity present -> zero inTurn() calls
    tab.status = { state: "working" };
    workActivity = { type: "activity", working: true, at: 2_000 } as Work["activity"];
    const activeChat = await service.getPaneChat("pane-1");
    expect(activeChat.pane.status).toBe("working");
    expect(inTurnCalls).toBe(0);

    // Working pane with no work.activity -> calls inTurn() and resolves done
    workActivity = undefined;
    inTurnResult = false;
    const stuckChat = await service.getPaneChat("pane-1");
    expect(inTurnCalls).toBe(1);
    expect(stuckChat.pane.status).toBe("done");

    // Fast path pollPaneState on working pane without work.activity also consults inTurn()
    const polled = await service.pollPaneState("pane-1", {
      recordPath: "/tmp/codex-turn.jsonl",
      after: "50",
      mark: "m1",
    });
    expect(polled.unchangedTranscript).toBe(true);
    expect(inTurnCalls).toBe(2);
    expect(polled.chat.pane.status).toBe("done");

    // listPanes() propagates records.inTurn for cached working panes when work.activity is absent
    inTurnResult = false;
    const panesEnded = await service.listPanes();
    expect(inTurnCalls).toBe(3);
    expect(panesEnded.panes[0]?.status).toBe("idle");

    inTurnResult = true;
    const panesRunning = await service.listPanes();
    expect(inTurnCalls).toBe(4);
    expect(panesRunning.panes[0]?.status).toBe("working");

    // Zero overhead on listPanes() when work.activity is present or pane is idle/uncached
    workActivity = { type: "activity", working: true, at: 2_000 } as Work["activity"];
    const panesWithActivity = await service.listPanes();
    expect(inTurnCalls).toBe(4);
    expect(panesWithActivity.panes[0]?.status).toBe("working");

    workActivity = undefined;
    tab.status = { state: "idle" };
    const panesIdle = await service.listPanes();
    expect(inTurnCalls).toBe(4);
    expect(panesIdle.panes[0]?.status).toBe("idle");

    // Uncached working pane does not call inTurn()
    const uncachedTab = makeTab({ id: "pane-uncached", status: { state: "working" } });
    muxer.tabs = [uncachedTab];
    const panesUncached = await service.listPanes();
    expect(inTurnCalls).toBe(4);
    expect(panesUncached.panes[0]?.status).toBe("working");
  });

  it("treats unknown && ended === null tasks as active across sortTasks, #collectWork helper step, and pollPaneState fast path", async () => {
    expect(isTaskActive({ state: "runs", ended: null })).toBe(true);
    expect(isTaskActive({ state: "unknown", ended: null })).toBe(true);
    expect(isTaskActive({ state: "unknown", ended: 1_000 })).toBe(false);
    expect(isTaskActive({ state: "done", ended: 1_000 })).toBe(false);

    let helperStep = "Initial step";
    let helperMark = "hm-1";
    let workCalls = 0;

    // 35 newer finished tasks plus 1 older live unknown task and 1 finished unknown task
    const finishedTasks = Array.from({ length: 35 }, (_, idx) => ({
      id: `done-${idx}`,
      title: `Finished ${idx}`,
      state: "done" as const,
      began: 10_000 + idx,
      ended: 20_000 + idx,
    }));
    const liveUnknownTask = {
      id: "helper-unk-live",
      title: "Live unknown helper",
      state: "unknown" as const,
      began: 500,
      ended: null,
      kind: "helper" as const,
      talks: true as const,
    };
    const finishedUnknownTask = {
      id: "helper-unk-done",
      title: "Finished unknown helper",
      state: "unknown" as const,
      began: 30_000,
      ended: 30_500,
      kind: "helper" as const,
      talks: true as const,
    };

    const records: Records = {
      of: async () => ["/tmp/unknown-tasks.jsonl"],
      own: async () => "/tmp/unknown-tasks.jsonl",
      read: async (path) => {
        if (path.endsWith("#helper-unk-live")) {
          return {
            entries: [{ type: "tool", id: "t1", at: 1_000, name: "Read", summary: helperStep, ok: true, detail: false }],
            shown: [],
            before: null,
            after: "10",
          };
        }
        if (path.endsWith("#helper-unk-done")) {
          return {
            entries: [{ type: "tool", id: "t2", at: 1_000, name: "Read", summary: "Should not appear", ok: true, detail: false }],
            shown: [],
            before: null,
            after: "10",
          };
        }
        return {
          entries: [{ type: "text", id: "a1", at: 2_000, text: "Working on helpers." }],
          shown: ["Working on helpers."],
          before: null,
          after: "50",
        };
      },
      helper: async (_recordPath, taskId) =>
        taskId.startsWith("helper-unk-") ? `/tmp/unknown-tasks.jsonl#${taskId}` : null,
      work: async () => {
        workCalls += 1;
        return {
          goesOn: () => true as never,
          tasks: () => [...finishedTasks, finishedUnknownTask, liveUnknownTask],
          plan: [],
          made: new Set<string>(),
          titles: new Map<string, string>(),
          calls: new Map<string, string>(),
          queue: () => [],
          rings: () => [] as never,
          goal: undefined,
          worked: 0,
          whole: true,
          activity: undefined,
        } as unknown as ReturnType<NonNullable<Records["work"]>>;
      },
      detail: async () => null,
      mark: async (path) => (path.includes("#") ? helperMark : "parent-m1"),
      about: async () => null,
    };

    const customAgent: Agent = {
      id: "unknown-helper-agent",
      name: "UnknownHelperAgent",
      records,
    };

    const tab = makeTab({ id: "pane-unk", status: { state: "working" } });
    const muxer = new StubMuxer([tab], { "pane-unk": "Working on helpers." });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({
        info: { id: "unknown-helper-agent", name: "UnknownHelperAgent" },
        agent: customAgent,
      }),
    });

    const initial = await service.getPaneChat("pane-unk");
    expect(initial.tasks).toBeDefined();
    // Live unknown task sorts into active group (index 0) and is NOT evicted behind 35 finished tasks
    expect(initial.tasks![0]?.id).toBe("helper-unk-live");
    // #collectWork reads helper step for live unknown task
    expect(initial.tasks![0]?.step).toBe("Read Initial step");
    // Finished unknown task (ended !== null) is sorted into finished and does not populate live step
    const finishedUnk = initial.tasks!.find((t) => t.id === "helper-unk-done");
    expect(finishedUnk).toBeDefined();
    expect(finishedUnk?.step).toBeUndefined();

    // Update helper step while parent mark remains unchanged ("parent-m1")
    const workCallsBeforePoll = workCalls;
    helperStep = "Updated step";
    helperMark = "hm-2";

    const polled = await service.pollPaneState("pane-unk", {
      recordPath: "/tmp/unknown-tasks.jsonl",
      after: "50",
      mark: "parent-m1",
    });
    expect(polled.unchangedTranscript).toBe(true);
    expect(workCalls).toBeGreaterThan(workCallsBeforePoll);
    expect(polled.chat.tasks?.[0]?.id).toBe("helper-unk-live");
    expect(polled.chat.tasks?.[0]?.step).toBe("Read Updated step");
  });
});
