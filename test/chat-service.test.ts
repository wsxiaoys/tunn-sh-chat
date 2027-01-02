import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  ChatService,
  ChatServiceError,
  deriveStatus,
  FRESH_SUBMIT_GRACE_MS,
  formatUploadDateDir,
  identifyAgent,
  resolveUploadRootDir,
} from "../src/chat-service.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import type {
  MuxerClientLike,
  MuxerInputRequest,
  MuxerInputResponse,
  MuxerScreenResponse,
  MuxerTab,
  MuxerTabsResponse,
} from "../src/muxer-client.ts";
import { projectOf } from "../vendor/ovis/packages/agents/claude/projects.ts";

const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setTempEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

class MemoryMuxer implements MuxerClientLike {
  readonly sockPath = "/tmp/memory.sock";
  tabs: MuxerTab[];
  screens: Record<string, string>;
  inputs: Array<{ id: string; req: MuxerInputRequest }> = [];

  constructor(tabs: MuxerTab[], screens: Record<string, string>) {
    this.tabs = tabs;
    this.screens = screens;
  }

  async listTabs(): Promise<MuxerTabsResponse> {
    return { muxer: "memory", tabs: this.tabs };
  }

  async getScreen(tabId: string): Promise<MuxerScreenResponse> {
    return { id: tabId, ansi: true, screen: this.screens[tabId] ?? "" };
  }

  async sendInput(tabId: string, req: MuxerInputRequest): Promise<MuxerInputResponse> {
    this.inputs.push({ id: tabId, req });
    return { ok: true };
  }
}

describe("identifyAgent", () => {
  it("identifies Claude Code, Codex, and plain shells via vendor/ovis whoIsIn", () => {
    const claude = identifyAgent({
      id: "t1",
      title: "claude",
      app: "claude",
      workspace: "ws",
      workspace_label: "workstation-a",
      cwd: "/tmp/repo",
      cwd_label: "repo",
      active: true,
      foreground: { pid: 100, name: "claude", argv: ["claude"] },
    });
    expect(claude.info).toEqual({ id: "claude", name: "Claude Code" });

    const codex = identifyAgent({
      id: "t2",
      title: "codex",
      app: "",
      workspace: "ws",
      workspace_label: "workstation-a",
      cwd: "/tmp/repo",
      cwd_label: "repo",
      active: false,
      foreground: { pid: 101, name: "codex", argv: ["/usr/local/bin/codex"] },
    });
    expect(codex.info).toEqual({ id: "codex", name: "Codex" });

    const shell = identifyAgent({
      id: "t3",
      title: "zsh",
      app: "",
      workspace: "ws",
      workspace_label: "workstation-a",
      cwd: "/tmp/repo",
      cwd_label: "repo",
      active: false,
      foreground: { pid: 102, name: "zsh", argv: ["-zsh"] },
    });
    expect(shell.info).toBeNull();
  });
});

describe("ChatService with synthetic Claude Code JSONL fixture", () => {
  it("disambiguates sessions by screen, reads entries + tool diffs, detects approvals, and answers options", async () => {
    const root = makeTempDir("tunn-chat-claude-");
    const claudeHome = join(root, "claude-config");
    const projectDir = join(root, "workspace-alpha");
    mkdirSync(projectDir, { recursive: true });
    setTempEnv("CLAUDE_CONFIG_DIR", claudeHome);

    const storageDir = join(claudeHome, "projects", projectOf(projectDir));
    mkdirSync(storageDir, { recursive: true });

    // Older distractor session in the same folder
    const oldSessionPath = join(storageDir, "11111111-1111-1111-1111-111111111111.jsonl");
    writeFileSync(
      oldSessionPath,
      [
        JSON.stringify({
          type: "user",
          uuid: "u-old",
          timestamp: "2027-01-01T01:00:00.000Z",
          cwd: projectDir,
          message: { role: "user", content: "Old unrelated prompt about billing" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-old",
          timestamp: "2027-01-01T01:00:05.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Old billing reply." }],
          },
        }),
      ].join("\n") + "\n",
    );

    // Active target session matching screen text
    const activeSessionPath = join(storageDir, "22222222-2222-2222-2222-222222222222.jsonl");
    writeFileSync(
      activeSessionPath,
      [
        JSON.stringify({
          type: "user",
          uuid: "u-1",
          timestamp: "2027-01-01T05:10:00.000Z",
          cwd: projectDir,
          message: { role: "user", content: "Add retry backoff to the socket client." },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-1",
          timestamp: "2027-01-01T05:10:04.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              { type: "text", text: "I will update `src/client.ts` with capped exponential backoff." },
              {
                type: "tool_use",
                id: "toolu_edit_1",
                name: "Edit",
                input: {
                  file_path: join(projectDir, "src/client.ts"),
                  old_string: "const delay = 100;",
                  new_string: "const delay = Math.min(100 * 2 ** attempt, 2000);",
                },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-2",
          timestamp: "2027-01-01T05:10:05.000Z",
          cwd: projectDir,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_edit_1",
                content: "Updated src/client.ts cleanly.",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-2",
          timestamp: "2027-01-01T05:10:09.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              {
                type: "text",
                text: "Backoff is in place. Ready to run the test suite next.",
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const claudeScreen = [
      "❯ Add retry backoff to the socket client.",
      "",
      "● Backoff is in place. Ready to run the test suite next.",
      "",
      "────────────────────────────────────────────────────────────────────────────────",
      " Bash command",
      "",
      "   bun test",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and don't ask again for bun test in this project",
      "   3. No",
      "",
      " Esc to cancel · Tab to amend",
    ].join("\n");

    const muxer = new MemoryMuxer(
      [
        {
          id: "t15g",
          title: "claude",
          app: "claude",
          workspace: "ws-1",
          workspace_label: "workstation-a",
          cwd: projectDir,
          cwd_label: "workspace-alpha",
          active: true,
          status: { state: "idle" },
          foreground: { pid: 555, name: "claude", argv: ["claude"], cwd: projectDir },
        },
      ],
      { t15g: claudeScreen },
    );

    const service = new ChatService(muxer);
    const chat = await service.getPaneChat("t15g");

    expect(chat.from).toBe("record");
    expect(chat.conversation).toBe("22222222-2222-2222-2222-222222222222.jsonl");
    expect(chat.pane.agent).toEqual({ id: "claude", name: "Claude Code" });
    expect(chat.pane.status).toBe("blocked");

    const userEntry = chat.entries.find((e) => e.type === "user");
    expect(userEntry?.text).toContain("Add retry backoff");

    const toolEntry = chat.entries.find((e) => e.type === "tool");
    expect(toolEntry?.type).toBe("tool");
    if (toolEntry?.type === "tool") {
      expect(toolEntry.name).toBe("Edit");
      expect(toolEntry.ok).toBe(true);
      expect(toolEntry.detail).toBe(true);
      expect(toolEntry.tool_detail).toBeUndefined();
      const lazyDetail = await service.getToolDetail("t15g", toolEntry.id, {
        conversation: chat.conversation ?? undefined,
      });
      expect(lazyDetail.diff).toContain("- const delay = 100;");
      expect(lazyDetail.diff).toContain("+ const delay = Math.min(100 * 2 ** attempt, 2000);");
    }

    expect(chat.question).not.toBeNull();
    expect(chat.question?.text).toBe("Do you want to proceed?");
    expect(chat.question?.options.map((o) => o.label)).toEqual([
      "Yes",
      "Yes, and don't ask again for bun test in this project",
      "No",
    ]);

    await service.sendAction("t15g", { option_id: "1" });
    expect(muxer.inputs.length).toBeGreaterThan(0);
    expect(muxer.inputs[0]?.req).toEqual({ keys: ["Enter"] });
  });
});

describe("ChatService with synthetic Codex JSONL + SQLite fixture", () => {
  it("reads Codex rollout JSONL through vendor/ovis/packages/agents/codex", async () => {
    const root = makeTempDir("tunn-chat-codex-");
    const codexHome = join(root, "codex-home");
    const projectDir = join(root, "api-service");
    const sessionsDir = join(codexHome, "sessions", "2027", "01", "01");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    setTempEnv("CODEX_HOME", codexHome);

    const threadId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const rolloutPath = join(sessionsDir, `rollout-2027-01-01T05-00-00-${threadId}.jsonl`);
    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: "2027-01-01T05:00:00.000Z",
          type: "session_meta",
          payload: { id: threadId, cwd: projectDir, source: "cli" },
        }),
        JSON.stringify({
          timestamp: "2027-01-01T05:00:01.000Z",
          type: "turn_context",
          payload: { model: "gpt-5.4", effort: "high" },
        }),
        JSON.stringify({
          timestamp: "2027-01-01T05:00:02.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Summarize the health check handler." }],
          },
        }),
        JSON.stringify({
          timestamp: "2027-01-01T05:00:05.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_read_1",
            name: "shell_command",
            arguments: JSON.stringify({ command: "sed -n 1,20p src/health.ts" }),
          },
        }),
        JSON.stringify({
          timestamp: "2027-01-01T05:00:06.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_read_1",
            output: "export const health = () => ({ ok: true });",
          },
        }),
        JSON.stringify({
          timestamp: "2027-01-01T05:00:08.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [
              {
                type: "output_text",
                text: "The health handler returns `{ ok: true }` with HTTP 200.",
              },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const db = new Database(join(codexHome, "state_5.sqlite"));
    db.run(`CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      cwd TEXT NOT NULL,
      source TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`);
    db.run(
      "INSERT INTO threads (id, rollout_path, cwd, source, archived, updated_at) VALUES (?, ?, ?, ?, 0, ?)",
      [threadId, rolloutPath, projectDir, "cli", Date.now()],
    );
    db.close();

    const muxer = new MemoryMuxer(
      [
        {
          id: "c99",
          title: "codex",
          app: "codex",
          workspace: "ws-2",
          workspace_label: "workstation-a",
          cwd: projectDir,
          cwd_label: "api-service",
          active: false,
          status: { state: "done" },
          foreground: { pid: 777, name: "codex", argv: ["codex"], cwd: projectDir },
        },
      ],
      { c99: "The health handler returns `{ ok: true }` with HTTP 200." },
    );

    const service = new ChatService(muxer);
    const panesBefore = await service.listPanes();
    expect(panesBefore.sock_connected).toBe(true);
    expect(panesBefore.panes[0]?.agent).toEqual({ id: "codex", name: "Codex" });
    // Uncached pane does not trigger disk scans during listPanes()
    expect(panesBefore.panes[0]?.has_transcript).toBe(false);

    const chat = await service.getPaneChat("c99");
    const panesAfter = await service.listPanes();
    expect(panesAfter.panes[0]?.has_transcript).toBe(true);
    expect(chat.from).toBe("record");
    expect(chat.entries.some((e) => e.type === "user" && e.text.includes("health check"))).toBe(true);
    expect(
      chat.entries.some((e) => e.type === "text" && e.text.includes("HTTP 200")),
    ).toBe(true);
    const tool = chat.entries.find((e) => e.type === "tool");
    expect(tool?.type).toBe("tool");
    if (tool?.type === "tool") {
      expect(tool.detail).toBe(true);
      expect(tool.tool_detail).toBeUndefined();
      const lazyDetail = await service.getToolDetail("c99", tool.id, {
        conversation: chat.conversation ?? undefined,
      });
      expect(lazyDetail.command).toBe("sed -n 1,20p src/health.ts");
      expect(lazyDetail.output).toContain("export const health");
    }
  });
});

