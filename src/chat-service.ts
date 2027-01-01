import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import { behindAt, type Agent, type Asked, type Claim, type Records, type Running } from "../vendor/ovis/packages/agents/agent.ts";
import type { Work } from "../vendor/ovis/packages/agents/work.ts";
import { agentOf, whoIsIn } from "../vendor/ovis/packages/agents/index.ts";
import { answersOf } from "../vendor/ovis/packages/agents/screen.ts";
import { listedAs } from "../vendor/ovis/packages/wire/models.ts";
import type { Detail, Entry, ModelChange, Runs, Task } from "../vendor/ovis/packages/wire/v1.ts";
import {
  type MuxerClientLike,
  MuxerClientError,
  type MuxerTab,
  normalizeMuxerKey,
} from "./muxer-client.ts";
import { CHAT_SERVICE_NAME } from "./state-file.ts";
import type {
  ActionRequest,
  AgentInfo,
  ChatEntry,
  ChatGoal,
  ChatPage,
  ChatPlan,
  ChatResponse,
  ChatRuns,
  ChatTask,
  CommandsResponse,
  HealthResponse,
  ModelChangeRequest,
  ModelChangeResponse,
  ModelChoiceItem,
  ModelsResponse,
  PanesResponse,
  PaneStatus,
  PaneSummary,
  PendingQuestion,
  SlashCommand,
  ToolDetail,
  UploadResponse,
} from "./types.ts";

const MAX_CANDIDATES = 8;
const MAX_TOOL_OUTPUT_CHARS = 6_000;
const MAX_TOOL_DIFF_CHARS = 6_000;
const MAX_TOOL_ARGS_CHARS = 2_000;
const MAX_PRESS_STEPS = 16;
const MAX_TASKS = 20;
const MAX_HELPER_META_CACHE = 100;
const COMMANDS_CACHE_TTL_MS = 30_000;
const MAX_COMMANDS_CACHE = 64;
const DEFAULT_MODEL_POLL_MAX = 12;
const DEFAULT_MODEL_POLL_MS = 180;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_UPLOAD_BASENAME = 120;
const MAX_UPLOAD_COLLISION_ATTEMPTS = 100;
const MAX_UPLOAD_HEX_FALLBACK_ATTEMPTS = 16;
export const FRESH_SUBMIT_GRACE_MS = 1_000;
const MAX_SENT_AT_CACHE = 256;
const MAX_RECORD_META_CACHE = 64;
const ALLOWED_IMAGE_MIME_RE = /^image\/(?:png|jpeg|gif|webp)$/;

export interface ChatServiceOptions {
  resolveAgent?: (tab: MuxerTab) => { info: AgentInfo | null; agent: Agent | undefined };
  modelPollMs?: number;
  modelPollMax?: number;
  uploadRootDir?: string;
  now?: () => Date;
}

export interface GetPaneChatOptions {
  before?: string;
  after?: string;
  conversation?: string;
}

export interface LookupEntryOptions {
  conversation?: string;
  helper?: string;
}

export interface EntryPictureResult {
  contentType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface PollPaneStateInput {
  recordPath: string | null;
  after: string | null;
  mark: string | null;
}

export interface PollPaneStateResult {
  chat: ChatResponse;
  recordPath: string | null;
  mark: string | null;
  screen: string;
  agent: Agent | undefined;
  compacts: boolean;
  unchangedTranscript: boolean;
}

interface CollectedWork {
  tasks?: ChatTask[];
  plan?: ChatPlan;
  goal?: ChatGoal;
  worked?: number;
  worked_whole?: boolean;
  activity?: Work["activity"];
}

interface CachedRecordMeta {
  mark: string | null;
  runs?: ChatRuns;
  hasAssistantText: boolean;
  work: CollectedWork;
  pages?: ChatPage[];
}

interface CachedTranscript {
  recordPath: string;
  agentId: string;
  cwd: string;
  pid: number;
  proven: boolean;
}

type ResolvedRecord =
  | { kind: "record"; path: string }
  | { kind: "fresh"; begun: string | null }
  | { kind: "none" };

function pidOf(tab: MuxerTab): number {
  return tab.foreground?.pid ?? 0;
}

function matchesCachedTab(
  cached: CachedTranscript | undefined,
  agentId: string,
  tab: MuxerTab,
): cached is CachedTranscript {
  if (!cached) return false;
  return cached.agentId === agentId && cached.cwd === tab.cwd && cached.pid === pidOf(tab);
}

interface CachedHelperMeta {
  mark: string;
  step?: string;
  model?: string;
  tokens?: number;
}

interface CachedCommands {
  at: number;
  commands: SlashCommand[];
}

function normalizeSlashCommands(
  raw: readonly { name: string; about?: string; sign?: string }[],
): SlashCommand[] {
  const result: SlashCommand[] = [];
  const byKey = new Map<string, number>();

  for (const item of raw) {
    if (item.sign !== undefined) continue;
    const name = item.name.trim().replace(/^\/+/, "");
    if (!name) continue;
    const about = (item.about ?? "").trim();
    const key = name.toLowerCase();
    const existingIdx = byKey.get(key);
    if (existingIdx !== undefined) {
      if (!result[existingIdx]!.about && about) {
        result[existingIdx] = { ...result[existingIdx]!, about };
      }
      continue;
    }
    byKey.set(key, result.length);
    result.push({ name, about });
  }

  return result;
}

export class ChatServiceError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ChatServiceError";
    this.status = status;
  }
}

function normalizeStatus(raw?: string): PaneStatus | null {
  switch (raw?.toLowerCase()) {
    case "working":
    case "running":
    case "busy":
      return "working";
    case "blocked":
    case "waiting":
    case "asks":
    case "approval":
      return "blocked";
    case "error":
    case "failed":
      return "error";
    case "done":
    case "completed":
      return "done";
    case "idle":
    case "ready":
      return "idle";
    default:
      return null;
  }
}

function commandsOf(tab: MuxerTab): readonly (readonly string[])[] {
  if (tab.foreground?.argv && tab.foreground.argv.length > 0) {
    return [tab.foreground.argv];
  }
  if (tab.foreground?.name) {
    return [[tab.foreground.name]];
  }
  return [];
}

function runningOf(tab: MuxerTab): Running {
  const folder = tab.foreground?.cwd || tab.cwd || "";
  const argv =
    tab.foreground?.argv && tab.foreground.argv.length > 0
      ? tab.foreground.argv
      : tab.foreground?.name
        ? [tab.foreground.name]
        : [];
  const processes =
    tab.foreground?.pid || argv.length > 0
      ? [{ pid: tab.foreground?.pid ?? 0, argv }]
      : [];
  return { folder, processes, session: null };
}

export function identifyAgent(tab: MuxerTab): { info: AgentInfo | null; agent: Agent | undefined } {
  const { agent: id } = whoIsIn({
    told: tab.app || null,
    commands: commandsOf(tab),
    title: tab.title,
  });
  if (!id) return { info: null, agent: undefined };
  const resolved = agentOf(id);
  return {
    info: { id: resolved?.id ?? id, name: resolved?.name ?? id },
    agent: resolved,
  };
}

function liveStatusMsg(tab: MuxerTab): string | undefined {
  if (tab.status?.prev_msg === true) return undefined;
  return tab.status?.msg ? tab.status.msg : undefined;
}

export interface DeriveStatusContext {
  screen?: string;
  hasQuestion?: boolean;
  workActivity?: Work["activity"];
  hasCompletedAssistantEntry?: boolean;
  sentAt?: number;
  nowMs?: number;
}

function readScreenActivity(
  agent: Agent | undefined,
  screen: string | undefined,
): { working: boolean; count?: number } | null {
  if (!screen || !agent?.activity) return null;
  try {
    return agent.activity(screen);
  } catch {
    return null;
  }
}

function readTurnSeconds(
  agent: Agent | undefined,
  screen: string | undefined,
): number | null {
  if (!screen || !agent?.turn) return null;
  try {
    return agent.turn(screen).seconds;
  } catch {
    return null;
  }
}

function readBackgroundShown(
  agent: Agent | undefined,
  screen: string | undefined,
): boolean | null {
  if (!screen || !agent?.background?.shown) return null;
  try {
    return agent.background.shown(screen);
  } catch {
    return null;
  }
}

export function deriveStatus(
  tab: MuxerTab,
  agent: Agent | undefined,
  ctx: DeriveStatusContext = {},
): PaneStatus {
  const {
    screen,
    hasQuestion = false,
    workActivity,
    hasCompletedAssistantEntry = false,
    sentAt,
    nowMs = Date.now(),
  } = ctx;

  // 1. Live interactive prompt / approval dialog always takes precedence
  if (hasQuestion) return "blocked";

  // 2. Runtime blocked / error states take precedence over working/idle inference
  const fromTab = normalizeStatus(tab.status?.state);
  if (fromTab === "blocked" || fromTab === "error") {
    return fromTab;
  }

  const restStatus = (): PaneStatus =>
    hasCompletedAssistantEntry || fromTab === "done" ? "done" : "idle";

  const screenActivity = readScreenActivity(agent, screen);
  const turnSeconds = readTurnSeconds(agent, screen);

  // 3. Transcript ground truth first (work.activity from records.work)
  if (workActivity) {
    const inSubmitGrace =
      fromTab === "working" &&
      !workActivity.working &&
      sentAt !== undefined &&
      nowMs - sentAt >= 0 &&
      nowMs - sentAt < FRESH_SUBMIT_GRACE_MS &&
      (workActivity.at === null || sentAt > workActivity.at);

    if (inSubmitGrace) {
      return "working";
    }

    if (workActivity.failed === true) {
      return "error";
    }

    if (workActivity.working === false) {
      if (screenActivity?.working === true || turnSeconds !== null) {
        return "working";
      }
      return restStatus();
    }

    // workActivity.working === true: cross-check live screen when available
    if (screenActivity !== null && screenActivity.working === false) {
      return restStatus();
    }
    return "working";
  }

  // 4. Screen ground truth when transcript work.activity is absent
  if (screenActivity !== null) {
    return screenActivity.working ? "working" : restStatus();
  }

  if (
    fromTab === "working" &&
    readBackgroundShown(agent, screen) === true &&
    turnSeconds === null
  ) {
    return restStatus();
  }

  // 5. Fallback when neither work.activity nor agent.activity(screen) gave an answer
  if (fromTab === "working") {
    return "working";
  }
  if (turnSeconds !== null) {
    return "working";
  }
  if (fromTab) {
    return fromTab;
  }
  if (agent?.says && tab.title) {
    const titleStatus = agent.says(tab.title);
    if (titleStatus && titleStatus !== "unknown") {
      return titleStatus;
    }
  }
  return "idle";
}

