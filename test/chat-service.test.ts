import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatService, identifyAgent } from "../src/chat-service.ts";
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

function setTempEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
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
      expect(toolEntry.tool_detail?.diff).toContain("- const delay = 100;");
      expect(toolEntry.tool_detail?.diff).toContain("+ const delay = Math.min(100 * 2 ** attempt, 2000);");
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
    const panes = await service.listPanes();
    expect(panes.sock_connected).toBe(true);
    expect(panes.panes[0]?.agent).toEqual({ id: "codex", name: "Codex" });
    expect(panes.panes[0]?.has_transcript).toBe(true);

    const chat = await service.getPaneChat("c99");
    expect(chat.from).toBe("record");
    expect(chat.entries.some((e) => e.type === "user" && e.text.includes("health check"))).toBe(true);
    expect(
      chat.entries.some((e) => e.type === "text" && e.text.includes("HTTP 200")),
    ).toBe(true);
    const tool = chat.entries.find((e) => e.type === "tool");
    expect(tool?.type).toBe("tool");
    if (tool?.type === "tool") {
      expect(tool.tool_detail?.command).toBe("sed -n 1,20p src/health.ts");
      expect(tool.tool_detail?.output).toContain("export const health");
    }
  });
});