describe("ChatService background tasks, subagent helper transcripts, and rich note variants", () => {
  it("populates tasks[] via agent.work(), resolves helper transcripts via agent.helper(), and preserves note metadata", async () => {
    const root = makeTempDir("tunn-chat-tasks-");
    const claudeHome = join(root, "claude-config");
    const projectDir = join(root, "ux-repo");
    mkdirSync(projectDir, { recursive: true });
    setTempEnv("CLAUDE_CONFIG_DIR", claudeHome);

    const sessionId = "55555555-5555-5555-5555-555555555555";
    const storageDir = join(claudeHome, "projects", projectOf(projectDir));
    mkdirSync(storageDir, { recursive: true });
    const sessionPath = join(storageDir, `${sessionId}.jsonl`);

    writeFileSync(
      sessionPath,
      [
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          uuid: "sys-compact",
          timestamp: "2027-01-01T05:00:00.000Z",
          compactMetadata: {
            preTokens: 120_000,
            postTokens: 18_000,
            preservedSegment: { anchorUuid: "u-summary" },
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-summary",
          isCompactSummary: true,
          timestamp: "2027-01-01T05:00:01.000Z",
          cwd: projectDir,
          message: { role: "user", content: "Compacted conversation context summary." },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-start",
          timestamp: "2027-01-01T05:01:00.000Z",
          cwd: projectDir,
          permissionMode: "default",
          message: { role: "user", content: "Launch helper and background test run." },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-launch",
          timestamp: "2027-01-01T05:01:02.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              {
                type: "tool_use",
                id: "toolu_helper",
                name: "Agent",
                input: { description: "Audit styles", prompt: "Inspect styles.css" },
              },
              {
                type: "tool_use",
                id: "toolu_cmd",
                name: "Bash",
                input: { command: "bun run build", run_in_background: true },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-tr-helper",
          timestamp: "2027-01-01T05:01:03.000Z",
          cwd: projectDir,
          toolUseResult: { status: "async_launched", agentId: "helper_audit_1" },
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_helper", content: "Launched helper_audit_1" }],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-tr-cmd",
          timestamp: "2027-01-01T05:01:04.000Z",
          cwd: projectDir,
          toolUseResult: { backgroundTaskId: "bg_build_1" },
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_cmd", content: "Started bg_build_1" }],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-task-fail",
          timestamp: "2027-01-01T05:01:20.000Z",
          cwd: projectDir,
          message: {
            role: "user",
            content: `<task-notification>\n<task-id>bg_build_1</task-id>\n<status>failed</status>\n<summary>Agent "bun run build" failed: exit code 1</summary>\n<result>Build failed on syntax error</result>\n</task-notification>`,
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u-stop",
          timestamp: "2027-01-01T05:01:25.000Z",
          cwd: projectDir,
          message: { role: "user", content: "[Request interrupted by user]" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a-err",
          isApiErrorMessage: true,
          timestamp: "2027-01-01T05:01:30.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Upstream rate limit exceeded" }],
          },
        }),
      ].join("\n") + "\n",
    );

    const subagentsDir = join(storageDir, sessionId, "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(
      join(subagentsDir, "agent-helper_audit_1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          uuid: "su-1",
          isSidechain: true,
          timestamp: "2027-01-01T05:01:05.000Z",
          cwd: projectDir,
          message: { role: "user", content: "Inspect styles.css" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "sa-1",
          isSidechain: true,
          timestamp: "2027-01-01T05:01:08.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-haiku-4-5",
            content: [
              {
                type: "tool_use",
                id: "st-read-1",
                name: "Read",
                input: { file_path: join(projectDir, "web/src/styles.css") },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "su-2",
          isSidechain: true,
          timestamp: "2027-01-01T05:01:09.000Z",
          cwd: projectDir,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "st-read-1", content: "Read 500 lines" }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "sa-2",
          isSidechain: true,
          timestamp: "2027-01-01T05:01:12.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-haiku-4-5",
            content: [{ type: "text", text: "Subagent styles audit complete." }],
          },
        }),
      ].join("\n") + "\n",
    );

    const muxer = new MemoryMuxer(
      [
        {
          id: "t-work",
          title: "claude",
          app: "claude",
          workspace: "ws-1",
          workspace_label: "workstation-a",
          cwd: projectDir,
          cwd_label: "ux-repo",
          active: true,
          status: { state: "idle" },
          foreground: { pid: 901, name: "claude", argv: ["claude"], cwd: projectDir },
        },
        {
          id: "t-shell",
          title: "zsh",
          app: "",
          workspace: "ws-1",
          workspace_label: "workstation-a",
          cwd: projectDir,
          cwd_label: "ux-repo",
          active: false,
          foreground: { pid: 902, name: "zsh", argv: ["-zsh"], cwd: projectDir },
        },
      ],
      { "t-work": "Launch helper and background test run." },
    );

    const service = new ChatService(muxer);
    const chat = await service.getPaneChat("t-work");

    // Verify tasks[] populated & sorted with active running task first
    expect(chat.tasks).toBeDefined();
    expect(chat.tasks?.length).toBe(2);
    expect(chat.tasks?.[0]?.id).toBe("helper_audit_1");
    expect(chat.tasks?.[0]?.state).toBe("runs");
    expect(chat.tasks?.[0]?.talks).toBe(true);
    expect(chat.tasks?.[0]?.kind).toBe("helper");
    expect(chat.tasks?.[0]?.step).toContain("Read");
    expect(chat.tasks?.[0]?.model).toBe("Haiku 4.5");

    expect(chat.tasks?.[1]?.id).toBe("bg_build_1");
    expect(chat.tasks?.[1]?.state).toBe("failed");
    expect(chat.tasks?.[1]?.talks).toBeUndefined();

    // Verify rich note variants preserved
    const notes = chat.entries.filter((e) => e.type === "note");
    const summaryNote = notes.find((n) => n.of === "summary");
    expect(summaryNote?.tokens).toEqual({ before: 120_000, after: 18_000 });
    expect(summaryNote?.text).toContain("Compacted conversation context");

    const taskNote = notes.find((n) => n.of === "task");
    expect(taskNote?.title).toBe("bun run build");
    expect(taskNote?.ended).toBe("failed");
    expect(taskNote?.text).toContain("Build failed on syntax error");

    const stopNote = notes.find((n) => n.of === "stop");
    expect(stopNote).toBeDefined();

    const failedNote = notes.find((n) => n.failed === true && !n.of);
    expect(failedNote?.text).toContain("Upstream rate limit exceeded");

    // Verify getHelperChat resolves child subagent transcript
    const helperChat = await service.getHelperChat("t-work", "helper_audit_1");
    expect(helperChat.from).toBe("record");
    expect(helperChat.helper).toBe("helper_audit_1");
    expect(helperChat.task?.id).toBe("helper_audit_1");
    expect(helperChat.entries.some((e) => e.type === "text" && e.text.includes("Subagent styles audit complete"))).toBe(true);

    // Unknown task id returns 404 ChatServiceError
    let missingErr: unknown;
    try {
      await service.getHelperChat("t-work", "no_such_task");
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr).toBeInstanceOf(ChatServiceError);
    expect((missingErr as ChatServiceError).status).toBe(404);

    // Unsupported agent (plain shell) returns 404 ChatServiceError
    let unsupportedErr: unknown;
    try {
      await service.getHelperChat("t-shell", "helper_audit_1");
    } catch (err) {
      unsupportedErr = err;
    }
    expect(unsupportedErr).toBeInstanceOf(ChatServiceError);
    expect((unsupportedErr as ChatServiceError).status).toBe(404);
  });
});

describe("ChatService.listCommands and free-text question replies", () => {
  it("lists slash commands with 30s TTL caching, filters non-slash signs, and handles plain shells & 404", async () => {
    const root = makeTempDir("tunn-chat-cmds-");
    const claudeHome = join(root, "claude-home");
    const codexHome = join(root, "codex-home");
    const projectDir = join(root, "demo-app");
    mkdirSync(join(projectDir, ".claude", "commands"), { recursive: true });
    mkdirSync(join(codexHome, "skills", "my-skill"), { recursive: true });
    setTempEnv("CLAUDE_CONFIG_DIR", claudeHome);
    setTempEnv("CODEX_HOME", codexHome);

    writeFileSync(
      join(projectDir, ".claude", "commands", "deploy-check.md"),
      "---\ndescription: Verify release checklist before deploy\n---\nRun checks\n",
    );
    writeFileSync(
      join(codexHome, "skills", "my-skill", "SKILL.md"),
      "---\nname: my-skill\ndescription: Dollar-sign Codex skill\n---\nBody\n",
    );

    const muxer = new MemoryMuxer(
      [
        {
          id: "t-claude",
          title: "claude",
          app: "claude",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: projectDir,
          cwd_label: "demo-app",
          active: true,
          foreground: { pid: 1001, name: "claude", argv: ["claude"], cwd: projectDir },
        },
        {
          id: "t-codex",
          title: "codex",
          app: "codex",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: projectDir,
          cwd_label: "demo-app",
          active: false,
          foreground: { pid: 1002, name: "codex", argv: ["codex"], cwd: projectDir },
        },
        {
          id: "t-shell",
          title: "zsh",
          app: "",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: projectDir,
          cwd_label: "demo-app",
          active: false,
          foreground: { pid: 1003, name: "zsh", argv: ["-zsh"], cwd: projectDir },
        },
      ],
      {},
    );

    const service = new ChatService(muxer);

    // Claude commands include built-ins and project custom commands
    const claudeCmds = await service.listCommands("t-claude");
    expect(claudeCmds.commands.some((c) => c.name === "compact")).toBe(true);
    expect(claudeCmds.commands.some((c) => c.name === "plan")).toBe(true);
    expect(
      claudeCmds.commands.find((c) => c.name === "deploy-check")?.about,
    ).toBe("Verify release checklist before deploy");

    // Verify 30s TTL cache serves cached result even after disk changes
    writeFileSync(
      join(projectDir, ".claude", "commands", "after-cache.md"),
      "---\ndescription: Added after cache\n---\n",
    );
    const cachedAgain = await service.listCommands("t-claude");
    expect(cachedAgain.commands.some((c) => c.name === "after-cache")).toBe(false);

    // Codex commands include slash built-ins and `$`-signed skills
    const codexCmds = await service.listCommands("t-codex");
    expect(codexCmds.commands.some((c) => c.name === "compact" && c.sign === undefined)).toBe(true);
    expect(codexCmds.commands.some((c) => c.name === "my-skill" && c.sign === "$")).toBe(true);

    // Plain shell returns empty list
    expect(await service.listCommands("t-shell")).toEqual({ commands: [] });

    // Unknown pane throws 404
    let missingErr: unknown;
    try {
      await service.listCommands("no-such-pane");
    } catch (err) {
      missingErr = err;
    }
    expect(missingErr).toBeInstanceOf(ChatServiceError);
    expect((missingErr as ChatServiceError).status).toBe(404);
  });

  it("submits free-text answer_text via agent.press (options: []) and falls back to sendInput submit when press is unavailable", async () => {
    const askScreenStep0 = [
      "────────────────────────────────────────────────────────────────────────────────",
      " Ask · Strategy",
      "",
      " Which storage strategy should we use?",
      " ❯ 1. Dual-write with backfill",
      "   2. In-place cutover",
      "   3. Type something else",
      "",
      " Enter to select · Esc to cancel",
    ].join("\n");

    const askScreenStep1 = askScreenStep0
      .replace(" ❯ 1. Dual-write with backfill", "   1. Dual-write with backfill")
      .replace("   2. In-place cutover", " ❯ 2. In-place cutover");

    const askScreenStep2 = askScreenStep0
      .replace(" ❯ 1. Dual-write with backfill", "   1. Dual-write with backfill")
      .replace("   3. Type something else", " ❯ 3. Type something else");

    const askScreenStep3 = askScreenStep2.replace(
      " ❯ 3. Type something else",
      " ❯ 3. Use Redis TTL store",
    );

    const steps = [askScreenStep0, askScreenStep1, askScreenStep2, askScreenStep3];
    let stepIdx = 0;

    const muxer = new MemoryMuxer(
      [
        {
          id: "t-ask",
          title: "claude",
          app: "claude",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: "/tmp",
          cwd_label: "tmp",
          active: true,
          foreground: { pid: 1010, name: "claude", argv: ["claude"], cwd: "/tmp" },
        },
        {
          id: "t-plain",
          title: "zsh",
          app: "",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: "/tmp",
          cwd_label: "tmp",
          active: false,
          foreground: { pid: 1011, name: "zsh", argv: ["-zsh"], cwd: "/tmp" },
        },
      ],
      { "t-ask": askScreenStep0 },
    );

    muxer.sendInput = async (tabId, req) => {
      muxer.inputs.push({ id: tabId, req });
      if (tabId === "t-ask" && stepIdx < steps.length - 1) {
        stepIdx++;
        muxer.screens["t-ask"] = steps[stepIdx]!;
      }
      return { ok: true };
    };

    const service = new ChatService(muxer);

    // Free-text answer navigates down twice to row 3 ("Type something."), pastes text, then presses Enter
    await service.sendAction("t-ask", { answer_text: "Use Redis TTL store" });
    expect(muxer.inputs.map((i) => i.req)).toEqual([
      { keys: ["Down"] },
      { keys: ["Down"] },
      { text: "Use Redis TTL store" },
      { keys: ["Enter"] },
    ]);

    // Passing option_id alongside answer_text also works via Ovis press(options: [], text)
    stepIdx = 0;
    muxer.screens["t-ask"] = askScreenStep0;
    muxer.inputs = [];
    await service.sendAction("t-ask", { option_id: "3", answer_text: "Use Redis TTL store" });
    expect(muxer.inputs.map((i) => i.req)).toEqual([
      { keys: ["Down"] },
      { keys: ["Down"] },
      { text: "Use Redis TTL store" },
      { keys: ["Enter"] },
    ]);

    // Fallback when agent.press is unavailable sends { text, submit: true }
    muxer.inputs = [];
    await service.sendAction("t-plain", { answer_text: "Custom plain reply" });
    expect(muxer.inputs).toEqual([
      { id: "t-plain", req: { text: "Custom plain reply", submit: true } },
    ]);
  });
});