function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function scoreShownAgainstScreen(shown: readonly string[], plainScreen: string): number {
  if (!plainScreen || shown.length === 0) return 0;
  const normScreen = normalizeForMatch(plainScreen);
  if (!normScreen) return 0;

  let score = 0;
  const tail = shown.slice(-24);
  for (const rawLine of tail) {
    const line = normalizeForMatch(rawLine);
    if (line.length < 6) continue;
    if (normScreen.includes(line)) {
      score += Math.min(line.length, 48);
    } else if (line.length > 24 && normScreen.includes(line.slice(0, 24))) {
      score += 12;
    }
  }
  return score;
}

type ClaimLike = Claim | { hint?: string | undefined };

interface ParsedClaim {
  kind: "exact" | "begun" | "conflict" | "among" | "hint" | "none";
  path?: string;
  begun?: string;
  among?: readonly string[];
  hint?: string;
}

function parseClaim(claim: ClaimLike): ParsedClaim {
  if (claim === null) return { kind: "conflict" };
  if (claim === undefined) return { kind: "none" };
  if (typeof claim === "string") {
    return claim ? { kind: "exact", path: claim } : { kind: "none" };
  }
  if (typeof claim !== "object") return { kind: "none" };
  if ("path" in claim && typeof claim.path === "string" && claim.path) {
    return { kind: "exact", path: claim.path };
  }
  if ("begun" in claim && typeof claim.begun === "string") {
    return { kind: "begun", begun: claim.begun };
  }
  if ("among" in claim && Array.isArray(claim.among)) {
    return { kind: "among", among: claim.among };
  }
  if ("hint" in claim) {
    return typeof claim.hint === "string" && claim.hint
      ? { kind: "hint", hint: claim.hint }
      : { kind: "none" };
  }
  return { kind: "none" };
}

function stripComposerDraft(text: string, rawDraft: string): string {
  const draft = Bun.stripANSI(rawDraft).trim();
  if (!draft || draft.length < 4) return text;
  const directIdx = text.lastIndexOf(draft);
  if (directIdx >= 0) {
    return text.slice(0, directIdx) + text.slice(directIdx + draft.length);
  }
  const draftLines = draft
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 4);
  if (draftLines.length === 0) return text;
  let out = text;
  let limit = out.length;
  for (let i = draftLines.length - 1; i >= 0; i--) {
    const part = draftLines[i]!;
    const idx = out.lastIndexOf(part, limit);
    if (idx >= 0) {
      out = out.slice(0, idx) + out.slice(idx + part.length);
      limit = idx;
    }
  }
  return out;
}

function prepareScreenForMatch(agent: Agent, plainScreen: string): string {
  if (!plainScreen) return "";
  let text = plainScreen;
  if (agent.since) {
    try {
      const sliced = agent.since(text);
      if (typeof sliced === "string") {
        text = sliced;
      }
    } catch {
      // keep text
    }
  }

  let draft: string | null | undefined = null;
  if (agent.written) {
    try {
      draft = agent.written(plainScreen);
    } catch {
      draft = null;
    }
  }
  if ((draft === null || draft === undefined) && agent.typed) {
    try {
      draft = agent.typed(plainScreen);
    } catch {
      draft = null;
    }
  }
  if (draft) {
    text = stripComposerDraft(text, draft);
  }

  if (agent.said) {
    try {
      const filtered = agent.said(text);
      if (typeof filtered === "string") {
        text = filtered;
      }
    } catch {
      // keep text
    }
  }
  return text;
}

function truncateText(text: string, maxChars: number): { value: string; truncated: boolean } {
  if (text.length <= maxChars) return { value: text, truncated: false };
  return { value: `${text.slice(0, maxChars)}\n… (truncated)`, truncated: true };
}

function buildUnifiedDiff(oldStr: string, newStr: string): string {
  const oldLines = oldStr.split(/\r?\n/);
  const newLines = newStr.split(/\r?\n/);
  const out: string[] = [];
  for (const line of oldLines) out.push(`- ${line}`);
  for (const line of newLines) out.push(`+ ${line}`);
  return out.join("\n");
}

function formatToolDetail(detail: Detail | null, cwd = ""): ToolDetail | undefined {
  if (!detail) return undefined;
  const given = detail.given ?? {};
  const result: ToolDetail = {};
  let truncated = false;

  const command =
    typeof given["command"] === "string"
      ? given["command"]
      : typeof given["cmd"] === "string"
        ? given["cmd"]
        : undefined;
  if (command) result.command = command;

  const path =
    typeof given["file_path"] === "string"
      ? given["file_path"]
      : typeof given["path"] === "string"
        ? given["path"]
        : typeof given["filename"] === "string"
          ? given["filename"]
          : undefined;
  if (path) result.path = path;

  let diffText: string | undefined;
  if (typeof given["old_string"] === "string" && typeof given["new_string"] === "string") {
    diffText = buildUnifiedDiff(given["old_string"], given["new_string"]);
  } else if (typeof given["old_str"] === "string" && typeof given["new_str"] === "string") {
    diffText = buildUnifiedDiff(given["old_str"], given["new_str"]);
  } else if (typeof given["patch"] === "string") {
    diffText = given["patch"];
  } else if (typeof given["diff"] === "string") {
    diffText = given["diff"];
  } else if (typeof given["content"] === "string" && path) {
    diffText = given["content"]
      .split(/\r?\n/)
      .map((line) => `+ ${line}`)
      .join("\n");
  }

  if (diffText) {
    const t = truncateText(diffText, MAX_TOOL_DIFF_CHARS);
    result.diff = t.value;
    truncated ||= t.truncated;
  }

  if (!result.command && !result.diff && Object.keys(given).length > 0) {
    try {
      const json = JSON.stringify(given, null, 2);
      if (json && json !== "{}") {
        const t = truncateText(json, MAX_TOOL_ARGS_CHARS);
        result.args_preview = t.value;
        truncated ||= t.truncated;
      }
    } catch {
      // ignore unserializable args
    }
  }

  if (typeof detail.answer === "string" && detail.answer.trim().length > 0) {
    const t = truncateText(detail.answer, MAX_TOOL_OUTPUT_CHARS);
    result.output = t.value;
    truncated ||= t.truncated;
  }

  if (result.path && cwd) {
    result.path = relativizePath(result.path, cwd);
  }
  if (truncated) result.truncated = true;
  if (detail.goesOn === true) result.goesOn = true;
  if (
    !result.command &&
    !result.path &&
    !result.diff &&
    !result.args_preview &&
    !result.output &&
    !result.goesOn
  ) {
    return undefined;
  }
  return result;
}

function toPendingQuestion(asked: Asked, agent: Agent, screen: string): PendingQuestion {
  const rawOptions = answersOf(asked);
  const options = rawOptions.map((opt) => {
    let key: string | undefined;
    if (agent.press) {
      try {
        const press = agent.press(screen, { options: [opt.id], text: null });
        if (press && "key" in press) key = press.key;
      } catch {
        // ignore
      }
    }
    return {
      id: opt.id,
      label: opt.label,
      detail: opt.detail,
      ...(key ? { key } : {}),
    };
  });
  return {
    text: asked.text,
    about: asked.about,
    ...(asked.command ? { command: asked.command } : {}),
    ...(asked.topic ? { topic: asked.topic } : {}),
    ...(asked.place ? { place: asked.place } : {}),
    many: asked.many,
    write: asked.write,
    options,
  };
}