describe("ChatService live agent.runs(screen, recorded) merge and model switching", () => {
  it("merges live screen runs with recorded context and populates runs on fresh panes without transcript", async () => {
    const root = makeTempDir("tunn-chat-live-runs-");
    const codexHome = join(root, "codex-home");
    const projectDir = join(root, "live-runs-repo");
    const sessionsDir = join(codexHome, "sessions", "2027", "01", "01");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    setTempEnv("CODEX_HOME", codexHome);

    const threadId = "12121212-3434-5656-7878-909090909090";
    const rolloutPath = join(sessionsDir, `rollout-2027-01-01T06-00-00-${threadId}.jsonl`);
    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: "2027-01-01T06:00:00.000Z",
          type: "session_meta",
          payload: { id: threadId, cwd: projectDir, source: "cli" },
        }),
        JSON.stringify({
          timestamp: "2027-01-01T06:00:01.000Z",
          type: "turn_context",
          payload: { model: "gpt-5.3", effort: "low" },
        }),
        JSON.stringify({
          timestamp: "2027-01-01T06:00:02.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { total_tokens: 20_000, input_tokens: 18_000, output_tokens: 2_000, cached_input_tokens: 0 },
              model_context_window: 200_000,
            },
          },
        }),
        JSON.stringify({
          timestamp: "2027-01-01T06:00:03.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Check live screen model merge." }],
          },
        }),
      ].join("\n") + "\n",
    );

    const db = new Database(join(codexHome, "state_5.sqlite"));
    db.run(`CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      cwd TEXT NOT NULL,
      source TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`);
    db.run(
      "INSERT INTO threads (id, rollout_path, cwd, source, archived, updated_at) VALUES (?, ?, ?, ?, 0, ?)",
      [threadId, rolloutPath, projectDir, "cli", Date.now()],
    );
    db.close();

    const emptyFolder = join(root, "fresh-empty-repo");
    mkdirSync(emptyFolder, { recursive: true });

    const codexLiveScreen = [
      "Check live screen model merge.",
      "────────────────────────────────────────",
      "› Ask Codex to do anything",
      "  gpt-5.4 high · 90% left · ~/live-runs-repo",
    ].join("\n");

    const freshClaudeScreen = [
      "▝▜█████▀  Opus 4.6 with high effort · Claude Max",
      "────────────────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────────────",
      "  ⏸ plan mode on (shift+tab to cycle)",
    ].join("\n");

    const muxer = new MemoryMuxer(
      [
        {
          id: "p-codex",
          title: "codex",
          app: "codex",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: projectDir,
          cwd_label: "live-runs-repo",
          active: true,
          status: { state: "idle" },
          foreground: { pid: 101, name: "codex", argv: ["codex"], cwd: projectDir },
        },
        {
          id: "p-fresh-claude",
          title: "claude",
          app: "claude",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: emptyFolder,
          cwd_label: "fresh-empty-repo",
          active: false,
          status: { state: "idle" },
          foreground: { pid: 102, name: "claude", argv: ["claude"], cwd: emptyFolder },
        },
      ],
      {
        "p-codex": codexLiveScreen,
        "p-fresh-claude": freshClaudeScreen,
      },
    );

    const service = new ChatService(muxer);

    // 1. Live screen model & effort override stale recorded values while preserving recorded context
    const codexChat = await service.getPaneChat("p-codex");
    expect(codexChat.from).toBe("record");
    expect(codexChat.runs?.model).toEqual({ id: "gpt-5.4", name: "GPT-5.4" });
    expect(codexChat.runs?.effort).toBe("high");
    expect(codexChat.runs?.context).toEqual({ used: 20_000, window: 200_000 });

    // 2. Fresh pane with no transcript still gets live runs from screen
    setTempEnv("CLAUDE_CONFIG_DIR", join(root, "empty-claude-home"));
    const freshChat = await service.getPaneChat("p-fresh-claude");
    expect(freshChat.from).toBe("none");
    expect(freshChat.runs?.model).toEqual({ id: "claude-opus-4-6", name: "Opus 4.6" });
    expect(freshChat.runs?.effort).toBe("high");
    expect(freshChat.runs?.plans).toBe(true);
  });

  it("lists models, rejects 409 busy and 400 invalid model/effort, and confirms agent.models.change with press + done", async () => {
    const realClaude = agentOf("claude")!;
    const mockModels = [
      { id: "claude-opus-4-6", name: "Opus 4.6", efforts: ["low", "medium", "high"], usual: "high" },
      { id: "claude-sonnet-4-6", name: "Sonnet 4.6", efforts: ["low", "medium"], usual: "medium" },
    ];

    const stubClaude: Agent = {
      ...realClaude,
      runs: (screen, recorded) => {
        if (screen.includes("⎿ Set model to Opus 4.6")) {
          return { ...recorded, model: { id: "claude-opus-4-6", name: "Opus 4.6" }, effort: "high" };
        }
        return realClaude.runs ? realClaude.runs(screen, recorded) : (recorded ?? {});
      },
      models: {
        ...realClaude.models!,
        list: async () => mockModels,
      },
    };

    const confirmScreen = [
      "────────────────────────────────────────────────────────────────────────────────",
      " Switch model?",
      "",
      " ❯ 1. Yes, switch to Opus 4.6",
      "   2. No, keep current model",
      "",
      " Enter to select · Esc to cancel",
    ].join("\n");

    const doneScreen = [
      "❯ /model claude-opus-4-6",
      "  ⎿ Set model to Opus 4.6 and saved as default",
    ].join("\n");

    let screenStep = 0;
    const inputs: MuxerInputRequest[] = [];
    const tabs: MuxerTab[] = [
      {
        id: "p-idle",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/tmp/demo",
        cwd_label: "demo",
        active: true,
        status: { state: "idle" },
        foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/tmp/demo" },
      },
      {
        id: "p-busy",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/tmp/demo",
        cwd_label: "demo",
        active: false,
        status: { state: "working" },
        foreground: { pid: 202, name: "claude", argv: ["claude"], cwd: "/tmp/demo" },
      },
      {
        id: "p-shell",
        title: "zsh",
        app: "",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/tmp/demo",
        cwd_label: "demo",
        active: false,
        foreground: { pid: 203, name: "zsh", argv: ["-zsh"], cwd: "/tmp/demo" },
      },
    ];

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/test.sock",
      async listTabs() {
        return { muxer: "memory", tabs };
      },
      async getScreen(tabId) {
        if (tabId === "p-idle") {
          if (screenStep === 0) {
            return {
              id: tabId,
              ansi: true,
              screen: [
                "▝▜██▀  Sonnet 4.6 with medium effort · Pro",
                "────────────────────────────────────────────────────────────────────────────────",
                "❯ ",
                "────────────────────────────────────────────────────────────────────────────────",
                "  ? for shortcuts",
              ].join("\n"),
            };
          }
          if (screenStep === 1) return { id: tabId, ansi: true, screen: confirmScreen };
          return { id: tabId, ansi: true, screen: doneScreen };
        }
        return { id: tabId, ansi: true, screen: "" };
      },
      async sendInput(_tabId, req) {
        inputs.push(req);
        screenStep++;
        return { ok: true };
      },
    };

    const service = new ChatService(muxer, {
      modelPollMs: 5,
      modelPollMax: 6,
      resolveAgent: (tab) =>
        tab.app === "claude"
          ? { info: { id: "claude", name: "Claude Code" }, agent: stubClaude }
          : { info: null, agent: undefined },
    });

    // listModels on supported agent vs plain shell
    const listed = await service.listModels("p-idle");
    expect(listed.supported).toBe(true);
    expect(listed.keeps).toBe(true);
    expect(listed.models).toHaveLength(2);

    const shellListed = await service.listModels("p-shell");
    expect(shellListed).toEqual({ supported: false, models: [] });

    // 409 while working
    let err: unknown;
    try {
      await service.changeModel("p-busy", { model: "claude-opus-4-6" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatServiceError);
    expect((err as ChatServiceError).status).toBe(409);

    // 400 when neither/both provided
    err = undefined;
    try {
      await service.changeModel("p-idle", {});
    } catch (e) {
      err = e;
    }
    expect((err as ChatServiceError).status).toBe(400);

    err = undefined;
    try {
      await service.changeModel("p-idle", { model: "claude-opus-4-6", effort: "high" });
    } catch (e) {
      err = e;
    }
    expect((err as ChatServiceError).status).toBe(400);

    // 400 on unknown model
    err = undefined;
    try {
      await service.changeModel("p-idle", { model: "nonexistent-model" });
    } catch (e) {
      err = e;
    }
    expect((err as ChatServiceError).status).toBe(400);

    // 400 on unsupported effort for active Sonnet 4.6 (only low/medium)
    err = undefined;
    try {
      await service.changeModel("p-idle", { effort: "xhigh" });
    } catch (e) {
      err = e;
    }
    expect((err as ChatServiceError).status).toBe(400);

    // 400 on unsupported agent
    err = undefined;
    try {
      await service.changeModel("p-shell", { model: "claude-opus-4-6" });
    } catch (e) {
      err = e;
    }
    expect((err as ChatServiceError).status).toBe(400);

    // Successful changeModel with press confirmation + done match + updated runs
    const res = await service.changeModel("p-idle", { model: "claude-opus-4-6" });
    expect(res.ok).toBe(true);
    expect(res.confirmed).toBe(true);
    expect(res.runs?.model).toEqual({ id: "claude-opus-4-6", name: "Opus 4.6" });
    expect(inputs[0]).toEqual({ text: "/model claude-opus-4-6", submit: true });
    expect(inputs[1]).toEqual({ keys: ["Enter"] });
  });

  it("changeModel accepts matching conversation on fresh+begun windows and rejects genuine mismatches with 409", async () => {
    const root = makeTempDir("tunn-chat-fresh-model-");
    const begunPath = join(root, "transcript_full.jsonl");
    let claimMode: "begun" | "empty" = "begun";

    const tab: MuxerTab = {
      id: "p-fresh",
      title: "agy",
      app: "agy",
      workspace: "ws-1",
      workspace_label: "dev",
      cwd: root,
      cwd_label: "demo",
      active: true,
      status: { state: "idle" },
      foreground: { pid: 4101, name: "agy", argv: ["agy"], cwd: root },
    };

    const muxer = new MemoryMuxer([tab], {
      "p-fresh": "Gemini Carbon · medium",
    });
    const origSend = muxer.sendInput.bind(muxer);
    muxer.sendInput = async (id, input) => {
      const res = await origSend(id, input);
      if (input.text?.includes("gemini-pro-orchestrator-neon")) {
        muxer.screens["p-fresh"] = "Switched to Gemini Neon · medium";
      }
      return res;
    };

    const stubAgy: Agent = {
      id: "agy",
      name: "Antigravity",
      runs: (screen) =>
        screen.includes("Gemini Neon")
          ? { model: { id: "gemini-pro-orchestrator-neon", name: "Gemini Neon" }, effort: "medium" }
          : { model: { id: "gemini-4-carbon", name: "Gemini Carbon" }, effort: "medium" },
      models: {
        list: async () => [
          { id: "gemini-4-carbon", name: "Gemini Carbon", efforts: ["low", "medium", "high"], usual: "medium" },
          { id: "gemini-pro-orchestrator-neon", name: "Gemini Neon", efforts: ["low", "medium", "high"], usual: "medium" },
        ],
        change: (to) => ({
          words: "model" in to ? `/model ${to.model}` : `/effort ${to.effort}`,
          done: /Switched to/i,
        }),
      },
      records: {
        of: async () => [],
        own: async () => (claimMode === "begun" ? ({ begun: begunPath } as unknown as string) : undefined),
        read: async () => ({ entries: [], before: null, after: "", shown: [] }),
        mark: async () => "",
        detail: async () => null,
        about: async () => null,
      },
    };

    const service = new ChatService(muxer, {
      modelPollMs: 1,
      modelPollMax: 5,
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: stubAgy }),
    });

    // getPaneChat reports conversation from fresh+begun
    const chat = await service.getPaneChat("p-fresh");
    expect(chat.from).toBe("record");
    expect(chat.entries).toEqual([]);
    expect(chat.conversation).toBe("transcript_full.jsonl");

    // Matching req.conversation succeeds instead of throwing 409
    const switched = await service.changeModel("p-fresh", {
      model: "gemini-pro-orchestrator-neon",
      conversation: "transcript_full.jsonl",
    });
    expect(switched.ok).toBe(true);
    expect(switched.confirmed).toBe(true);
    expect(switched.runs?.model).toEqual({
      id: "gemini-pro-orchestrator-neon",
      name: "Gemini Neon",
    });

    // Mismatched req.conversation still rejects with 409 code "conversation"
    let mismatchErr: unknown;
    try {
      await service.changeModel("p-fresh", {
        model: "gemini-4-carbon",
        conversation: "other-session.jsonl",
      });
    } catch (e) {
      mismatchErr = e;
    }
    expect(mismatchErr).toBeInstanceOf(ChatServiceError);
    expect((mismatchErr as ChatServiceError).status).toBe(409);
    expect((mismatchErr as ChatServiceError).code).toBe("conversation");

    // When begun is gone (actual conversation === null), non-empty req.conversation rejects with 409
    claimMode = "empty";
    let goneErr: unknown;
    try {
      await service.changeModel("p-fresh", {
        model: "gemini-4-carbon",
        conversation: "transcript_full.jsonl",
      });
    } catch (e) {
      goneErr = e;
    }
    expect(goneErr).toBeInstanceOf(ChatServiceError);
    expect((goneErr as ChatServiceError).status).toBe(409);
    expect((goneErr as ChatServiceError).code).toBe("conversation");
  });
});

describe("ChatService live agent.suggestion(screen) extraction", () => {
  it("returns trimmed suggestion when idle/done and omits when working, blocked, empty, or throwing", async () => {
    const root = makeTempDir("tunn-chat-suggest-");
    let mode: "idle" | "working" | "blocked" | "empty" | "throws" = "idle";

    const tab: MuxerTab = {
      id: "s1",
      title: "claude",
      app: "claude",
      workspace: "ws-1",
      workspace_label: "dev",
      cwd: root,
      cwd_label: "demo",
      active: true,
      status: { state: "idle" },
      foreground: { pid: 901, name: "claude", argv: ["claude"], cwd: root },
    };

    const muxer = new MemoryMuxer([tab], {
      s1: "PROPOSED:   Run bun test and inspect coverage  ",
    });

    const stubAgent: Agent = {
      id: "claude",
      name: "Claude Code",
      suggestion: (scr) => {
        if (mode === "throws") throw new Error("screen parse boom");
        if (mode === "empty") return "   ";
        return scr.split("PROPOSED:")[1] ?? null;
      },
      question: () =>
        mode === "blocked"
          ? {
              text: "Approve?",
              about: null,
              many: false,
              write: false,
              options: [{ id: "yes", label: "Yes", detail: null }],
            }
          : null,
    };

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "claude", name: "Claude Code" }, agent: stubAgent }),
    });

    // Idle pane -> trimmed suggestion included
    const idleChat = await service.getPaneChat("s1");
    expect(idleChat.suggestion).toBe("Run bun test and inspect coverage");

    // Working pane -> suggestion omitted
    mode = "working";
    tab.status = { state: "working" };
    const workingChat = await service.getPaneChat("s1");
    expect(workingChat.suggestion).toBeUndefined();

    // Blocked pane (pending question) -> suggestion omitted
    mode = "blocked";
    tab.status = { state: "idle" };
    const blockedChat = await service.getPaneChat("s1");
    expect(blockedChat.question).not.toBeNull();
    expect(blockedChat.suggestion).toBeUndefined();

    // Whitespace-only suggestion -> omitted
    mode = "empty";
    const emptyChat = await service.getPaneChat("s1");
    expect(emptyChat.suggestion).toBeUndefined();

    // Throwing suggestion parser -> safely omitted
    mode = "throws";
    const throwingChat = await service.getPaneChat("s1");
    expect(throwingChat.suggestion).toBeUndefined();
  });
});

describe("ChatService upload root resolution and atomic collision naming", () => {
  const makeMuxer = () =>
    new MemoryMuxer(
      [
        {
          id: "u1",
          title: "claude",
          app: "claude",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: "/tmp/demo",
          cwd_label: "demo",
          active: true,
          status: { state: "idle" },
          foreground: { pid: 501, name: "claude", argv: ["claude"], cwd: "/tmp/demo" },
        },
      ],
      {},
    );

  it("resolves default upload root to ~/.cache/tunn.sh/uploads and honors TUNN_CHAT_UPLOAD_DIR and options.uploadRootDir", async () => {
    const root = makeTempDir("tunn-chat-upload-env-");
    const envDir = join(root, "from-env");
    const explicitDir = join(root, "from-option");
    const defaultExpected = join(homedir(), ".cache", "tunn.sh", "uploads");

    setTempEnv("TUNN_CHAT_UPLOAD_DIR", undefined);
    expect(resolveUploadRootDir()).toBe(defaultExpected);
    expect(new ChatService(makeMuxer()).uploadRootDir).toBe(defaultExpected);

    setTempEnv("TUNN_CHAT_UPLOAD_DIR", "   ");
    expect(resolveUploadRootDir()).toBe(defaultExpected);
    expect(new ChatService(makeMuxer()).uploadRootDir).toBe(defaultExpected);

    setTempEnv("TUNN_CHAT_UPLOAD_DIR", `  ${envDir}  `);
    const fixedNow = new Date(2027, 0, 5, 14, 35, 2);
    const envService = new ChatService(makeMuxer(), { now: () => fixedNow });
    expect(envService.uploadRootDir).toBe(envDir);

    const uploaded = await envService.uploadFile("u1", "notes.txt", new TextEncoder().encode("env-override"));
    expect(uploaded.path).toBe(join(envDir, "2027-01-05", "notes.txt"));
    expect(uploaded.name).toBe("notes.txt");
    expect(readFileSync(uploaded.path, "utf8")).toBe("env-override");

    const explicitService = new ChatService(makeMuxer(), { uploadRootDir: explicitDir });
    expect(explicitService.uploadRootDir).toBe(explicitDir);
  });

  it("saves into <yyyy-mm-dd>, resolves collisions via -HHMMSS / -HHMMSS-2 / hex fallback preserving extension, and keeps parent dir permissions intact", async () => {
    const root = makeTempDir("tunn-chat-upload-collision-");
    const parentCache = join(root, "tunn.sh");
    mkdirSync(parentCache, { recursive: true, mode: 0o755 });
    chmodSync(parentCache, 0o755);
    const uploadRoot = join(parentCache, "uploads");

    const fixedNow = new Date(2027, 0, 5, 14, 35, 2);
    expect(formatUploadDateDir(fixedNow)).toBe("2027-01-05");
    const expectedDatedDir = join(uploadRoot, "2027-01-05");

    const service = new ChatService(makeMuxer(), {
      uploadRootDir: uploadRoot,
      now: () => fixedNow,
    });

    const first = await service.uploadFile("u1", "IMG_6543.jpeg", new TextEncoder().encode("first"));
    expect(first.path).toBe(join(expectedDatedDir, "IMG_6543.jpeg"));
    expect(first.name).toBe("IMG_6543.jpeg");
    expect(statSync(first.path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(first.path)).mode & 0o777).toBe(0o700);
    // Parent directory outside uploadRootDir must not be chmodded to 0o700
    expect(statSync(parentCache).mode & 0o777).toBe(0o755);

    const second = await service.uploadFile("u1", "IMG_6543.jpeg", new TextEncoder().encode("second"));
    expect(second.path).toBe(join(expectedDatedDir, "IMG_6543-143502.jpeg"));
    expect(second.name).toBe("IMG_6543-143502.jpeg");
    expect(statSync(second.path).mode & 0o777).toBe(0o600);

    const third = await service.uploadFile("u1", "IMG_6543.jpeg", new TextEncoder().encode("third"));
    expect(third.path).toBe(join(expectedDatedDir, "IMG_6543-143502-2.jpeg"));
    expect(third.name).toBe("IMG_6543-143502-2.jpeg");

    const fourth = await service.uploadFile("u1", "IMG_6543.jpeg", new TextEncoder().encode("fourth"));
    expect(fourth.path).toBe(join(expectedDatedDir, "IMG_6543-143502-3.jpeg"));
    expect(fourth.name).toBe("IMG_6543-143502-3.jpeg");

    expect(readFileSync(first.path, "utf8")).toBe("first");
    expect(readFileSync(second.path, "utf8")).toBe("second");
    expect(readFileSync(third.path, "utf8")).toBe("third");
    expect(readFileSync(fourth.path, "utf8")).toBe("fourth");

    // Extensionless and multi-dot filenames preserve suffix rules cleanly
    const noExt1 = await service.uploadFile("u1", "Makefile", new TextEncoder().encode("m1"));
    const noExt2 = await service.uploadFile("u1", "Makefile", new TextEncoder().encode("m2"));
    const noExt3 = await service.uploadFile("u1", "Makefile", new TextEncoder().encode("m3"));
    expect(noExt1.name).toBe("Makefile");
    expect(noExt2.name).toBe("Makefile-143502");
    expect(noExt3.name).toBe("Makefile-143502-2");

    const multiDot1 = await service.uploadFile("u1", "archive.tar.gz", new TextEncoder().encode("a1"));
    const multiDot2 = await service.uploadFile("u1", "archive.tar.gz", new TextEncoder().encode("a2"));
    expect(multiDot1.name).toBe("archive.tar.gz");
    expect(multiDot2.name).toBe("archive.tar-143502.gz");

    // Exhaust numbered attempts and verify random hex fallback preserves extension
    writeFileSync(join(expectedDatedDir, "burst.log"), "0");
    writeFileSync(join(expectedDatedDir, "burst-143502.log"), "1");
    for (let i = 2; i <= 100; i++) {
      writeFileSync(join(expectedDatedDir, `burst-143502-${i}.log`), String(i));
    }
    const hexFallback = await service.uploadFile("u1", "burst.log", new TextEncoder().encode("hex-payload"));
    expect(dirname(hexFallback.path)).toBe(expectedDatedDir);
    expect(basename(hexFallback.path)).toMatch(/^burst-143502-[0-9a-f]{8}\.log$/);
    expect(hexFallback.name).toBe(basename(hexFallback.path));
    expect(readFileSync(hexFallback.path, "utf8")).toBe("hex-payload");
    expect(statSync(hexFallback.path).mode & 0o777).toBe(0o600);
  });
});