function relativizePath(value: string, cwd: string): string {
  if (!cwd) return value;
  const prefix = cwd.endsWith("/") ? cwd : cwd + "/";
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function toChatEntry(entry: Entry, cwd: string, toolDetail?: ToolDetail): ChatEntry {
  switch (entry.type) {
    case "user":
      return {
        type: "user",
        id: entry.id,
        at: entry.at,
        text: entry.text,
        files: entry.files,
        ...(typeof entry.pictures === "number" && entry.pictures > 0
          ? { pictures: entry.pictures }
          : {}),
      };
    case "text":
      return {
        type: "text",
        id: entry.id,
        at: entry.at,
        text: entry.text,
        ...(entry.update ? { update: true } : {}),
        ...(entry.ends ? { ends: true } : {}),
        ...(entry.hands ? { hands: true as const } : {}),
        ...(entry.asks ? { asks: true as const } : {}),
        ...(typeof entry.pictures === "number" && entry.pictures > 0
          ? { pictures: entry.pictures }
          : {}),
      };
    case "thinking":
      return {
        type: "thinking",
        id: entry.id,
        at: entry.at,
        text: entry.text,
      };
    case "tool":
      return {
        type: "tool",
        id: entry.id,
        at: entry.at,
        name: entry.name,
        summary: entry.says ? entry.summary : relativizePath(entry.summary, cwd),
        ...(entry.says ? { says: true as const } : {}),
        ok: entry.ok,
        detail: entry.detail,
        ...(typeof entry.pictures === "number" && entry.pictures > 0
          ? { pictures: entry.pictures }
          : {}),
        ...(toolDetail
          ? {
              tool_detail: toolDetail.path
                ? { ...toolDetail, path: relativizePath(toolDetail.path, cwd) }
                : toolDetail,
            }
          : {}),
      };
    case "files":
      return {
        type: "files",
        id: entry.id,
        at: entry.at,
        changed: entry.changed,
        ...(entry.added ? { added: entry.added } : {}),
        ...(entry.deleted ? { deleted: entry.deleted } : {}),
        ...(entry.lines ? { lines: entry.lines } : {}),
      };
    case "note":
      return {
        type: "note",
        id: entry.id,
        at: entry.at,
        text: entry.text,
        ...(entry.failed ? { failed: true } : {}),
        ...(entry.of ? { of: entry.of } : {}),
        ...(entry.title ? { title: entry.title } : {}),
        ...(entry.ended ? { ended: entry.ended } : {}),
        ...(entry.limit ? { limit: { opens: entry.limit.opens } } : {}),
        ...(entry.tokens ? { tokens: entry.tokens } : {}),
      };
  }
}

function sortTasks(tasks: readonly Task[]): Task[] {
  const active: Task[] = [];
  const finished: Task[] = [];
  for (const task of tasks) {
    if (task.state === "runs") active.push(task);
    else finished.push(task);
  }
  active.sort((a, b) => (b.began ?? 0) - (a.began ?? 0));
  finished.sort((a, b) => (b.ended ?? b.began ?? 0) - (a.ended ?? a.began ?? 0));
  return [...active, ...finished].slice(0, MAX_TASKS);
}

function extractRuns(
  rawRuns:
    | {
        model?: { id: string; name: string };
        effort?: string | null;
        context?: { used: number; window: number } | null;
        plans?: boolean;
        recap?: string | null;
      }
    | undefined,
): ChatRuns | undefined {
  if (!rawRuns) return undefined;
  const cleanRecap =
    typeof rawRuns.recap === "string" && rawRuns.recap.trim().length > 0
      ? rawRuns.recap.trim()
      : undefined;
  const runs: ChatRuns = {
    ...(rawRuns.model ? { model: rawRuns.model } : {}),
    ...(rawRuns.effort !== undefined ? { effort: rawRuns.effort } : {}),
    ...(rawRuns.context !== undefined ? { context: rawRuns.context } : {}),
    ...(rawRuns.plans !== undefined ? { plans: rawRuns.plans } : {}),
    ...(cleanRecap !== undefined ? { recap: cleanRecap } : {}),
  };
  return Object.keys(runs).length > 0 ? runs : undefined;
}

function mergeRecordedRuns(prev?: ChatRuns, delta?: ChatRuns): ChatRuns | undefined {
  if (!prev) return extractRuns(delta);
  if (!delta) return extractRuns(prev);
  return extractRuns({
    ...prev,
    ...delta,
  });
}

function mergeLiveRuns(
  agent: Agent | undefined,
  screen: string,
  recorded?: ChatRuns,
): ChatRuns | undefined {
  if (!agent?.runs || !screen) {
    return extractRuns(recorded);
  }
  let live: Runs | undefined;
  try {
    live = agent.runs(screen, (recorded ?? {}) as Runs);
  } catch {
    return extractRuns(recorded);
  }
  if (!live || typeof live !== "object") {
    return extractRuns(recorded);
  }
  const merged: ChatRuns = {
    ...(recorded ?? {}),
    ...(live.model ? { model: live.model } : {}),
    ...(live.effort !== undefined ? { effort: live.effort } : {}),
    ...(live.context
      ? { context: live.context }
      : recorded?.context !== undefined
        ? { context: recorded.context }
        : {}),
    ...(live.plans !== undefined ? { plans: live.plans } : {}),
    ...(live.recap !== undefined ? { recap: live.recap } : {}),
  };
  return extractRuns(merged);
}

function readCompacts(agent: Agent | undefined, screen: string): boolean {
  if (!agent?.compacts || !screen) return false;
  try {
    return Boolean(agent.compacts(screen));
  } catch {
    return false;
  }
}

function sanitizeHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" || u.protocol === "http:") {
      return u.toString();
    }
  } catch {
    // invalid URL
  }
  return null;
}

export function resolveUploadRootDir(
  uploadRootDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = uploadRootDir?.trim();
  if (explicit) return explicit;
  const fromEnv = env["TUNN_CHAT_UPLOAD_DIR"]?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), ".cache", "tunn.sh", "uploads");
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatUploadDateDir(now: Date): string {
  return `${String(now.getFullYear()).padStart(4, "0")}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function formatUploadTimeStamp(now: Date): string {
  return `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
}

function splitFilenameStemExt(safeName: string): { stem: string; ext: string } {
  const dot = safeName.lastIndexOf(".");
  if (dot > 0 && dot < safeName.length - 1) {
    return { stem: safeName.slice(0, dot), ext: safeName.slice(dot) };
  }
  return { stem: safeName, ext: "" };
}

function isFileExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

function writeUploadExclusive(
  datedDir: string,
  safeName: string,
  data: Uint8Array,
  now: Date,
): { savedPath: string; savedName: string } {
  const tryWrite = (candidateName: string): { savedPath: string; savedName: string } | null => {
    const candidatePath = resolve(datedDir, candidateName);
    if (!candidatePath.startsWith(datedDir + sep)) {
      throw new ChatServiceError(400, "Invalid upload filename");
    }
    try {
      writeFileSync(candidatePath, data, { mode: 0o600, flag: "wx" });
      chmodSync(candidatePath, 0o600);
      return { savedPath: candidatePath, savedName: candidateName };
    } catch (error) {
      if (isFileExistsError(error)) {
        return null;
      }
      throw error;
    }
  };

  const first = tryWrite(safeName);
  if (first) return first;

  const { stem, ext } = splitFilenameStemExt(safeName);
  const stamp = formatUploadTimeStamp(now);

  const stamped = tryWrite(`${stem}-${stamp}${ext}`);
  if (stamped) return stamped;

  for (let counter = 2; counter <= MAX_UPLOAD_COLLISION_ATTEMPTS; counter++) {
    const numbered = tryWrite(`${stem}-${stamp}-${counter}${ext}`);
    if (numbered) return numbered;
  }

  for (let attempt = 0; attempt < MAX_UPLOAD_HEX_FALLBACK_ATTEMPTS; attempt++) {
    const hex = randomBytes(4).toString("hex");
    const fallback = tryWrite(`${stem}-${stamp}-${hex}${ext}`);
    if (fallback) return fallback;
  }

  throw new ChatServiceError(409, "Could not allocate unique upload filename");
}