describe("deriveStatus Ovis precedence, agy activity, prev_msg, sentAtByTab grace, and stop keys", () => {
  const RULE = "─".repeat(60);

  const agyIdleScreen = [
    "✦ Done! All unit tests pass.",
    RULE,
    "> ",
    RULE,
    "? for shortcuts                         Gemini 3 Pro (High)",
  ].join("\n");

  const agyIdleWithTasksScreen = [
    "✦ Launched background watcher.",
    RULE,
    "> ",
    RULE,
    "? for shortcuts · 2 task(s) · /tasks    Gemini 3 Pro (High)",
  ].join("\n");

  const agyWorkingScreen = [
    "⠋ Running bun test...",
    RULE,
    "> ",
    RULE,
    "esc to cancel                           Gemini 3 Pro (High)",
  ].join("\n");

  const agyQueuedScreen = [
    "⠋ Applying patch...",
    RULE,
    "> ",
    RULE,
    "Press up to edit queued messages        Gemini 3 Pro (High)",
  ].join("\n");

  function makeAgyTab(status?: MuxerTab["status"], cwd = "/tmp/demo"): MuxerTab {
    return {
      id: "agy-1",
      title: "Antigravity CLI · demo",
      app: "agy",
      workspace: "ws-1",
      workspace_label: "dev",
      cwd,
      cwd_label: "demo",
      active: true,
      ...(status ? { status } : {}),
      foreground: { pid: 4001, name: "agy", argv: ["agy"], cwd },
    };
  }

  it("overrides stale hc working with agy screen ground truth (? for shortcuts vs esc to cancel)", () => {
    const agyAgent = agentOf("agy")!;
    expect(agyAgent).toBeDefined();

    // Stale working from hc + idle agy footer -> idle (no assistant entries) or done (with assistant entries)
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyIdleScreen,
      }),
    ).toBe("idle");

    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyIdleScreen,
        hasCompletedAssistantEntry: true,
      }),
    ).toBe("done");

    // Idle agy footer with background tasks still rests cleanly (no phantom spinner)
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyIdleWithTasksScreen,
        hasCompletedAssistantEntry: true,
      }),
    ).toBe("done");

    // Active agy footer (esc to cancel / queued messages) -> working even if hc says idle
    expect(
      deriveStatus(makeAgyTab({ state: "idle" }), agyAgent, {
        screen: agyWorkingScreen,
      }),
    ).toBe("working");

    expect(
      deriveStatus(makeAgyTab({ state: "idle" }), agyAgent, {
        screen: agyQueuedScreen,
      }),
    ).toBe("working");
  });

  it("enforces full Ovis precedence across hasQuestion, blocked/error, work.activity, screen cross-check, and background.shown", () => {
    const agyAgent = agentOf("agy")!;
    const claudeAgent = agentOf("claude")!;

    // 1. Live question always wins -> blocked
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyWorkingScreen,
        hasQuestion: true,
        workActivity: { type: "activity", working: false, failed: true, at: 1_000, prompt: 900 },
      }),
    ).toBe("blocked");

    // 2. Runtime blocked / error take precedence over work.activity
    expect(
      deriveStatus(makeAgyTab({ state: "blocked" }), agyAgent, {
        screen: agyIdleScreen,
        workActivity: { type: "activity", working: false, at: 1_000, prompt: 900 },
      }),
    ).toBe("blocked");

    expect(
      deriveStatus(makeAgyTab({ state: "error" }), agyAgent, {
        screen: agyWorkingScreen,
        workActivity: { type: "activity", working: true, at: 1_000, prompt: 900 },
      }),
    ).toBe("error");

    // 3a. work.activity.failed === true -> error (overrides stale hc working)
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyIdleScreen,
        workActivity: { type: "activity", working: false, failed: true, at: 1_000, prompt: 900 },
      }),
    ).toBe("error");

    // 3b. work.activity.working === false overrides stale hc working when screen has no spinner
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: "",
        workActivity: { type: "activity", working: false, at: 1_000, prompt: 900 },
        hasCompletedAssistantEntry: true,
      }),
    ).toBe("done");

    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: "",
        workActivity: { type: "activity", working: false, at: 1_000, prompt: 900 },
        hasCompletedAssistantEntry: false,
      }),
    ).toBe("idle");

    // 3c. work.activity.working === false BUT screen explicitly shows esc to cancel -> working
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyWorkingScreen,
        workActivity: { type: "activity", working: false, at: 1_000, prompt: 900 },
        hasCompletedAssistantEntry: true,
      }),
    ).toBe("working");

    // 3d. work.activity.working === false BUT agent.turn(screen).seconds !== null -> working
    const claudeWorkingStub: Agent = {
      ...claudeAgent,
      turn: () => ({ seconds: 7, stops: 0 }),
    };
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), claudeWorkingStub, {
        screen: "working",
        workActivity: { type: "activity", working: false, at: 1_000, prompt: 900 },
      }),
    ).toBe("working");

    // 3e. work.activity.working === true cross-checked against idle screen -> rests instead of phantom working
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyIdleWithTasksScreen,
        workActivity: { type: "activity", working: true, at: 1_000, prompt: 900 },
        hasCompletedAssistantEntry: true,
      }),
    ).toBe("done");

    // 3f. work.activity.working === true with no screen or working screen -> working
    expect(
      deriveStatus(makeAgyTab({ state: "idle" }), agyAgent, {
        screen: "",
        workActivity: { type: "activity", working: true, at: 1_000, prompt: 900 },
      }),
    ).toBe("working");

    // 4. Claude background.shown(screen) === true with no active turn timer overrides stale hc working
    const claudeBgIdleScreen = [
      "● Started the watcher in the background.",
      "────────────────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────────────",
      "  1 shell · /tasks",
    ].join("\n");
    expect(claudeAgent.background?.shown?.(claudeBgIdleScreen)).toBe(true);
    expect(
      deriveStatus(
        {
          id: "c-bg",
          title: "claude",
          app: "claude",
          workspace: "ws-1",
          workspace_label: "dev",
          cwd: "/tmp/demo",
          cwd_label: "demo",
          active: true,
          status: { state: "working" },
          foreground: { pid: 4002, name: "claude", argv: ["claude"], cwd: "/tmp/demo" },
        },
        claudeAgent,
        {
          screen: claudeBgIdleScreen,
          hasCompletedAssistantEntry: true,
        },
      ),
    ).toBe("done");

    // Fresh-submission grace: holds working within 1_000ms when sentAt > workActivity.at
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyIdleScreen,
        workActivity: { type: "activity", working: false, at: 10_000, prompt: 9_000 },
        hasCompletedAssistantEntry: true,
        sentAt: 12_000,
        nowMs: 12_000 + FRESH_SUBMIT_GRACE_MS - 1,
      }),
    ).toBe("working");

    // After grace expires -> falls back to rest
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyIdleScreen,
        workActivity: { type: "activity", working: false, at: 10_000, prompt: 9_000 },
        hasCompletedAssistantEntry: true,
        sentAt: 12_000,
        nowMs: 12_000 + FRESH_SUBMIT_GRACE_MS,
      }),
    ).toBe("done");

    // If a new turn already finished AFTER sentAt (workActivity.at >= sentAt), grace does not keep working
    expect(
      deriveStatus(makeAgyTab({ state: "working" }), agyAgent, {
        screen: agyIdleScreen,
        workActivity: { type: "activity", working: false, at: 12_400, prompt: 12_050 },
        hasCompletedAssistantEntry: true,
        sentAt: 12_000,
        nowMs: 12_500,
      }),
    ).toBe("done");
  });

  it("omits status_msg on prev_msg: true, resolves agy JSONL work.activity after work loads, and honors sentAtByTab grace end-to-end", async () => {
    const root = makeTempDir("tunn-chat-agy-");
    const agyHome = join(root, "agy-home");
    const sessionId = "99999999-aaaa-bbbb-cccc-dddddddddddd";
    const logDir = join(agyHome, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    setTempEnv("ANTIGRAVITY_APP_DATA_DIR", agyHome);

    const tUser = Date.parse("2027-01-01T10:00:00.000Z");
    const tDone = Date.parse("2027-01-01T10:00:05.000Z");
    const transcriptPath = join(logDir, "transcript_full.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(tUser).toISOString(),
          content: "<USER_REQUEST>\nCheck the build status\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: new Date(tDone).toISOString(),
          content: "Build is green and all checks passed.",
          model: "gemini-3-pro",
          tool_calls: [],
        }),
      ].join("\n") + "\n",
    );

    const prevMsgTab = makeAgyTab(
      {
        state: "working",
        msg: "Build is green and all checks passed.",
        prev_msg: true,
      },
      root,
    );
    const liveMsgTab: MuxerTab = {
      ...makeAgyTab(
        {
          state: "working",
          msg: "Running live verification",
          prev_msg: false,
        },
        root,
      ),
      id: "agy-live",
      foreground: { pid: 4002, name: "agy", argv: ["agy"], cwd: root },
    };
    const absentPrevMsgTab: MuxerTab = {
      ...makeAgyTab(
        {
          state: "working",
          msg: "Compiling bundle",
        },
        root,
      ),
      id: "agy-absent",
      foreground: { pid: 4003, name: "agy", argv: ["agy"], cwd: root },
    };

    const muxer = new MemoryMuxer(
      [prevMsgTab, liveMsgTab, absentPrevMsgTab],
      {
        // Even with empty screen, an owned agy transcript resolves JSONL work.activity.working === false to override stale working
        "agy-1": "",
        "agy-live": agyWorkingScreen,
        "agy-absent": agyWorkingScreen,
      },
    );

    const realAgy = agentOf("agy")!;
    const agyWithOwnedLock: Agent = {
      ...realAgy,
      records: {
        ...realAgy.records!,
        own: async (running) => (running.processes[0]?.pid === 4001 ? transcriptPath : undefined),
      },
    };

    let nowMs = tDone + 5_000;
    const service = new ChatService(muxer, {
      now: () => new Date(nowMs),
      resolveAgent: () => ({
        info: { id: realAgy.id, name: realAgy.name },
        agent: agyWithOwnedLock,
      }),
    });

    // listPanes omits status_msg when prev_msg === true and preserves when false/absent
    const panesBefore = await service.listPanes();
    const byIdBefore = new Map(panesBefore.panes.map((p) => [p.id, p]));
    expect(byIdBefore.get("agy-1")?.status_msg).toBeUndefined();
    expect(byIdBefore.get("agy-live")?.status_msg).toBe("Running live verification");
    expect(byIdBefore.get("agy-absent")?.status_msg).toBe("Compiling bundle");

    // getPaneChat resolves work.activity first -> overrides stale working to "done" AND omits prev_msg
    const chatIdle = await service.getPaneChat("agy-1");
    expect(chatIdle.from).toBe("record");
    expect(chatIdle.pane.status).toBe("done");
    expect(chatIdle.pane.status_msg).toBeUndefined();

    // After getPaneChat cached transcript, listPanes also reflects resting status (not stale working)
    const panesCached = await service.listPanes();
    expect(panesCached.panes.find((p) => p.id === "agy-1")?.status).toBe("idle");

    // Live working tab preserves status_msg, stays working, and never steals agy-1's owned transcript
    const chatLive = await service.getPaneChat("agy-live");
    expect(chatLive.from).toBe("none");
    expect(chatLive.pane.status).toBe("working");
    expect(chatLive.pane.status_msg).toBe("Running live verification");

    // sendMessage records sentAtByTab -> holds "working" during 1_000ms grace while JSONL hasn't flushed
    await service.sendMessage("agy-1", "Run another check");
    nowMs += 400;
    const chatInGrace = await service.getPaneChat("agy-1");
    expect(chatInGrace.pane.status).toBe("working");

    // Past 1_000ms grace -> reverts cleanly to "done" when JSONL still has old finished turn
    nowMs += 700;
    const chatAfterGrace = await service.getPaneChat("agy-1");
    expect(chatAfterGrace.pane.status).toBe("done");
  });

  it("handles sendAction({ interrupt: true }) using agent.stop(screen), Escape default, and Ctrl-C fallback only for unknown or ctrl-c agents", async () => {
    const agyAgent = agentOf("agy")!;
    const opencodeAgent = agentOf("opencode")!;
    const hermesAgent = agentOf("hermes")!;
    const geminiAgent = agentOf("gemini")!;

    const customStopAgent = (id: string, stopFn: Agent["stop"]): Agent => ({
      id,
      name: id,
      stop: stopFn,
    });

    const tabs: MuxerTab[] = [
      makeAgyTab({ state: "working" }),
      {
        id: "t-opencode",
        title: "opencode",
        app: "opencode",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/tmp",
        cwd_label: "tmp",
        active: false,
        foreground: { pid: 5001, name: "opencode", argv: ["opencode"], cwd: "/tmp" },
      },
      {
        id: "t-hermes-busy",
        title: "hermes",
        app: "hermes",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/tmp",
        cwd_label: "tmp",
        active: false,
      },
      {
        id: "t-hermes-idle",
        title: "hermes",
        app: "hermes",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/tmp",
        cwd_label: "tmp",
        active: false,
      },
      {
        id: "t-gemini-idle",
        title: "gemini",
        app: "gemini",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/tmp",
        cwd_label: "tmp",
        active: false,
      },
      {
        id: "t-shell",
        title: "zsh",
        app: "",
        workspace: "ws-1",
        workspace_label: "dev",
        cwd: "/tmp",
        cwd_label: "tmp",
        active: false,
        foreground: { pid: 5009, name: "zsh", argv: ["-zsh"], cwd: "/tmp" },
      },
    ];

    const muxer = new MemoryMuxer(tabs, {
      "agy-1": agyWorkingScreen,
      "t-opencode": "opencode running",
      "t-hermes-busy": "working",
      "t-hermes-idle": "at rest",
      "t-gemini-idle": "gemini prompt at rest",
      "t-shell": "$ sleep 100",
    });

    const service = new ChatService(muxer, {
      resolveAgent: (tab) => {
        if (tab.id === "agy-1") return { info: { id: "agy", name: "Antigravity" }, agent: agyAgent };
        if (tab.id === "t-opencode") return { info: { id: "opencode", name: "OpenCode" }, agent: opencodeAgent };
        if (tab.id === "t-hermes-busy") {
          return {
            info: { id: "hermes", name: hermesAgent.name },
            agent: customStopAgent("hermes", () => "ctrl+c"),
          };
        }
        if (tab.id === "t-hermes-idle") {
          return {
            info: { id: "hermes", name: hermesAgent.name },
            agent: customStopAgent("hermes", () => null),
          };
        }
        if (tab.id === "t-gemini-idle") {
          return {
            info: { id: "gemini", name: geminiAgent.name },
            agent: geminiAgent,
          };
        }
        return { info: null, agent: undefined };
      },
    });

    // agy (default stop = "esc") -> Escape key, NOT Ctrl-C
    await service.sendAction("agy-1", { interrupt: true });
    expect(muxer.inputs.at(-1)).toEqual({ id: "agy-1", req: { keys: ["Escape"] } });

    // opencode (stop = () => "esc esc") -> double Escape
    await service.sendAction("t-opencode", { interrupt: true });
    expect(muxer.inputs.at(-1)).toEqual({ id: "t-opencode", req: { keys: ["Escape", "Escape"] } });

    // hermes while working (stop -> "ctrl+c") -> explicit interrupt: true
    await service.sendAction("t-hermes-busy", { interrupt: true });
    expect(muxer.inputs.at(-1)).toEqual({ id: "t-hermes-busy", req: { interrupt: true } });

    // hermes / gemini at rest (stop -> null) -> safe no-op, never sends Ctrl-C
    const countBeforeIdleStop = muxer.inputs.length;
    await service.sendAction("t-hermes-idle", { interrupt: true });
    await service.sendAction("t-gemini-idle", { interrupt: true });
    expect(muxer.inputs.length).toBe(countBeforeIdleStop);

    // Unknown agent (plain shell) -> falls back to interrupt: true
    await service.sendAction("t-shell", { interrupt: true });
    expect(muxer.inputs.at(-1)).toEqual({ id: "t-shell", req: { interrupt: true } });

    // Missing tab -> 404 ChatServiceError
    let missingErr: unknown = null;
    try {
      await service.sendAction("missing-tab", { interrupt: true });
    } catch (e) {
      missingErr = e;
    }
    expect(missingErr).toBeInstanceOf(ChatServiceError);
    expect((missingErr as ChatServiceError).status).toBe(404);
  });
});


describe("ChatService transcript ownership, fresh pane isolation, and screen hygiene", () => {
  type RecordFixture = {
    shown: string[];
    entries: Array<{ type: "user"; id: string; at: number; text: string; files: string[] } | { type: "text"; id: string; at: number; text: string }>;
    runs?: { model?: { id: string; name: string }; effort?: string | null };
    working?: boolean;
    helpers?: Record<string, { entries: Array<{ type: "text"; id: string; at: number; text: string }> }>;
  };

  function makeTab(id: string, pid: number, cwd: string, app = "stub-agent"): MuxerTab {
    return {
      id,
      title: app,
      app,
      workspace: "ws-1",
      workspace_label: "dev",
      cwd,
      cwd_label: basename(cwd),
      active: true,
      status: { state: "idle" },
      foreground: { pid, name: app, argv: [app], cwd },
    };
  }

  function makeStubAgent(opts: {
    id?: string;
    namesAtOnce?: true;
    fixtures: Record<string, RecordFixture>;
    order?: () => string[];
    own?: NonNullable<NonNullable<Agent["records"]>["own"]>;
    unsaid?: Agent["unsaid"];
    since?: Agent["since"];
    said?: Agent["said"];
    written?: Agent["written"];
    typed?: Agent["typed"];
    commands?: Agent["commands"];
    models?: Agent["models"];
  }): Agent {
    const id = opts.id ?? "stub-agent";
    const fixtures = opts.fixtures;
    const lineHooks = opts.typed
      ? {
          input: () => "draft" as const,
          typed: opts.typed,
          ...(opts.written ? { written: opts.written } : {}),
        }
      : {};
    return {
      id,
      name: "Stub Agent",
      ...(opts.namesAtOnce ? { namesAtOnce: true as const } : {}),
      ...(opts.unsaid ? { unsaid: opts.unsaid } : {}),
      ...(opts.since ? { since: opts.since } : {}),
      ...(opts.said ? { said: opts.said } : {}),
      ...(opts.commands ? { commands: opts.commands } : {}),
      ...(opts.models ? { models: opts.models } : {}),
      ...lineHooks,
      records: {
        of: async () => (opts.order ? opts.order() : Object.keys(fixtures)),
        ...(opts.own ? { own: opts.own } : {}),
        known: async (recordPath) => fixtures[recordPath]?.shown ?? [],
        read: async (recordPath) => {
          const direct = fixtures[recordPath];
          if (direct) {
            return {
              entries: direct.entries,
              shown: direct.shown,
              before: null,
              after: "end",
              ...(direct.runs ? { runs: direct.runs } : {}),
            };
          }
          for (const parent of Object.values(fixtures)) {
            const helper = parent.helpers?.[recordPath];
            if (helper) {
              return { entries: helper.entries, shown: [], before: null, after: "end" };
            }
          }
          return null;
        },
        work: async (recordPath) => ({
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
          ...(fixtures[recordPath]?.working !== undefined
            ? {
                activity: {
                  type: "activity" as const,
                  working: fixtures[recordPath]!.working!,
                  at: 1_000,
                  prompt: 900,
                },
              }
            : {}),
        }),
        helper: async (recordPath, taskId) => {
          const helperPath = `${recordPath}#helper:${taskId}`;
          return fixtures[recordPath]?.helpers?.[helperPath] ? helperPath : null;
        },
        detail: async () => null,
        mark: async (recordPath) => recordPath,
        about: async () => null,
      },
    };
  }

  it("handles { begun } from records.own by clearing stale cache, returning clean empty chat, and binding once written", async () => {
    const cwd = "/tmp/fresh-begun-repo";
    const otherPath = "/tmp/sessions/other-pane-session.jsonl";
    const newPath = "/tmp/sessions/brand-new-session.jsonl";
    const fixtures: Record<string, RecordFixture> = {
      [otherPath]: {
        shown: ["Other pane prompt about production deploy"],
        entries: [
          { type: "user", id: "u-other", at: 1, text: "Other pane prompt about production deploy", files: [] },
          { type: "text", id: "a-other", at: 2, text: "Deploy finished cleanly." },
        ],
      },
    };

    let ownResult: unknown = otherPath;
    const agent = makeStubAgent({
      fixtures,
      own: async () => ownResult as never,
    });
    const tab = makeTab("p-fresh", 1001, cwd);
    const muxer = new MemoryMuxer([tab], { "p-fresh": "Other pane prompt about production deploy" });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: agent.id, name: agent.name }, agent }),
    });

    // Seed cache with an earlier conversation on the same tab
    const seeded = await service.getPaneChat("p-fresh");
    expect(seeded.from).toBe("record");
    expect(seeded.conversation).toBe("other-pane-session.jsonl");
    expect(seeded.entries).toHaveLength(2);

    // Transition to a brand-new unwritten session ({ begun }) -> cache evicted, clean empty conversation
    ownResult = { begun: newPath };
    const fresh = await service.getPaneChat("p-fresh");
    expect(fresh.from).toBe("record");
    expect(fresh.entries).toEqual([]);
    expect(fresh.conversation).toBe("brand-new-session.jsonl");
    expect(fresh.pane.has_transcript).toBe(false);

    // Empty begun string produces conversation: null
    ownResult = { begun: "" };
    const emptyBegun = await service.getPaneChat("p-fresh");
    expect(emptyBegun.from).toBe("record");
    expect(emptyBegun.entries).toEqual([]);
    expect(emptyBegun.conversation).toBeNull();

    // Once user sends first message and transcript is written, own() returns newPath -> binds cleanly
    fixtures[newPath] = {
      shown: ["First message in brand new pane"],
      entries: [
        { type: "user", id: "u-new", at: 10, text: "First message in brand new pane", files: [] },
        { type: "text", id: "a-new", at: 11, text: "Hello from the new session!" },
      ],
    };
    ownResult = newPath;
    muxer.screens["p-fresh"] = "First message in brand new pane";

    const bound = await service.getPaneChat("p-fresh");
    expect(bound.from).toBe("record");
    expect(bound.conversation).toBe("brand-new-session.jsonl");
    expect(bound.entries.some((e) => e.type === "text" && e.text === "Hello from the new session!")).toBe(true);
  });

  it("checks agent.unsaid(plainScreen) for fresh welcome screens and /clear transitions across real Claude and agy agents, and respects namesAtOnce", async () => {
    const root = makeTempDir("tunn-chat-unsaid-");
    const claudeHome = join(root, "claude-home");
    const projectDir = join(root, "shared-repo");
    mkdirSync(projectDir, { recursive: true });
    setTempEnv("CLAUDE_CONFIG_DIR", claudeHome);

    const storageDir = join(claudeHome, "projects", projectOf(projectDir));
    mkdirSync(storageDir, { recursive: true });
    const existingPath = join(storageDir, "44444444-4444-4444-4444-444444444444.jsonl");
    writeFileSync(
      existingPath,
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          timestamp: "2027-01-01T08:00:00.000Z",
          cwd: projectDir,
          message: { role: "user", content: "Existing conversation in shared repo" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          timestamp: "2027-01-01T08:00:02.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Existing assistant reply." }],
          },
        }),
      ].join("\n") + "\n",
    );

    const claudeWelcomeWithAnsi = [
      "\x1b[1m ▐▛███▜▌   Claude Code v2.1.340\x1b[0m",
      "▝▜█████▛▘  Opus 4.6 · Claude Max",
      "────────────────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────────────",
    ].join("\n");

    const claudeTab: MuxerTab = {
      id: "c-clear",
      title: "claude",
      app: "claude",
      workspace: "ws-1",
      workspace_label: "dev",
      cwd: projectDir,
      cwd_label: "shared-repo",
      active: true,
      status: { state: "idle" },
      foreground: { pid: 3100, name: "claude", argv: ["claude"], cwd: projectDir },
    };

    const muxer = new MemoryMuxer([claudeTab], {
      "c-clear": "❯ Existing conversation in shared repo\n● Existing assistant reply.",
    });
    const service = new ChatService(muxer);

    // Poll 1: bound to existing session via screen match
    const beforeClear = await service.getPaneChat("c-clear");
    expect(beforeClear.from).toBe("record");
    expect(beforeClear.conversation).toBe("44444444-4444-4444-4444-444444444444.jsonl");
    expect(beforeClear.entries.length).toBeGreaterThan(0);

    // Poll 2: user runs /clear -> Claude welcome banner triggers agent.unsaid(plainScreen) -> cache evicted, empty chat
    muxer.screens["c-clear"] = claudeWelcomeWithAnsi;
    const afterClear = await service.getPaneChat("c-clear");
    expect(afterClear.from).toBe("record");
    expect(afterClear.entries).toEqual([]);
    expect(afterClear.conversation).toBeNull();

    // Poll 3: user sends first message in cleared pane and new transcript is written -> binds cleanly to new session
    const nextPath = join(storageDir, "66666666-6666-6666-6666-666666666666.jsonl");
    writeFileSync(
      nextPath,
      [
        JSON.stringify({
          type: "user",
          uuid: "u2",
          timestamp: "2027-01-01T08:05:00.000Z",
          cwd: projectDir,
          message: { role: "user", content: "Start fresh refactor of metrics collector" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a2",
          timestamp: "2027-01-01T08:05:03.000Z",
          cwd: projectDir,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Metrics refactor plan ready." }],
          },
        }),
      ].join("\n") + "\n",
    );
    muxer.screens["c-clear"] = [
      " ▐▛███▜▌   Claude Code v2.1.340",
      "❯ Start fresh refactor of metrics collector",
      "● Metrics refactor plan ready.",
      "────────────────────────────────────────────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────────────────────────────────────────────",
    ].join("\n");

    const afterFirstMessage = await service.getPaneChat("c-clear");
    expect(afterFirstMessage.from).toBe("record");
    expect(afterFirstMessage.conversation).toBe("66666666-6666-6666-6666-666666666666.jsonl");
    expect(afterFirstMessage.entries.some((e) => e.type === "text" && e.text === "Metrics refactor plan ready.")).toBe(true);

    // Real agy welcome screen triggers agy.unsaid and never steals another brain transcript
    const agyHome = join(root, "agy-home");
    const agyLogDir = join(agyHome, "brain", "77777777-7777-7777-7777-777777777777", ".system_generated", "logs");
    mkdirSync(agyLogDir, { recursive: true });
    setTempEnv("ANTIGRAVITY_APP_DATA_DIR", agyHome);
    writeFileSync(
      join(agyLogDir, "transcript_full.jsonl"),
      JSON.stringify({
        step_index: 0,
        source: "USER",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2027-01-01T08:00:00.000Z",
        content: "<USER_REQUEST>\nAnother pane secret conversation\n</USER_REQUEST>",
      }) + "\n",
    );
    const agyFreshScreen = [
      "  Antigravity CLI 1.2.3",
      "────────────────────────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────────────────────────",
      "? for shortcuts                         Gemini 3 Pro (High)",
    ].join("\n");
    const agyTab: MuxerTab = {
      id: "agy-fresh",
      title: "agy",
      app: "agy",
      workspace: "ws-1",
      workspace_label: "dev",
      cwd: projectDir,
      cwd_label: "shared-repo",
      active: true,
      status: { state: "idle" },
      foreground: { pid: 3101, name: "agy", argv: ["agy"], cwd: projectDir },
    };
    const agyMuxer = new MemoryMuxer([agyTab], { "agy-fresh": agyFreshScreen });
    const agyChat = await new ChatService(agyMuxer).getPaneChat("agy-fresh");
    expect(agyChat.from).toBe("record");
    expect(agyChat.entries).toEqual([]);
    expect(agyChat.conversation).toBeNull();

    // namesAtOnce semantics: exact claim is suppressed when unsaid && !namesAtOnce, trusted when namesAtOnce === true
    const recPath = "/tmp/sessions/proven.jsonl";
    const fixtures: Record<string, RecordFixture> = {
      [recPath]: {
        shown: ["Proven transcript line"],
        entries: [{ type: "text", id: "e1", at: 1, text: "Proven transcript line" }],
      },
    };
    const tabUnsaid = makeTab("t-names", 3200, projectDir);
    const unsaidMuxer = new MemoryMuxer([tabUnsaid], { "t-names": "WELCOME BANNER" });

    const withoutNamesAtOnce = makeStubAgent({
      fixtures,
      own: async () => recPath,
      unsaid: (scr) => (scr.includes("WELCOME BANNER") ? scr : null),
    });
    const resWithout = await new ChatService(unsaidMuxer, {
      resolveAgent: () => ({ info: { id: withoutNamesAtOnce.id, name: withoutNamesAtOnce.name }, agent: withoutNamesAtOnce }),
    }).getPaneChat("t-names");
    expect(resWithout.from).toBe("record");
    expect(resWithout.entries).toEqual([]);
    expect(resWithout.conversation).toBeNull();

    const withNamesAtOnce = makeStubAgent({
      namesAtOnce: true,
      fixtures,
      own: async () => ({ path: recPath, as: "lock" }),
      unsaid: (scr) => (scr.includes("WELCOME BANNER") ? scr : null),
    });
    const resWith = await new ChatService(unsaidMuxer, {
      resolveAgent: () => ({ info: { id: withNamesAtOnce.id, name: withNamesAtOnce.name }, agent: withNamesAtOnce }),
    }).getPaneChat("t-names");
    expect(resWith.from).toBe("record");
    expect(resWith.conversation).toBe("proven.jsonl");
    expect(resWith.entries).toHaveLength(1);
  });

  it("never falls back blindly to candidates[0] on own === null or unmatched screens, while preserving same-pid cache under modals", async () => {
    const cwd = "/tmp/no-fallback-repo";
    const pathA = "/tmp/sessions/session-a.jsonl";
    const pathB = "/tmp/sessions/session-b.jsonl";
    const fixtures: Record<string, RecordFixture> = {
      [pathA]: {
        shown: ["Unique discussion about kernel scheduler tuning"],
        entries: [{ type: "text", id: "ea", at: 1, text: "Unique discussion about kernel scheduler tuning" }],
      },
      [pathB]: {
        shown: ["Another thread about postgres vacuum"],
        entries: [{ type: "text", id: "eb", at: 2, text: "Another thread about postgres vacuum" }],
      },
    };

    let ownValue: unknown = undefined;
    const agent = makeStubAgent({
      fixtures,
      own: async () => ownValue as never,
    });
    const tab = makeTab("p1", 4001, cwd);
    const muxer = new MemoryMuxer([tab], { p1: "Initializing workspace..." });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: agent.id, name: agent.name }, agent }),
    });

    // 1. Fresh pane with unmatched screen and own === undefined -> from: "none", NEVER candidates[0]
    const unmatched = await service.getPaneChat("p1");
    expect(unmatched.from).toBe("none");
    expect(unmatched.reason).toBe("no_transcript");
    expect(unmatched.entries).toEqual([]);

    // 2. Once screen matches session-b, it binds and caches with pid 4001
    muxer.screens["p1"] = "Another thread about postgres vacuum";
    const matched = await service.getPaneChat("p1");
    expect(matched.from).toBe("record");
    expect(matched.conversation).toBe("session-b.jsonl");

    // 3. Same pid with temporary modal obscuring screen (unsaid === false) -> reuses same-pid cached record
    muxer.screens["p1"] = "Settings modal — press Esc to close";
    const underModal = await service.getPaneChat("p1");
    expect(underModal.from).toBe("record");
    expect(underModal.conversation).toBe("session-b.jsonl");

    // 4. Explicit conflict (own === null) -> evicts cache and returns from: "none", NEVER falls back to candidates[0]
    ownValue = null;
    muxer.screens["p1"] = "Another thread about postgres vacuum";
    const conflicted = await service.getPaneChat("p1");
    expect(conflicted.from).toBe("none");
    expect(conflicted.reason).toBe("no_transcript");

    // Confirm cache was evicted: subsequent poll with own === undefined and modal screen stays "none"
    ownValue = undefined;
    muxer.screens["p1"] = "Settings modal — press Esc to close";
    const afterConflict = await service.getPaneChat("p1");
    expect(afterConflict.from).toBe("none");
    expect(afterConflict.reason).toBe("no_transcript");
  });

  it("restricts candidate matching strictly to claim.among and uses claim.hint only as a safe tie-breaker", async () => {
    const cwd = "/tmp/among-hint-repo";
    const outsidePath = "/tmp/sessions/outside.jsonl";
    const insideA = "/tmp/sessions/inside-a.jsonl";
    const insideB = "/tmp/sessions/inside-b.jsonl";
    const fixtures: Record<string, RecordFixture> = {
      [outsidePath]: {
        shown: ["Shared header line for tie test", "Extra outside match line that scores higher"],
        entries: [{ type: "text", id: "eo", at: 1, text: "Outside transcript" }],
      },
      [insideA]: {
        shown: ["Shared header line for tie test"],
        entries: [{ type: "text", id: "ea", at: 2, text: "Inside A transcript" }],
      },
      [insideB]: {
        shown: ["Shared header line for tie test"],
        entries: [{ type: "text", id: "eb", at: 3, text: "Inside B transcript" }],
      },
    };

    let ofCalls = 0;
    let claimValue: unknown = { among: [insideA, insideB] };
    const agent = makeStubAgent({
      fixtures,
      order: () => {
        ofCalls++;
        return [outsidePath, insideA, insideB];
      },
      own: async () => claimValue as never,
      unsaid: (scr) => (scr.includes("FRESH_BANNER") ? scr : null),
    });

    const tab1 = makeTab("p-among", 5001, cwd);
    const tab2 = makeTab("p-owner", 5002, cwd);
    const muxer = new MemoryMuxer([tab1, tab2], {
      "p-among": "Shared header line for tie test\nExtra outside match line that scores higher",
      "p-owner": "Inside B transcript",
    });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: agent.id, name: agent.name }, agent }),
    });

    // 1. { among: [insideA, insideB] } never calls records.of and never picks higher-scoring outsidePath
    const amongMatch = await service.getPaneChat("p-among");
    expect(ofCalls).toBe(0);
    expect(amongMatch.from).toBe("record");
    expect(amongMatch.conversation).toBe("inside-a.jsonl");

    // 2. Empty { among: [] } or non-matching screen returns "none" (never falls back to records.of or among[0])
    claimValue = { among: [] };
    const emptyAmong = await service.getPaneChat("p-among");
    expect(ofCalls).toBe(0);
    expect(emptyAmong.from).toBe("none");

    claimValue = { among: [insideB] };
    muxer.screens["p-among"] = "Completely unrelated screen text";
    const unmatchedAmong = await service.getPaneChat("p-among");
    expect(unmatchedAmong.from).toBe("none");

    // 3. { hint: insideB } breaks an exact screen-score tie in favor of insideB
    claimValue = { hint: insideB };
    muxer.screens["p-among"] = "Shared header line for tie test";
    const hintTie = await service.getPaneChat("p-among");
    expect(hintTie.from).toBe("record");
    expect(hintTie.conversation).toBe("inside-b.jsonl");

    // 4. { hint } never overrides unsaid
    muxer.screens["p-among"] = "FRESH_BANNER\nShared header line for tie test";
    const hintUnsaid = await service.getPaneChat("p-among");
    expect(hintUnsaid.from).toBe("record");
    expect(hintUnsaid.entries).toEqual([]);
    expect(hintUnsaid.conversation).toBeNull();

    // 5. { hint } never steals another pane's proven record
    claimValue = insideB;
    const ownerChat = await service.getPaneChat("p-owner");
    expect(ownerChat.from).toBe("record");
    expect(ownerChat.conversation).toBe("inside-b.jsonl");

    claimValue = { hint: insideB };
    muxer.screens["p-among"] = "Shared header line for tie test";
    const noStealHint = await service.getPaneChat("p-among");
    expect(noStealHint.from).toBe("record");
    expect(noStealHint.conversation).not.toBe("inside-b.jsonl");
  });

  it("invalidates cache on pid change across getPaneChat, listPanes, getHelperChat, listCommands, and changeModel", async () => {
    const cwd = "/tmp/pid-invalidation-repo";
    const oldPath = "/tmp/sessions/old-proc.jsonl";
    const helperPath = `${oldPath}#helper:sub_1`;
    const fixtures: Record<string, RecordFixture> = {
      [oldPath]: {
        shown: ["Old process session output line"],
        entries: [{ type: "text", id: "e1", at: 1, text: "Old process session output line" }],
        runs: { model: { id: "model-old", name: "Model Old" }, effort: "low" },
        working: true,
        helpers: {
          [helperPath]: { entries: [{ type: "text", id: "h1", at: 2, text: "Old helper output" }] },
        },
      },
    };

    const commandRecordArgs: Array<string | undefined> = [];
    let observedChangeRuns: unknown = null;
    const agent = makeStubAgent({
      fixtures,
      unsaid: (scr) => (scr.includes("CLEARED_SCREEN") ? scr : null),
      commands: async (_folder, _procs, recordPath) => {
        commandRecordArgs.push(recordPath);
        return [{ name: "status", about: "Show status" }];
      },
      models: {
        list: async () => [
          { id: "model-old", name: "Model Old", efforts: ["low"], usual: "low" },
          { id: "model-new", name: "Model New", efforts: ["high"], usual: "high" },
        ],
        change: (to, current) => {
          observedChangeRuns = current;
          return { words: `/model ${"model" in to ? to.model : ""}`, done: /switched/i };
        },
      },
    });

    const tab = makeTab("p-restart", 6001, cwd);
    const muxer = new MemoryMuxer([tab], {
      "p-restart": "Old process session output line",
    });
    const service = new ChatService(muxer, {
      modelPollMs: 1,
      modelPollMax: 2,
      resolveAgent: () => ({ info: { id: agent.id, name: agent.name }, agent }),
    });

    // Bind pid 6001 -> oldPath
    const initial = await service.getPaneChat("p-restart");
    expect(initial.from).toBe("record");
    expect(initial.conversation).toBe("old-proc.jsonl");
    expect(initial.pane.status).toBe("working");

    // Verify helper and commands see oldPath while pid 6001 is active
    const helperBefore = await service.getHelperChat("p-restart", "sub_1");
    expect(helperBefore.entries[0]?.type).toBe("text");
    await service.listCommands("p-restart");
    expect(commandRecordArgs.at(-1)).toBe(oldPath);

    // Case A: Same pid, user runs /clear (unsaid screen) -> getHelperChat 404, listCommands drops stale recordPath, changeModel not blocked by stale working=true
    muxer.screens["p-restart"] = "CLEARED_SCREEN";
    let clearHelperErr: unknown;
    try {
      await service.getHelperChat("p-restart", "sub_1");
    } catch (e) {
      clearHelperErr = e;
    }
    expect(clearHelperErr).toBeInstanceOf(ChatServiceError);
    expect((clearHelperErr as ChatServiceError).status).toBe(404);

    // Re-seed cache for pid 6001, then verify listCommands invalidates on CLEARED_SCREEN
    muxer.screens["p-restart"] = "Old process session output line";
    await service.getPaneChat("p-restart");
    muxer.screens["p-restart"] = "CLEARED_SCREEN";
    await service.listCommands("p-restart");
    expect(commandRecordArgs.at(-1)).toBeUndefined();

    // Re-seed cache for pid 6001 (working=true), then restart process with new pid 6002
    muxer.screens["p-restart"] = "Old process session output line";
    await service.getPaneChat("p-restart");

    tab.foreground = { pid: 6002, name: "stub-agent", argv: ["stub-agent"], cwd };
    muxer.screens["p-restart"] = "Fresh blank screen without match";

    // listPanes prunes dead pid 6001 cache -> status is idle (not stale working=true from oldPath)
    const panesAfterRestart = await service.listPanes();
    expect(panesAfterRestart.panes[0]?.status).toBe("idle");

    // getPaneChat returns "none" (does not inherit pid 6001's cached transcript)
    const chatAfterRestart = await service.getPaneChat("p-restart");
    expect(chatAfterRestart.from).toBe("none");

    // getHelperChat rejects with 404 instead of leaking pid 6001's subagent
    let restartHelperErr: unknown;
    try {
      await service.getHelperChat("p-restart", "sub_1");
    } catch (e) {
      restartHelperErr = e;
    }
    expect(restartHelperErr).toBeInstanceOf(ChatServiceError);
    expect((restartHelperErr as ChatServiceError).status).toBe(404);

    // listCommands passes recordPath === undefined for new pid 6002
    await service.listCommands("p-restart");
    expect(commandRecordArgs.at(-1)).toBeUndefined();

    // changeModel is NOT blocked by stale working=true and does NOT read old-proc.jsonl runs
    const switched = await service.changeModel("p-restart", { model: "model-new" });
    expect(switched.ok).toBe(true);
    expect(observedChangeRuns).toEqual({});
  });

  it("prevents cross-pane stealing of proven records and releases them when the owning pane closes", async () => {
    const cwd = "/tmp/cross-pane-repo";
    const sessionA = "/tmp/sessions/pane-a-owned.jsonl";
    const fixtures: Record<string, RecordFixture> = {
      [sessionA]: {
        shown: ["Discussing distributed consensus Raft log compaction"],
        entries: [{ type: "text", id: "ea", at: 1, text: "Discussing distributed consensus Raft log compaction" }],
      },
    };

    const agent = makeStubAgent({
      fixtures,
      own: async (running) => (running.processes[0]?.pid === 7001 ? sessionA : undefined),
    });

    const tabA = makeTab("pane-a", 7001, cwd);
    const tabB = makeTab("pane-b", 7002, cwd);
    const muxer = new MemoryMuxer([tabA, tabB], {
      "pane-a": "Discussing distributed consensus Raft log compaction",
      "pane-b": "Discussing distributed consensus Raft log compaction",
    });
    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: agent.id, name: agent.name }, agent }),
    });

    // Pane A proves ownership of sessionA
    const chatA = await service.getPaneChat("pane-a");
    expect(chatA.from).toBe("record");
    expect(chatA.conversation).toBe("pane-a-owned.jsonl");

    // Pane B (without own) cannot steal sessionA even if its screen quotes sessionA's text
    const chatB = await service.getPaneChat("pane-b");
    expect(chatB.from).toBe("none");
    expect(chatB.reason).toBe("no_transcript");

    // When Pane A closes, cache is pruned on listPanes/getPaneChat and Pane B can now match sessionA
    muxer.tabs = [tabB];
    await service.listPanes();
    const chatBAfterClose = await service.getPaneChat("pane-b");
    expect(chatBAfterClose.from).toBe("record");
    expect(chatBAfterClose.conversation).toBe("pane-a-owned.jsonl");
  });

  it("cleans screen text via agent.since, agent.said, and agent.written/agent.typed before scoring", async () => {
    const cwd = "/tmp/screen-hygiene-repo";
    const oldSession = "/tmp/sessions/old-session.jsonl";
    const newSession = "/tmp/sessions/new-session.jsonl";
    const fixtures: Record<string, RecordFixture> = {
      [oldSession]: {
        shown: ["Legacy billing migration rollback notes"],
        entries: [{ type: "text", id: "eo", at: 1, text: "Legacy billing migration rollback notes" }],
      },
      [newSession]: {
        shown: ["Current telemetry pipeline dashboard fix"],
        entries: [{ type: "text", id: "en", at: 2, text: "Current telemetry pipeline dashboard fix" }],
      },
    };

    // 1. agent.since slices off earlier session text above the session boundary
    const sinceAgent = makeStubAgent({
      fixtures,
      since: (scr) => {
        const idx = scr.lastIndexOf("=== NEW SESSION ===");
        return idx >= 0 ? scr.slice(idx) : null;
      },
    });
    const tabSince = makeTab("p-since", 8001, cwd);
    const muxerSince = new MemoryMuxer([tabSince], {
      "p-since": "Legacy billing migration rollback notes\n=== NEW SESSION ===\nWaiting for prompt...",
    });
    const resSince = await new ChatService(muxerSince, {
      resolveAgent: () => ({ info: { id: sinceAgent.id, name: sinceAgent.name }, agent: sinceAgent }),
    }).getPaneChat("p-since");
    expect(resSince.from).toBe("none");

    // 2. agent.said strips tool output / quoted lines so they cannot falsely bind
    const saidAgent = makeStubAgent({
      fixtures,
      said: (scr) => scr.split("\n").filter((l) => !l.startsWith("  └ ")).join("\n"),
    });
    const tabSaid = makeTab("p-said", 8002, cwd);
    const muxerSaid = new MemoryMuxer([tabSaid], {
      "p-said": "• Read old-notes.md\n  └ Legacy billing migration rollback notes",
    });
    const resSaid = await new ChatService(muxerSaid, {
      resolveAgent: () => ({ info: { id: saidAgent.id, name: saidAgent.name }, agent: saidAgent }),
    }).getPaneChat("p-said");
    expect(resSaid.from).toBe("none");

    // 3. agent.written strips unsent composer draft text so typing words from another session does not steal it
    const writtenAgent = makeStubAgent({
      fixtures,
      written: (scr) => {
        const m = /^❯ (.+)$/m.exec(scr);
        return m ? m[1]! : "";
      },
      typed: () => null,
    });
    const tabWritten = makeTab("p-written", 8003, cwd);
    const muxerWritten = new MemoryMuxer([tabWritten], {
      "p-written": "────────────────────────\n❯ Legacy billing migration rollback notes\n────────────────────────",
    });
    const resWritten = await new ChatService(muxerWritten, {
      resolveAgent: () => ({ info: { id: writtenAgent.id, name: writtenAgent.name }, agent: writtenAgent }),
    }).getPaneChat("p-written");
    expect(resWritten.from).toBe("none");

    // 4. Falls back to agent.typed when agent.written returns null (including multiline drafts)
    const typedFallbackAgent = makeStubAgent({
      fixtures,
      written: () => null,
      typed: () => "Legacy billing migration rollback notes\nsecond draft line",
    });
    const tabTyped = makeTab("p-typed", 8004, cwd);
    const muxerTyped = new MemoryMuxer([tabTyped], {
      "p-typed": "❯ Legacy billing migration rollback notes\n  second draft line",
    });
    const resTyped = await new ChatService(muxerTyped, {
      resolveAgent: () => ({ info: { id: typedFallbackAgent.id, name: typedFallbackAgent.name }, agent: typedFallbackAgent }),
    }).getPaneChat("p-typed");
    expect(resTyped.from).toBe("none");

    // While keeping real sent conversation lines above the composer intact
    muxerTyped.screens["p-typed"] = [
      "● Current telemetry pipeline dashboard fix",
      "❯ Legacy billing migration rollback notes",
      "  second draft line",
    ].join("\n");
    const resTypedReal = await new ChatService(muxerTyped, {
      resolveAgent: () => ({ info: { id: typedFallbackAgent.id, name: typedFallbackAgent.name }, agent: typedFallbackAgent }),
    }).getPaneChat("p-typed");
    expect(resTypedReal.from).toBe("record");
    expect(resTypedReal.conversation).toBe("new-session.jsonl");
  });
});