export function sanitizeUploadFilename(rawName: string): string {
  const segments = rawName.split(/[\/\\]+/).filter(Boolean);
  let base = (segments.at(-1) ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!base || base === "." || base === "..") {
    return "attachment";
  }
  base = base
    .replace(/\.\./g, "_")
    .replace(/[^A-Za-z0-9._ -]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .trim();

  if (!base || base === "." || base === ".." || /^[_ .-]+$/.test(base)) {
    return "attachment";
  }

  if (base.length > MAX_UPLOAD_BASENAME) {
    const ext = extname(base);
    const safeExt = ext.length > 0 && ext.length <= 16 ? ext : "";
    const stemLimit = Math.max(1, MAX_UPLOAD_BASENAME - safeExt.length);
    const stem = base.slice(0, base.length - safeExt.length).slice(0, stemLimit).trim();
    base = `${stem || "attachment"}${safeExt}`;
  }

  return base;
}

function extractSuggestion(
  agent: Agent | undefined,
  screen: string,
  status: PaneStatus,
): string | undefined {
  if (!screen || !agent?.suggestion || status === "working" || status === "blocked") {
    return undefined;
  }
  try {
    const raw = agent.suggestion(screen);
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export class ChatService {
  readonly #muxer: MuxerClientLike;
  readonly #resolveAgent: (tab: MuxerTab) => { info: AgentInfo | null; agent: Agent | undefined };
  readonly #modelPollMs: number;
  readonly #modelPollMax: number;
  readonly #uploadRootDir: string;
  readonly #now: () => Date;
  readonly #cache = new Map<string, CachedTranscript>();
  readonly #helperMeta = new Map<string, CachedHelperMeta>();
  readonly #commandsCache = new Map<string, CachedCommands>();
  readonly #sentAtByTab = new Map<string, number>();
  readonly #recordMeta = new Map<string, CachedRecordMeta>();

  constructor(muxer: MuxerClientLike, options: ChatServiceOptions = {}) {
    this.#muxer = muxer;
    this.#resolveAgent = options.resolveAgent ?? identifyAgent;
    this.#modelPollMs = options.modelPollMs ?? DEFAULT_MODEL_POLL_MS;
    this.#modelPollMax = options.modelPollMax ?? DEFAULT_MODEL_POLL_MAX;
    this.#uploadRootDir = resolveUploadRootDir(options.uploadRootDir);
    this.#now = options.now ?? (() => new Date());
  }

  get uploadRootDir(): string {
    return this.#uploadRootDir;
  }

  get sockPath(): string {
    return this.#muxer.sockPath;
  }

  async health(): Promise<HealthResponse> {
    try {
      const res = await this.#muxer.listTabs();
      return {
        ok: true,
        service: CHAT_SERVICE_NAME,
        pid: process.pid,
        sock_connected: true,
        muxer: res.muxer,
        sock_path: this.#muxer.sockPath,
      };
    } catch (error) {
      return {
        ok: true,
        service: CHAT_SERVICE_NAME,
        pid: process.pid,
        sock_connected: false,
        muxer: "",
        sock_path: this.#muxer.sockPath,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async listPanes(): Promise<PanesResponse> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      return {
        sock_connected: false,
        muxer: "",
        panes: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }

    this.#pruneCache(tabsRes.tabs);
    const nowMs = this.#now().getTime();
    const panes = await Promise.all(
      tabsRes.tabs.map(async (tab): Promise<PaneSummary> => {
        const { info, agent } = this.#resolveAgent(tab);
        const hasTranscript = await this.#hasAnyTranscript(tab, agent);
        const workActivity = await this.#cachedWorkActivity(tab, agent);
        const status = deriveStatus(tab, agent, {
          workActivity,
          sentAt: this.#sentAtByTab.get(tab.id),
          nowMs,
        });
        const statusMsg = liveStatusMsg(tab);
        return {
          id: tab.id,
          title: tab.title || tab.app || tab.id,
          app: tab.app,
          workspace: tab.workspace,
          workspace_label: tab.workspace_label,
          cwd: tab.cwd,
          cwd_label: tab.cwd_label || (tab.cwd ? basename(tab.cwd) : ""),
          active: tab.active,
          agent: info,
          status,
          ...(statusMsg ? { status_msg: statusMsg } : {}),
          has_transcript: hasTranscript,
        };
      }),
    );

    return {
      sock_connected: true,
      muxer: tabsRes.muxer,
      panes,
    };
  }

  async getPaneChat(tabId: string, options: GetPaneChatOptions = {}): Promise<ChatResponse> {
    const hasBefore = options.before !== undefined;
    const hasAfter = options.after !== undefined;
    if (hasBefore && hasAfter) {
      throw new ChatServiceError(400, "Cannot specify both `before` and `after`");
    }
    const beforeCursor = options.before?.trim();
    const afterCursor = options.after?.trim();
    const requestedConv = options.conversation?.trim() || undefined;
    if (hasBefore && !beforeCursor) {
      throw new ChatServiceError(400, "Cursor `before` cannot be empty");
    }
    if (hasAfter && !afterCursor) {
      throw new ChatServiceError(400, "Cursor `after` cannot be empty");
    }

    if (beforeCursor) {
      return this.#getOlderPage(tabId, beforeCursor, requestedConv);
    }

    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "offline") {
        throw new ChatServiceError(503, error.message);
      }
      throw new ChatServiceError(502, error instanceof Error ? error.message : String(error));
    }

    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    let screen = "";
    try {
      const screenRes = await this.#muxer.getScreen(tabId, { ansi: true });
      screen = screenRes.screen;
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "not_found") {
        throw new ChatServiceError(404, `Pane not found: ${tabId}`);
      }
      // 501 Not Implemented or transient capture miss: proceed with empty screen
    }

    const { info, agent } = this.#resolveAgent(tab);
    const question = this.#readQuestion(agent, screen);
    const sentAt = this.#sentAtByTab.get(tab.id);
    const nowMs = this.#now().getTime();
    const basePane = (hasTranscript: boolean, status: PaneStatus): PaneSummary =>
      this.#buildPaneSummary(tab, info, hasTranscript, status);

    if (!info) {
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      return {
        pane: basePane(false, status),
        from: "none",
        reason: "no_agent",
        conversation: null,
        fresh: true,
        before: null,
        after: null,
        entries: [],
        question,
        updated_at: Date.now(),
      };
    }

    if (!agent?.records) {
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = mergeLiveRuns(agent, screen, undefined);
      return {
        pane: basePane(false, status),
        from: "none",
        reason: "unsupported_agent",
        conversation: null,
        fresh: true,
        before: null,
        after: null,
        entries: [],
        ...(liveRuns ? { runs: liveRuns } : {}),
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      };
    }

    const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
    if (resolved.kind === "fresh") {
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = mergeLiveRuns(agent, screen, undefined);
      return {
        pane: basePane(false, status),
        from: "record",
        conversation: resolved.begun ? basename(resolved.begun) : null,
        fresh: true,
        before: null,
        after: null,
        entries: [],
        ...(liveRuns ? { runs: liveRuns } : {}),
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      };
    }

    if (resolved.kind === "none") {
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = mergeLiveRuns(agent, screen, undefined);
      return {
        pane: basePane(false, status),
        from: "none",
        reason: "no_transcript",
        conversation: null,
        fresh: true,
        before: null,
        after: null,
        entries: [],
        ...(liveRuns ? { runs: liveRuns } : {}),
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      };
    }

    const recordPath = resolved.path;
    const conversation = basename(recordPath);
    const sameRequestedConv = !requestedConv || requestedConv === conversation;
    const wantDelta = Boolean(afterCursor && sameRequestedConv);

    const [mark, initialParsed, workData, pages] = await Promise.all([
      agent.records.mark(recordPath).catch(() => null),
      wantDelta
        ? this.#readTranscript(agent.records, recordPath, tab.cwd, { after: afterCursor })
        : this.#readTranscript(agent.records, recordPath, tab.cwd),
      this.#collectWork(agent.records, recordPath, tab.cwd),
      this.#collectPages(agent.records, recordPath),
    ]);

    let fresh = !wantDelta;
    let parsed = initialParsed;
    if (wantDelta && !parsed) {
      // Rewind or cursor past EOF: fall back to a full fresh page
      parsed = await this.#readTranscript(agent.records, recordPath, tab.cwd);
      fresh = true;
    }

    if (!parsed) {
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        workActivity: workData.activity,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = mergeLiveRuns(agent, screen, undefined);
      return {
        pane: basePane(false, status),
        from: "none",
        reason: "unreadable_transcript",
        conversation: null,
        fresh: true,
        before: null,
        after: null,
        entries: [],
        ...(liveRuns ? { runs: liveRuns } : {}),
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      };
    }

    const prevMeta = this.#recordMeta.get(recordPath);
    const recordedRuns = fresh
      ? extractRuns(parsed.runs)
      : mergeRecordedRuns(prevMeta?.runs, parsed.runs);
    const hasCompletedAssistantEntry = fresh
      ? parsed.entries.some((e) => e.type === "text")
      : Boolean(prevMeta?.hasAssistantText) || parsed.entries.some((e) => e.type === "text");

    this.#setRecordMeta(recordPath, {
      mark,
      ...(recordedRuns ? { runs: recordedRuns } : {}),
      hasAssistantText: hasCompletedAssistantEntry,
      work: workData,
      ...(pages ? { pages } : {}),
    });

    const status = deriveStatus(tab, agent, {
      screen,
      hasQuestion: question !== null,
      workActivity: workData.activity,
      hasCompletedAssistantEntry,
      sentAt,
      nowMs,
    });
    const suggestion = extractSuggestion(agent, screen, status);
    const mergedRuns = mergeLiveRuns(agent, screen, recordedRuns);

    return {
      pane: basePane(true, status),
      from: "record",
      conversation,
      fresh,
      before: fresh ? parsed.before : null,
      after: parsed.after,
      entries: parsed.entries,
      ...(mergedRuns ? { runs: mergedRuns } : {}),
      ...(workData.tasks ? { tasks: workData.tasks } : {}),
      ...(workData.plan ? { plan: workData.plan } : {}),
      ...(workData.goal ? { goal: workData.goal } : {}),
      ...(workData.worked !== undefined ? { worked: workData.worked } : {}),
      ...(workData.worked_whole !== undefined ? { worked_whole: workData.worked_whole } : {}),
      ...(pages ? { pages } : {}),
      question,
      ...(suggestion ? { suggestion } : {}),
      updated_at: Date.now(),
    };
  }

  async pollPaneState(
    tabId: string,
    state: PollPaneStateInput,
  ): Promise<PollPaneStateResult> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "offline") {
        throw new ChatServiceError(503, error.message);
      }
      throw new ChatServiceError(502, error instanceof Error ? error.message : String(error));
    }

    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    let screen = "";
    try {
      const screenRes = await this.#muxer.getScreen(tabId, { ansi: true });
      screen = screenRes.screen;
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "not_found") {
        throw new ChatServiceError(404, `Pane not found: ${tabId}`);
      }
    }

    const { info, agent } = this.#resolveAgent(tab);
    const question = this.#readQuestion(agent, screen);
    const compacts = readCompacts(agent, screen);
    const sentAt = this.#sentAtByTab.get(tab.id);
    const nowMs = this.#now().getTime();
    const basePane = (hasTranscript: boolean, status: PaneStatus): PaneSummary =>
      this.#buildPaneSummary(tab, info, hasTranscript, status);

    if (!info || !agent?.records) {
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = mergeLiveRuns(agent, screen, undefined);
      return {
        chat: {
          pane: basePane(false, status),
          from: "none",
          reason: !info ? "no_agent" : "unsupported_agent",
          conversation: null,
          fresh: true,
          before: null,
          after: null,
          entries: [],
          ...(liveRuns ? { runs: liveRuns } : {}),
          question,
          ...(suggestion ? { suggestion } : {}),
          updated_at: Date.now(),
        },
        recordPath: null,
        mark: null,
        screen,
        agent,
        compacts,
        unchangedTranscript: false,
      };
    }

    const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
    if (resolved.kind !== "record") {
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = mergeLiveRuns(agent, screen, undefined);
      return {
        chat: {
          pane: basePane(false, status),
          from: resolved.kind === "fresh" ? "record" : "none",
          ...(resolved.kind === "none" ? { reason: "no_transcript" } : {}),
          conversation: resolved.kind === "fresh" && resolved.begun ? basename(resolved.begun) : null,
          fresh: true,
          before: null,
          after: null,
          entries: [],
          ...(liveRuns ? { runs: liveRuns } : {}),
          question,
          ...(suggestion ? { suggestion } : {}),
          updated_at: Date.now(),
        },
        recordPath: null,
        mark: null,
        screen,
        agent,
        compacts,
        unchangedTranscript: false,
      };
    }

    const recordPath = resolved.path;
    const conversation = basename(recordPath);
    const mark = await agent.records.mark(recordPath).catch(() => null);
    const sameRecord = state.recordPath === recordPath && state.after !== null;
    const cachedMeta = this.#recordMeta.get(recordPath);

    // Fast path: record mark unchanged since last poll — skip transcript & pages re-read
    if (sameRecord && mark !== null && state.mark === mark && cachedMeta) {
      const hasRunningTask = Boolean(cachedMeta.work.tasks?.some((t) => t.state === "runs"));
      const workData = hasRunningTask
        ? await this.#collectWork(agent.records, recordPath, tab.cwd)
        : cachedMeta.work;
      if (hasRunningTask) {
        this.#setRecordMeta(recordPath, { ...cachedMeta, work: workData });
      }
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        workActivity: workData.activity,
        hasCompletedAssistantEntry: cachedMeta.hasAssistantText,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const mergedRuns = mergeLiveRuns(agent, screen, cachedMeta.runs);
      return {
        chat: {
          pane: basePane(true, status),
          from: "record",
          conversation,
          fresh: false,
          before: null,
          after: state.after,
          entries: [],
          ...(mergedRuns ? { runs: mergedRuns } : {}),
          ...(workData.tasks ? { tasks: workData.tasks } : {}),
          ...(workData.plan ? { plan: workData.plan } : {}),
          ...(workData.goal ? { goal: workData.goal } : {}),
          ...(workData.worked !== undefined ? { worked: workData.worked } : {}),
          ...(workData.worked_whole !== undefined ? { worked_whole: workData.worked_whole } : {}),
          ...(cachedMeta.pages ? { pages: cachedMeta.pages } : {}),
          question,
          ...(suggestion ? { suggestion } : {}),
          updated_at: Date.now(),
        },
        recordPath,
        mark,
        screen,
        agent,
        compacts,
        unchangedTranscript: true,
      };
    }

    const [initialParsed, workData, pages] = await Promise.all([
      sameRecord
        ? this.#readTranscript(agent.records, recordPath, tab.cwd, { after: state.after! })
        : this.#readTranscript(agent.records, recordPath, tab.cwd),
      this.#collectWork(agent.records, recordPath, tab.cwd),
      this.#collectPages(agent.records, recordPath),
    ]);

    let fresh = !sameRecord;
    let parsed = initialParsed;
    if (sameRecord && !parsed) {
      parsed = await this.#readTranscript(agent.records, recordPath, tab.cwd);
      fresh = true;
    }

    if (!parsed) {
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        workActivity: workData.activity,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = mergeLiveRuns(agent, screen, undefined);
      return {
        chat: {
          pane: basePane(false, status),
          from: "none",
          reason: "unreadable_transcript",
          conversation: null,
          fresh: true,
          before: null,
          after: null,
          entries: [],
          ...(liveRuns ? { runs: liveRuns } : {}),
          question,
          ...(suggestion ? { suggestion } : {}),
          updated_at: Date.now(),
        },
        recordPath: null,
        mark: null,
        screen,
        agent,
        compacts,
        unchangedTranscript: false,
      };
    }

    const recordedRuns = fresh
      ? extractRuns(parsed.runs)
      : mergeRecordedRuns(cachedMeta?.runs, parsed.runs);
    const hasCompletedAssistantEntry = fresh
      ? parsed.entries.some((e) => e.type === "text")
      : Boolean(cachedMeta?.hasAssistantText) || parsed.entries.some((e) => e.type === "text");

    this.#setRecordMeta(recordPath, {
      mark,
      ...(recordedRuns ? { runs: recordedRuns } : {}),
      hasAssistantText: hasCompletedAssistantEntry,
      work: workData,
      ...(pages ? { pages } : {}),
    });

    const status = deriveStatus(tab, agent, {
      screen,
      hasQuestion: question !== null,
      workActivity: workData.activity,
      hasCompletedAssistantEntry,
      sentAt,
      nowMs,
    });
    const suggestion = extractSuggestion(agent, screen, status);
    const mergedRuns = mergeLiveRuns(agent, screen, recordedRuns);

    return {
      chat: {
        pane: basePane(true, status),
        from: "record",
        conversation,
        fresh,
        before: fresh ? parsed.before : null,
        after: parsed.after,
        entries: parsed.entries,
        ...(mergedRuns ? { runs: mergedRuns } : {}),
        ...(workData.tasks ? { tasks: workData.tasks } : {}),
        ...(workData.plan ? { plan: workData.plan } : {}),
        ...(workData.goal ? { goal: workData.goal } : {}),
        ...(workData.worked !== undefined ? { worked: workData.worked } : {}),
        ...(workData.worked_whole !== undefined ? { worked_whole: workData.worked_whole } : {}),
        ...(pages ? { pages } : {}),
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      },
      recordPath,
      mark,
      screen,
      agent,
      compacts,
      unchangedTranscript: false,
    };
  }

  async #getOlderPage(
    tabId: string,
    beforeCursor: string,
    requestedConv?: string,
  ): Promise<ChatResponse> {
    const { tab, info, agent, recordPath } = await this.#resolveActiveRecordPath(
      tabId,
      requestedConv,
    );
    const conversation = basename(recordPath);
    if (requestedConv && requestedConv !== conversation) {
      throw new ChatServiceError(409, "Conversation has changed");
    }

    const parsed = await this.#readTranscript(agent.records!, recordPath, tab.cwd, {
      before: beforeCursor,
    });
    if (!parsed) {
      throw new ChatServiceError(404, "Older conversation page not found");
    }

    const cachedMeta = this.#recordMeta.get(recordPath);
    const status = deriveStatus(tab, agent, {
      workActivity: cachedMeta?.work.activity,
      hasCompletedAssistantEntry: cachedMeta?.hasAssistantText,
      sentAt: this.#sentAtByTab.get(tab.id),
      nowMs: this.#now().getTime(),
    });

    return {
      pane: this.#buildPaneSummary(tab, info, true, status),
      from: "record",
      conversation,
      fresh: false,
      before: parsed.before,
      after: null,
      entries: parsed.entries,
      question: null,
      updated_at: Date.now(),
    };
  }

  async getToolDetail(
    tabId: string,
    entryId: string,
    options: LookupEntryOptions = {},
  ): Promise<ToolDetail> {
    const cleanEntryId = entryId.trim();
    if (!cleanEntryId) {
      throw new ChatServiceError(400, "Entry id cannot be empty");
    }

    const { tab, agent, targetPath } = await this.#resolveEntryTarget(tabId, options);
    const rawDetail = await agent.records!.detail(targetPath, cleanEntryId).catch(() => null);
    if (!rawDetail) {
      throw new ChatServiceError(404, `Tool detail not found for entry: ${cleanEntryId}`);
    }
    return formatToolDetail(rawDetail, tab.cwd) ?? {};
  }

  async getEntryPicture(
    tabId: string,
    entryId: string,
    index: number,
    options: LookupEntryOptions = {},
  ): Promise<EntryPictureResult> {
    const cleanEntryId = entryId.trim();
    if (!cleanEntryId) {
      throw new ChatServiceError(400, "Entry id cannot be empty");
    }
    if (!Number.isInteger(index) || index < 0) {
      throw new ChatServiceError(400, "Picture index must be a non-negative integer");
    }

    const { agent, targetPath } = await this.#resolveEntryTarget(tabId, options);
    if (!agent.records?.picture) {
      throw new ChatServiceError(404, "Pictures are not supported for this agent");
    }

    const pic = await agent.records.picture(targetPath, cleanEntryId, index).catch(() => null);
    if (!pic || typeof pic.data !== "string" || typeof pic.type !== "string") {
      throw new ChatServiceError(404, `Picture not found for entry: ${cleanEntryId}`);
    }
    const contentType = pic.type.trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIME_RE.test(contentType)) {
      throw new ChatServiceError(415, `Unsupported picture type: ${pic.type}`);
    }
    const decoded = Buffer.from(pic.data, "base64");
    const bytes = new Uint8Array(new ArrayBuffer(decoded.byteLength));
    bytes.set(decoded);
    if (bytes.byteLength === 0) {
      throw new ChatServiceError(404, `Empty picture payload for entry: ${cleanEntryId}`);
    }
    return { contentType, bytes };
  }

  async getHelperChat(
    tabId: string,
    taskId: string,
    options: { before?: string } = {},
  ): Promise<ChatResponse> {
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) {
      throw new ChatServiceError(400, "Helper task id cannot be empty");
    }
    const hasBefore = options.before !== undefined;
    const beforeCursor = options.before?.trim();
    if (hasBefore && !beforeCursor) {
      throw new ChatServiceError(400, "Cursor `before` cannot be empty");
    }

    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "offline") {
        throw new ChatServiceError(503, error.message);
      }
      throw new ChatServiceError(502, error instanceof Error ? error.message : String(error));
    }

    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { info, agent } = this.#resolveAgent(tab);
    if (!info || !agent?.records?.helper) {
      throw new ChatServiceError(404, "Subagent transcripts are not supported for this pane");
    }

    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch {
      screen = "";
    }
    const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
    const recordPath = resolved.kind === "record" ? resolved.path : null;

    if (!recordPath) {
      throw new ChatServiceError(404, `No parent transcript found for pane: ${tabId}`);
    }

    const helperPath = await agent.records.helper(recordPath, cleanTaskId).catch(() => null);
    if (!helperPath) {
      throw new ChatServiceError(404, `Subagent transcript not found for task: ${cleanTaskId}`);
    }

    const [parsed, workData] = await Promise.all([
      this.#readTranscript(
        agent.records,
        helperPath,
        tab.cwd,
        beforeCursor ? { before: beforeCursor } : undefined,
      ),
      this.#collectWork(agent.records, recordPath, tab.cwd),
    ]);

    if (!parsed) {
      throw new ChatServiceError(404, `Subagent transcript unreadable for task: ${cleanTaskId}`);
    }

    const matchingTask = workData.tasks?.find((t) => t.id === cleanTaskId);
    const pane = this.#buildPaneSummary(
      tab,
      info,
      true,
      deriveStatus(tab, agent, {
        workActivity: workData.activity,
        sentAt: this.#sentAtByTab.get(tab.id),
        nowMs: this.#now().getTime(),
      }),
    );

    return {
      pane,
      from: "record",
      conversation: basename(helperPath),
      fresh: !beforeCursor,
      before: parsed.before,
      after: beforeCursor ? null : parsed.after,
      entries: parsed.entries,
      ...(parsed.runs ? { runs: parsed.runs } : {}),
      helper: cleanTaskId,
      ...(matchingTask ? { task: matchingTask } : {}),
      question: null,
      updated_at: Date.now(),
    };
  }

  async listCommands(tabId: string): Promise<CommandsResponse> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "offline") {
        throw new ChatServiceError(503, error.message);
      }
      throw new ChatServiceError(502, error instanceof Error ? error.message : String(error));
    }

    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { agent } = this.#resolveAgent(tab);
    if (!agent?.commands) {
      return { commands: [] };
    }

    const running = runningOf(tab);
    const cwd = running.folder || "";
    const pid = pidOf(tab);
    const cachedTranscript = this.#cache.get(tab.id);
    let recordPath: string | undefined;
    if (agent.records && matchesCachedTab(cachedTranscript, agent.id, tab)) {
      let screen = "";
      try {
        screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
      } catch {
        screen = "";
      }
      const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
      if (resolved.kind === "record") {
        recordPath = resolved.path;
      }
    }

    const cacheKey = `${tab.id}\0${agent.id}\0${cwd}\0${pid}\0${recordPath ?? ""}`;
    const now = Date.now();
    const cachedCommands = this.#commandsCache.get(cacheKey);
    if (cachedCommands && now - cachedCommands.at < COMMANDS_CACHE_TTL_MS) {
      return { commands: cachedCommands.commands };
    }

    let rawCommands;
    try {
      rawCommands = await agent.commands(cwd, running.processes, recordPath);
    } catch {
      return { commands: [] };
    }

    const commands = normalizeSlashCommands(rawCommands);
    if (this.#commandsCache.size >= MAX_COMMANDS_CACHE) {
      const oldestKey = this.#commandsCache.keys().next().value;
      if (oldestKey !== undefined) this.#commandsCache.delete(oldestKey);
    }
    this.#commandsCache.set(cacheKey, { at: now, commands });
    return { commands };
  }

  async listModels(tabId: string): Promise<ModelsResponse> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "offline") {
        throw new ChatServiceError(503, error.message);
      }
      throw new ChatServiceError(502, error instanceof Error ? error.message : String(error));
    }

    this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { agent } = this.#resolveAgent(tab);
    if (!agent?.models) {
      return { supported: false, models: [] };
    }

    let listed: ModelChoiceItem[] | null = null;
    try {
      listed = await agent.models.list();
    } catch {
      listed = null;
    }

    return {
      supported: true,
      models: Array.isArray(listed) ? listed : [],
      ...(agent.models.keeps ? { keeps: true } : {}),
    };
  }

  async changeModel(tabId: string, req: ModelChangeRequest): Promise<ModelChangeResponse> {
    if (
      (req.model !== undefined && typeof req.model !== "string") ||
      (req.effort !== undefined && typeof req.effort !== "string")
    ) {
      throw new ChatServiceError(400, "Fields `model` and `effort` must be strings.");
    }
    const requestedModel = typeof req.model === "string" ? req.model.trim() : "";
    const requestedEffort = typeof req.effort === "string" ? req.effort.trim() : "";
    if (Boolean(requestedModel) === Boolean(requestedEffort)) {
      throw new ChatServiceError(400, "Provide exactly one of `model` or `effort`.");
    }

    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "offline") {
        throw new ChatServiceError(503, error.message);
      }
      throw new ChatServiceError(502, error instanceof Error ? error.message : String(error));
    }

    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { agent } = this.#resolveAgent(tab);
    if (!agent?.models) {
      throw new ChatServiceError(400, "Model switching is not supported for this agent.");
    }

    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch (error) {
      if (error instanceof MuxerClientError) {
        if (error.kind === "not_found") {
          throw new ChatServiceError(404, `Pane not found: ${tabId}`);
        }
        if (error.kind === "offline") {
          throw new ChatServiceError(503, error.message);
        }
      }
      screen = "";
    }

    let hasQuestion = false;
    if (agent.question && screen) {
      try {
        const asked = agent.question(screen);
        hasQuestion = Boolean(asked && typeof asked === "object");
      } catch {
        hasQuestion = false;
      }
    }

    let resolvedRecordPath: string | null = null;
    if (agent.records) {
      const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
      if (resolved.kind === "record") {
        resolvedRecordPath = resolved.path;
      }
    }
    const workActivity = resolvedRecordPath && agent.records?.work
      ? (await agent.records.work(resolvedRecordPath, false).catch(() => null))?.activity
      : undefined;
    const status = deriveStatus(tab, agent, {
      screen,
      hasQuestion,
      workActivity,
      sentAt: this.#sentAtByTab.get(tab.id),
      nowMs: this.#now().getTime(),
    });
    if (status === "working" || status === "blocked") {
      throw new ChatServiceError(
        409,
        "Wait for the current turn to finish before switching model or effort.",
      );
    }

    let models: ModelChoiceItem[] | null = null;
    try {
      models = await agent.models.list();
    } catch {
      models = null;
    }
    if (!models || models.length === 0) {
      throw new ChatServiceError(502, "Model list is currently unavailable for this agent.");
    }

    // Resolve current runs from active transcript merged with live screen readout
    let recordedRuns: ChatRuns | undefined;
    if (agent.records && resolvedRecordPath) {
      const stretch = await agent.records.read(resolvedRecordPath).catch(() => null);
      recordedRuns = extractRuns(stretch?.runs);
    }
    const currentRuns = mergeLiveRuns(agent, screen, recordedRuns);

    let chosenModel: ModelChoiceItem | undefined;
    if (requestedModel) {
      chosenModel = models.find((m) => m.id === requestedModel);
      if (!chosenModel) {
        throw new ChatServiceError(400, `Unknown model: ${requestedModel}`);
      }
    } else {
      const activeModel = currentRuns ? listedAs(models, currentRuns as Runs) : undefined;
      if (activeModel) {
        if (!activeModel.efforts.includes(requestedEffort)) {
          throw new ChatServiceError(
            400,
            `Unsupported effort "${requestedEffort}" for ${activeModel.name}.`,
          );
        }
      } else if (!models.some((m) => m.efforts.includes(requestedEffort))) {
        throw new ChatServiceError(400, `Unsupported effort: ${requestedEffort}`);
      }
    }

    const changeObj: ModelChange = requestedModel
      ? { request: crypto.randomUUID(), program: agent.id, model: requestedModel }
      : { request: crypto.randomUUID(), program: agent.id, effort: requestedEffort };
    const typed = agent.models.change(changeObj, (currentRuns ?? {}) as Runs, models);

    try {
      await this.#muxer.sendInput(tabId, { text: typed.words, submit: true });
    } catch (error) {
      throw this.#mapMuxerError(error);
    }

    let latestScreen = screen;
    let confirmed = false;
    let lastPressKey = "";

    for (let step = 0; step < this.#modelPollMax; step++) {
      await Bun.sleep(this.#modelPollMs);
      try {
        latestScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
      } catch (error) {
        if (
          error instanceof MuxerClientError &&
          (error.kind === "offline" || error.kind === "not_found")
        ) {
          break;
        }
        continue;
      }

      const plainNormalized = Bun.stripANSI(latestScreen).replace(/\s+/g, " ");
      if (typed.done.test(plainNormalized)) {
        confirmed = true;
        break;
      }

      if (typed.press) {
        let press = null;
        try {
          press = typed.press(latestScreen);
        } catch {
          press = null;
        }
        if (press) {
          const pressKey =
            "text" in press ? `t:${press.at}:${press.text}` : `k:${press.at}:${press.key}`;
          if (pressKey !== lastPressKey) {
            lastPressKey = pressKey;
            if ("text" in press) {
              await this.#muxer.sendInput(tabId, { text: press.text }).catch((e) => {
                throw this.#mapMuxerError(e);
              });
            } else {
              const norm = normalizeMuxerKey(press.key);
              if (norm) {
                await this.#muxer.sendInput(tabId, { keys: [norm] }).catch((e) => {
                  throw this.#mapMuxerError(e);
                });
              } else {
                await this.#muxer.sendInput(tabId, { text: press.key }).catch((e) => {
                  throw this.#mapMuxerError(e);
                });
              }
            }
          }
        }
      }
    }

    let baseRuns: ChatRuns | undefined = currentRuns;
    if (confirmed) {
      if (chosenModel) {
        const nextEffort =
          currentRuns?.effort && chosenModel.efforts.includes(currentRuns.effort)
            ? currentRuns.effort
            : chosenModel.usual;
        baseRuns = {
          ...(currentRuns ?? {}),
          model: { id: chosenModel.id, name: chosenModel.name },
          effort: chosenModel.efforts.length > 0 ? nextEffort : null,
        };
      } else if (requestedEffort) {
        baseRuns = {
          ...(currentRuns ?? {}),
          effort: requestedEffort,
        };
      }
    }
    const nextRuns = mergeLiveRuns(agent, latestScreen, baseRuns);

    return {
      ok: true,
      confirmed,
      ...(nextRuns ? { runs: nextRuns } : {}),
    };
  }

  async uploadFile(tabId: string, rawName: string, data: Uint8Array): Promise<UploadResponse> {
    if (data.byteLength === 0) {
      throw new ChatServiceError(400, "Upload body cannot be empty");
    }
    if (data.byteLength > MAX_UPLOAD_BYTES) {
      throw new ChatServiceError(413, `Upload exceeds ${MAX_UPLOAD_BYTES} byte limit`);
    }

    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "offline") {
        throw new ChatServiceError(503, error.message);
      }
      throw new ChatServiceError(502, error instanceof Error ? error.message : String(error));
    }

    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { agent } = this.#resolveAgent(tab);
    const now = this.#now();
    const dateDir = formatUploadDateDir(now);
    const safeName = sanitizeUploadFilename(rawName);
    const rootDir = resolve(this.#uploadRootDir);
    const datedDir = resolve(rootDir, dateDir);
    if (!datedDir.startsWith(rootDir + sep)) {
      throw new ChatServiceError(400, "Invalid upload date directory");
    }

    mkdirSync(datedDir, { recursive: true, mode: 0o700 });
    chmodSync(datedDir, 0o700);

    const { savedPath, savedName } = writeUploadExclusive(datedDir, safeName, data, now);

    const reference = agent?.names ? agent.names(savedPath) : behindAt(savedPath);
    return {
      path: savedPath,
      name: savedName,
      reference,
      size: data.byteLength,
    };
  }

  async sendMessage(tabId: string, text: string): Promise<{ ok: true }> {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new ChatServiceError(400, "Message text cannot be empty");
    }
    try {
      await this.#muxer.sendInput(tabId, { text, submit: true });
      this.#recordSentAt(tabId);
      return { ok: true };
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
  }

  async sendAction(tabId: string, action: ActionRequest): Promise<{ ok: true }> {
    if (action.interrupt) {
      await this.#interruptTab(tabId);
      return { ok: true };
    }

    const answerText =
      typeof action.answer_text === "string" && action.answer_text.trim().length > 0
        ? action.answer_text.trim()
        : null;

    if (action.option_id || answerText) {
      await this.#answerOption(tabId, action.option_id ?? null, answerText);
      return { ok: true };
    }

    const keys: string[] = [];
    if (action.keys && action.keys.length > 0) {
      for (const rawKey of action.keys) {
        const normalized = normalizeMuxerKey(rawKey);
        if (!normalized) {
          throw new ChatServiceError(400, `Unsupported key: ${rawKey}`);
        }
        keys.push(normalized);
      }
    }

    if (keys.length === 0 && !action.text && !action.submit) {
      throw new ChatServiceError(400, "Action requires interrupt, option_id, keys, text, or submit");
    }

    try {
      await this.#muxer.sendInput(tabId, {
        ...(action.text ? { text: action.text } : {}),
        ...(keys.length > 0 ? { keys } : {}),
        ...(action.submit ? { submit: true } : {}),
      });
      return { ok: true };
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
  }

  #buildPaneSummary(
    tab: MuxerTab,
    info: AgentInfo | null,
    hasTranscript: boolean,
    status: PaneStatus,
  ): PaneSummary {
    const statusMsg = liveStatusMsg(tab);
    return {
      id: tab.id,
      title: tab.title || tab.app || tab.id,
      app: tab.app,
      workspace: tab.workspace,
      workspace_label: tab.workspace_label,
      cwd: tab.cwd,
      cwd_label: tab.cwd_label || (tab.cwd ? basename(tab.cwd) : ""),
      active: tab.active,
      agent: info,
      status,
      ...(statusMsg ? { status_msg: statusMsg } : {}),
      has_transcript: hasTranscript,
    };
  }

  #readQuestion(agent: Agent | undefined, screen: string): PendingQuestion | null {
    if (!agent?.question || !screen) return null;
    try {
      const asked = agent.question(screen);
      if (asked && typeof asked === "object") {
        return toPendingQuestion(asked, agent, screen);
      }
    } catch {
      // ignore screen question parse error
    }
    return null;
  }

  #setRecordMeta(recordPath: string, meta: CachedRecordMeta): void {
    this.#recordMeta.delete(recordPath);
    if (this.#recordMeta.size >= MAX_RECORD_META_CACHE) {
      const oldest = this.#recordMeta.keys().next().value;
      if (oldest !== undefined) this.#recordMeta.delete(oldest);
    }
    this.#recordMeta.set(recordPath, meta);
  }

  async #resolveActiveRecordPath(
    tabId: string,
    preferredConversation?: string,
  ): Promise<{ tab: MuxerTab; info: AgentInfo; agent: Agent; recordPath: string }> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "offline") {
        throw new ChatServiceError(503, error.message);
      }
      throw new ChatServiceError(502, error instanceof Error ? error.message : String(error));
    }

    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { info, agent } = this.#resolveAgent(tab);
    if (!info || !agent?.records) {
      throw new ChatServiceError(404, "Transcript records are not supported for this pane");
    }

    const cached = this.#cache.get(tab.id);
    if (
      preferredConversation &&
      matchesCachedTab(cached, agent.id, tab) &&
      basename(cached.recordPath) === preferredConversation
    ) {
      return { tab, info, agent, recordPath: cached.recordPath };
    }

    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "not_found") {
        throw new ChatServiceError(404, `Pane not found: ${tabId}`);
      }
    }

    const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
    if (resolved.kind !== "record") {
      throw new ChatServiceError(404, `No active transcript found for pane: ${tabId}`);
    }
    return { tab, info, agent, recordPath: resolved.path };
  }

  async #resolveEntryTarget(
    tabId: string,
    options: LookupEntryOptions,
  ): Promise<{ tab: MuxerTab; info: AgentInfo; agent: Agent; targetPath: string }> {
    const requestedConv = options.conversation?.trim() || undefined;
    const helperId = options.helper?.trim() || undefined;
    const { tab, info, agent, recordPath } = await this.#resolveActiveRecordPath(
      tabId,
      helperId ? undefined : requestedConv,
    );

    let targetPath = recordPath;
    if (helperId) {
      if (!agent.records?.helper) {
        throw new ChatServiceError(404, "Subagent transcripts are not supported for this pane");
      }
      const helperPath = await agent.records.helper(recordPath, helperId).catch(() => null);
      if (!helperPath) {
        throw new ChatServiceError(404, `Subagent transcript not found for task: ${helperId}`);
      }
      targetPath = helperPath;
    }

    if (requestedConv && basename(targetPath) !== requestedConv) {
      throw new ChatServiceError(409, "Conversation has changed");
    }
    return { tab, info, agent, targetPath };
  }

  async #readTranscript(
    records: Records,
    recordPath: string,
    cwd: string,
    cursor?: { before?: string; after?: string },
  ): Promise<{
    entries: ChatEntry[];
    before: string | null;
    after: string | null;
    runs?: ChatRuns;
  } | null> {
    const from =
      cursor?.after !== undefined
        ? { after: cursor.after, files: true }
        : cursor?.before !== undefined
          ? { before: cursor.before, files: true }
          : { files: true };
    const stretch = await records.read(recordPath, from).catch(() => null);
    if (!stretch) return null;

    const entries = stretch.entries.map((entry): ChatEntry => toChatEntry(entry, cwd));
    const runs = extractRuns(stretch.runs);
    return {
      entries,
      before: stretch.before,
      after: cursor?.before !== undefined ? null : stretch.after,
      ...(runs ? { runs } : {}),
    };
  }

  async #collectPages(records: Records, recordPath: string): Promise<ChatPage[] | undefined> {
    if (!records.pages) return undefined;
    const raw = await records.pages(recordPath).catch(() => null);
    if (!raw || raw.length === 0) return undefined;
    const pages: ChatPage[] = [];
    for (const page of raw) {
      const safeUrl = sanitizeHttpUrl(page.url);
      if (!safeUrl) continue;
      pages.push({
        url: safeUrl,
        title: page.title ?? null,
        at: page.at ?? null,
      });
    }
    return pages.length > 0 ? pages : undefined;
  }

  async #readHelperMeta(
    records: Records,
    helperPath: string,
    cwd: string,
  ): Promise<Omit<CachedHelperMeta, "mark">> {
    const mark = await records.mark(helperPath).catch(() => "");
    const cached = this.#helperMeta.get(helperPath);
    if (cached && mark && cached.mark === mark) {
      return {
        ...(cached.step ? { step: cached.step } : {}),
        ...(cached.model ? { model: cached.model } : {}),
        ...(cached.tokens !== undefined ? { tokens: cached.tokens } : {}),
      };
    }

    const [ran, stretch] = await Promise.all([
      records.ran ? records.ran(helperPath).catch(() => null) : Promise.resolve(null),
      records.read(helperPath).catch(() => null),
    ]);

    let step: string | undefined;
    if (stretch) {
      for (let i = stretch.entries.length - 1; i >= 0; i--) {
        const entry = stretch.entries[i]!;
        if (entry.type === "tool") {
          const relSummary = entry.summary ? relativizePath(entry.summary, cwd) : "";
          const raw = relSummary ? `${entry.name} ${relSummary}` : entry.name;
          step = raw.length > 140 ? `${raw.slice(0, 139)}…` : raw;
          break;
        }
      }
    }

    const model = ran?.model ?? stretch?.runs?.model?.name;
    const tokens = ran?.tokens ?? stretch?.runs?.context?.used;

    if (mark) {
      if (this.#helperMeta.size >= MAX_HELPER_META_CACHE) {
        const oldestKey = this.#helperMeta.keys().next().value;
        if (oldestKey !== undefined) this.#helperMeta.delete(oldestKey);
      }
      this.#helperMeta.set(helperPath, {
        mark,
        ...(step ? { step } : {}),
        ...(model ? { model } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
      });
    }

    return {
      ...(step ? { step } : {}),
      ...(model ? { model } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
    };
  }

  #recordSentAt(tabId: string): void {
    this.#sentAtByTab.delete(tabId);
    if (this.#sentAtByTab.size >= MAX_SENT_AT_CACHE) {
      const oldest = this.#sentAtByTab.keys().next().value;
      if (oldest !== undefined) this.#sentAtByTab.delete(oldest);
    }
    this.#sentAtByTab.set(tabId, this.#now().getTime());
  }

  #pruneCache(tabs: readonly MuxerTab[]): Set<string> {
    const liveById = new Map<string, MuxerTab>();
    for (const tab of tabs) {
      liveById.set(tab.id, tab);
    }
    for (const [tabId, cached] of this.#cache.entries()) {
      const liveTab = liveById.get(tabId);
      if (!liveTab || cached.cwd !== liveTab.cwd || cached.pid !== pidOf(liveTab)) {
        this.#cache.delete(tabId);
      }
    }
    return new Set(liveById.keys());
  }

  async #cachedWorkActivity(
    tab: MuxerTab,
    agent: Agent | undefined,
  ): Promise<Work["activity"]> {
    if (!agent?.records?.work) return undefined;
    const cached = this.#cache.get(tab.id);
    if (!matchesCachedTab(cached, agent.id, tab)) {
      return undefined;
    }
    const work = await agent.records.work(cached.recordPath, false).catch(() => null);
    return work?.activity;
  }

  async #interruptTab(tabId: string): Promise<void> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { agent } = this.#resolveAgent(tab);
    if (!agent) {
      try {
        await this.#muxer.sendInput(tabId, { interrupt: true });
        return;
      } catch (error) {
        throw this.#mapMuxerError(error);
      }
    }

    let stopSpec: string | null = "esc";
    if (agent.stop) {
      let screen = "";
      try {
        screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
      } catch (error) {
        if (error instanceof MuxerClientError && error.kind === "not_found") {
          throw new ChatServiceError(404, `Pane not found: ${tabId}`);
        }
        screen = "";
      }
      try {
        stopSpec = agent.stop(screen);
      } catch {
        stopSpec = null;
      }
    }

    if (!stopSpec || !stopSpec.trim()) {
      return;
    }

    const tokens = stopSpec.trim().split(/\s+/).filter(Boolean);
    const keys: string[] = [];
    for (const token of tokens) {
      const normalized = normalizeMuxerKey(token);
      if (normalized) keys.push(normalized);
    }

    if (keys.length === 0) {
      return;
    }

    try {
      if (keys.length === 1 && keys[0] === "Ctrl-C") {
        await this.#muxer.sendInput(tabId, { interrupt: true });
      } else {
        await this.#muxer.sendInput(tabId, { keys });
      }
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
  }

  async #collectWork(
    records: Records,
    recordPath: string,
    cwd: string,
  ): Promise<CollectedWork> {
    if (!records.work) return {};
    const work = await records.work(recordPath, true).catch(() => null);
    if (!work) return {};

    const rawTasks = sortTasks(work.tasks());
    const tasks = await Promise.all(
      rawTasks.map(async (task): Promise<ChatTask> => {
        let talks = task.talks;
        let kind = task.kind;
        let step = task.step;
        let model = task.model;
        let tokens = task.tokens;

        if (records.helper) {
          const helperPath = await records.helper(recordPath, task.id).catch(() => null);
          if (helperPath) {
            talks = true;
            if (!kind) kind = "helper";
            if (!step || !model || tokens === undefined) {
              const meta = await this.#readHelperMeta(records, helperPath, cwd);
              if (!step && task.state === "runs" && meta.step) step = meta.step;
              if (!model && meta.model) model = meta.model;
              if (tokens === undefined && meta.tokens !== undefined) tokens = meta.tokens;
            }
          }
        }

        return {
          id: task.id,
          title: task.title,
          state: task.state,
          began: task.began,
          ended: task.ended,
          ...(talks ? { talks: true as const } : {}),
          ...(step ? { step } : {}),
          ...(kind ? { kind } : {}),
          ...(model ? { model } : {}),
          ...(tokens !== undefined ? { tokens } : {}),
        };
      }),
    );

    const planSteps = work.plan
      .filter((s) => s.title.trim().length > 0)
      .map((s) => ({ title: s.title, state: s.state }));

    const goal: ChatGoal | undefined =
      work.goal && typeof work.goal.text === "string" && work.goal.text.trim().length > 0
        ? { text: work.goal.text.trim(), state: work.goal.state }
        : undefined;
    const workedMs =
      typeof work.worked === "number" && Number.isFinite(work.worked) && work.worked > 0
        ? Math.round(work.worked)
        : undefined;

    return {
      ...(tasks.length > 0 ? { tasks } : {}),
      ...(planSteps.length > 0 ? { plan: { steps: planSteps } } : {}),
      ...(goal ? { goal } : {}),
      ...(workedMs !== undefined ? { worked: workedMs, worked_whole: Boolean(work.whole) } : {}),
      ...(work.activity ? { activity: work.activity } : {}),
    };
  }

  async #answerOption(
    tabId: string,
    optionId: string | null,
    answerText: string | null,
  ): Promise<void> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) throw new ChatServiceError(404, `Pane not found: ${tabId}`);

    const { agent } = this.#resolveAgent(tab);
    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch {
      screen = "";
    }

    if (agent?.press && screen) {
      let currentScreen = screen;
      let didPress = false;
      let lastPressKey = "";
      for (let step = 0; step < MAX_PRESS_STEPS; step++) {
        let press = null;
        if (answerText) {
          // Ovis agents expect options: [] with text for single-select free-text answers.
          press = agent.press(currentScreen, { options: [], text: answerText });
          if (!press && optionId) {
            press = agent.press(currentScreen, { options: [optionId], text: answerText });
          }
        } else if (optionId) {
          press = agent.press(currentScreen, { options: [optionId], text: null });
        }
        if (!press) break;

        const pressKey =
          "text" in press ? `t:${press.at}:${press.text}` : `k:${press.at}:${press.key}`;
        if (step > 0 && pressKey === lastPressKey) break;
        lastPressKey = pressKey;
        didPress = true;

        if ("text" in press) {
          await this.#muxer.sendInput(tabId, { text: press.text }).catch((e) => {
            throw this.#mapMuxerError(e);
          });
        } else {
          const norm = normalizeMuxerKey(press.key);
          if (norm) {
            await this.#muxer.sendInput(tabId, { keys: [norm] }).catch((e) => {
              throw this.#mapMuxerError(e);
            });
          } else {
            await this.#muxer.sendInput(tabId, { text: press.key }).catch((e) => {
              throw this.#mapMuxerError(e);
            });
          }
          if (press.last) return;
        }
        try {
          currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
        } catch {
          return;
        }
      }
      if (didPress) return;
    }

    // Fallback when agent.press is unavailable or returned null immediately
    if (answerText) {
      try {
        await this.#muxer.sendInput(tabId, { text: answerText, submit: true });
      } catch (error) {
        throw this.#mapMuxerError(error);
      }
      return;
    }

    if (!optionId) return;
    const norm = normalizeMuxerKey(optionId);
    try {
      if (norm) {
        await this.#muxer.sendInput(tabId, { keys: [norm] });
      } else {
        await this.#muxer.sendInput(tabId, { text: optionId, submit: true });
      }
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
  }

  async #hasAnyTranscript(tab: MuxerTab, agent: Agent | undefined): Promise<boolean> {
    if (!agent?.records) return false;
    const cached = this.#cache.get(tab.id);
    if (matchesCachedTab(cached, agent.id, tab)) {
      return true;
    }
    const running = runningOf(tab);
    if (!running.folder && !agent.records.anywhere) return false;
    try {
      const candidates = await agent.records.of(running);
      return candidates.length > 0;
    } catch {
      return false;
    }
  }

  async #resolveRecord(
    tab: MuxerTab,
    agent: Agent,
    records: Records,
    screen: string,
    liveTabIds?: ReadonlySet<string>,
  ): Promise<ResolvedRecord> {
    const pid = pidOf(tab);
    const existingCache = this.#cache.get(tab.id);
    if (existingCache && !matchesCachedTab(existingCache, agent.id, tab)) {
      this.#cache.delete(tab.id);
    }

    const running = runningOf(tab);
    if (!running.folder && !records.anywhere) {
      this.#cache.delete(tab.id);
      return { kind: "none" };
    }

    const plainScreen = screen ? Bun.stripANSI(screen) : "";
    let isUnsaid = false;
    if (plainScreen && agent.unsaid) {
      try {
        isUnsaid = agent.unsaid(plainScreen) !== null;
      } catch {
        isUnsaid = false;
      }
    }

    let parsedClaim: ParsedClaim = { kind: "none" };
    if (records.own) {
      const rawClaim = await records.own(running, []).catch(() => undefined);
      parsedClaim = parseClaim(rawClaim as ClaimLike);
    }

    if (parsedClaim.kind === "begun") {
      this.#cache.delete(tab.id);
      return { kind: "fresh", begun: parsedClaim.begun || null };
    }

    if (parsedClaim.kind === "exact" && parsedClaim.path) {
      if (isUnsaid && !agent.namesAtOnce) {
        this.#cache.delete(tab.id);
        return { kind: "fresh", begun: null };
      }
      this.#cache.set(tab.id, {
        recordPath: parsedClaim.path,
        agentId: agent.id,
        cwd: tab.cwd,
        pid,
        proven: true,
      });
      return { kind: "record", path: parsedClaim.path };
    }

    if (isUnsaid) {
      this.#cache.delete(tab.id);
      return { kind: "fresh", begun: null };
    }

    if (parsedClaim.kind === "conflict") {
      this.#cache.delete(tab.id);
      return { kind: "none" };
    }

    let rawCandidates: string[];
    if (parsedClaim.kind === "among") {
      rawCandidates = [...(parsedClaim.among ?? [])];
    } else {
      try {
        rawCandidates = await records.of(running);
      } catch {
        rawCandidates = [];
      }
    }
    if (rawCandidates.length === 0) {
      this.#cache.delete(tab.id);
      return { kind: "none" };
    }

    const provenByOtherPane = new Set<string>();
    for (const [otherTabId, entry] of this.#cache.entries()) {
      if (otherTabId === tab.id) continue;
      if (!entry.proven) continue;
      if (liveTabIds && !liveTabIds.has(otherTabId)) continue;
      provenByOtherPane.add(entry.recordPath);
    }

    const seen = new Set<string>();
    const candidates: string[] = [];
    for (const candidate of rawCandidates) {
      if (candidates.length >= MAX_CANDIDATES) break;
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      if (provenByOtherPane.has(candidate)) continue;
      const isFed = records.fed ? await records.fed(candidate).catch(() => false) : false;
      if (!isFed) candidates.push(candidate);
    }
    const hintPath = parsedClaim.kind === "hint" ? parsedClaim.hint : undefined;
    if (
      hintPath &&
      !seen.has(hintPath) &&
      !provenByOtherPane.has(hintPath) &&
      rawCandidates.includes(hintPath)
    ) {
      const isFed = records.fed ? await records.fed(hintPath).catch(() => false) : false;
      if (!isFed) candidates.push(hintPath);
    }
    if (candidates.length === 0) {
      this.#cache.delete(tab.id);
      return { kind: "none" };
    }

    const matchScreen = prepareScreenForMatch(agent, plainScreen);
    if (matchScreen) {
      let bestPath: string | null = null;
      let bestScore = 0;

      for (const candidate of candidates) {
        const shown = records.known
          ? await records.known(candidate).catch(() => [])
          : (await records.read(candidate).catch(() => null))?.shown ?? [];
        const score = scoreShownAgainstScreen(shown, matchScreen);
        if (
          score > bestScore ||
          (score > 0 && score === bestScore && candidate === hintPath)
        ) {
          bestScore = score;
          bestPath = candidate;
        }
      }

      if (bestPath && bestScore > 0) {
        this.#cache.set(tab.id, {
          recordPath: bestPath,
          agentId: agent.id,
          cwd: tab.cwd,
          pid,
          proven: false,
        });
        return { kind: "record", path: bestPath };
      }
    }

    const cached = this.#cache.get(tab.id);
    if (
      matchesCachedTab(cached, agent.id, tab) &&
      candidates.includes(cached.recordPath)
    ) {
      return { kind: "record", path: cached.recordPath };
    }

    if (cached) {
      this.#cache.delete(tab.id);
    }
    return { kind: "none" };
  }

  #mapMuxerError(error: unknown): ChatServiceError {
    if (error instanceof ChatServiceError) return error;
    if (error instanceof MuxerClientError) {
      if (error.kind === "offline") return new ChatServiceError(503, error.message);
      if (error.kind === "not_found") return new ChatServiceError(404, error.message);
      if (error.kind === "not_implemented") return new ChatServiceError(501, error.message);
      if (error.kind === "bad_request") return new ChatServiceError(400, error.message);
      return new ChatServiceError(error.status ?? 502, error.message);
    }
    return new ChatServiceError(500, error instanceof Error ? error.message : String(error));
  }
}
