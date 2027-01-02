import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import { behindAt, type Agent, type Asked, type Choice, type Claim, type Records, type Running } from "../vendor/ovis/packages/agents/agent.ts";
import type { Work } from "../vendor/ovis/packages/agents/work.ts";
import { agentOf, asWords, mayRun, whoIsIn } from "../vendor/ovis/packages/agents/index.ts";
import { answersOf, cells, colorsUnder, joined, linesOf, UNREADABLE } from "../vendor/ovis/packages/agents/screen.ts";
import { asksIn } from "../vendor/ovis/packages/wire/asks.ts";
import { listedAs } from "../vendor/ovis/packages/wire/models.ts";
import { KEYS, type Detail, type Entry, type ModelChange, type Runs, type Task } from "../vendor/ovis/packages/wire/v1.ts";
import {
  computeFilePrefixStamp,
  type FilePrefixStamp,
  filterEntriesByActiveOffsets,
  foldAgyTranscriptOffsets,
  invalidateAgyFoldCache,
  isPrefixUnchanged,
  parseByteOffsetCursor,
} from "./agy-dedup.ts";
import {
  type MuxerClientLike,
  MuxerClientError,
  type MuxerCreateTabRequest,
  type MuxerTab,
  normalizeMuxerKey,
} from "./muxer-client.ts";
import { CHAT_SERVICE_NAME } from "./state-file.ts";
import type {
  ActionRequest,
  ActionResponse,
  AgentInfo,
  ChatEntry,
  ChatGoal,
  ChatPage,
  ChatPlan,
  ChatResponse,
  ChatRuns,
  ChatTask,
  ClosePaneResponse,
  CommandsResponse,
  CreatePaneRequest,
  CreatePaneResponse,
  HealthResponse,
  ModelChangeRequest,
  ModelChangeResponse,
  ModelChoiceItem,
  ModelsResponse,
  PanesResponse,
  PaneStatus,
  PaneSummary,
  PendingQuestion,
  PendingQuestionOption,
  ReadNowRequest,
  ReadNowResponse,
  RefusalCode,
  SendMessageOptions,
  SendMessageResponse,
  SlashCommand,
  ToolDetail,
  UploadResponse,
} from "./types.ts";

const MAX_CANDIDATES = 8;
const MAX_TOOL_OUTPUT_CHARS = 6_000;
const MAX_TOOL_DIFF_CHARS = 6_000;
const MAX_TOOL_ARGS_CHARS = 2_000;
const MAX_PRESS_STEPS = 16;
const ANSWER_LOOK_MS = 30;
const ANSWER_DRAWN_MS = 1_000;
const ANSWER_TIMEOUT_MS = 10_000;
const MAX_ANSWER_POLLS = Math.ceil(ANSWER_TIMEOUT_MS / ANSWER_LOOK_MS) + 2;
const MAX_TASKS = 20;
const MAX_HELPER_META_CACHE = 100;
const COMMANDS_CACHE_TTL_MS = 30_000;
const MAX_COMMANDS_CACHE = 64;
const NODE_STATUS_CACHE_TTL_MS = 30_000;
const NODE_STATUS_MISS_TTL_MS = 5_000;
const DEFAULT_MODEL_POLL_MAX = 12;
const DEFAULT_MODEL_POLL_MS = 180;
const DEFAULT_POST_SUBMIT_SETTLE_STEP_MS = 40;
const DEFAULT_POST_SUBMIT_SETTLE_MAX_MS = 600;
const DEFAULT_POST_SUBMIT_SETTLE_MAX_CAP_MS = 6_000;
const DEFAULT_PASTE_SETTLE_STEP_MS = 50;
const DEFAULT_PASTE_SETTLE_MIN_MS = 600;
const DEFAULT_PASTE_SETTLE_MAX_CAP_MS = 3_500;

export function computePasteSettleMaxMs(preparedTextLength: number): number {
  const len = Math.max(0, preparedTextLength);
  return Math.min(
    DEFAULT_PASTE_SETTLE_MAX_CAP_MS,
    Math.max(DEFAULT_PASTE_SETTLE_MIN_MS, 350 + Math.ceil(len * 3)),
  );
}

export function computePostSubmitSettleMaxMs(
  preparedTextLength: number,
  explicitMaxMs?: number,
): number {
  if (explicitMaxMs !== undefined) {
    return Math.max(0, explicitMaxMs);
  }
  return Math.min(
    DEFAULT_POST_SUBMIT_SETTLE_MAX_CAP_MS,
    Math.max(DEFAULT_POST_SUBMIT_SETTLE_MAX_MS, 600 + preparedTextLength * 4),
  );
}
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_UPLOAD_BASENAME = 120;
const MAX_UPLOAD_COLLISION_ATTEMPTS = 100;
const MAX_UPLOAD_HEX_FALLBACK_ATTEMPTS = 16;
export const FRESH_SUBMIT_GRACE_MS = 1_000;
const MAX_SENT_AT_CACHE = 256;
const MAX_RECORD_META_CACHE = 64;
const ALLOWED_IMAGE_MIME_RE = /^image\/(?:png|jpeg|gif|webp)$/;

const MAX_CLEAR_DRAFT_STEPS = 6;
const MAX_HYDRATE_TOOL_LOOKUPS = 6;
const MAX_FAMILY_HYDRATE_RECORDS = 4;
const SCREEN_SNIPPET_LINES = 20;
const ALLOWED_SCREEN_KEYS = new Set<string>(KEYS);

export interface ChatServiceOptions {
  resolveAgent?: (tab: MuxerTab) => { info: AgentInfo | null; agent: Agent | undefined };
  modelPollMs?: number;
  modelPollMax?: number;
  postSubmitSettleStepMs?: number;
  postSubmitSettleMaxMs?: number;
  uploadRootDir?: string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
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
  fileStamp?: FilePrefixStamp | null;
}

export interface PollPaneStateResult {
  chat: ChatResponse;
  recordPath: string | null;
  mark: string | null;
  fileStamp?: FilePrefixStamp | null;
  screen: string;
  agent: Agent | undefined;
  compacts: boolean;
  unchangedTranscript: boolean;
}

interface PendingToolRef {
  id: string;
  name: string;
}

interface CollectedWork {
  tasks?: ChatTask[];
  plan?: ChatPlan;
  goal?: ChatGoal;
  worked?: number;
  worked_whole?: boolean;
  activity?: Work["activity"];
  queue?: string[];
  calls?: string[];
}

interface CachedRecordMeta {
  mark: string | null;
  runs?: ChatRuns;
  hasAssistantText: boolean;
  work: CollectedWork;
  worked_bytes?: number;
  pages?: ChatPage[];
  pendingTools?: PendingToolRef[];
}

interface ScreenMeta {
  queue?: string[];
  queued_count?: number;
  waits?: boolean;
  clears?: boolean;
  now?: boolean;
  asides?: number;
  reply_to?: string;
  scrolled_up?: boolean;
  beside?: boolean;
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

const AGY_TRANSCRIPT_RE = /(?:^|\/)([^/]+)\/\.system_generated\/logs\/transcript_full\.jsonl$/;
const KIMI_TRANSCRIPT_RE = /(?:^|\/)([^/]+)\/agents\/([^/]+)\/wire\.jsonl$/;
const GROK_SESSION_RE = /(?:^|\/)sessions\/([^/]+)\/([^/]+)\/updates\.jsonl$/;
const GROK_FALLBACK_RE = /(?:^|\/)([^/]+)\/updates\.jsonl$/;
const MUSE_SUBAGENT_RE = /(?:^|\/)subagent\/([^/]+)\/session\.jsonl$/;
const MUSE_SESSION_RE = /(?:^|\/)sessions\/([^/]+)\/([^/]+)\/session\.jsonl$/;

export function conversationIdFromPath(recordPath: string): string {
  const norm = recordPath.replaceAll("\\", "/");
  const hashIdx = norm.indexOf("#");
  if (hashIdx !== -1) {
    const slashBeforeHash = norm.lastIndexOf("/", hashIdx);
    return norm.slice(slashBeforeHash + 1);
  }
  const agy = AGY_TRANSCRIPT_RE.exec(norm);
  if (agy) return agy[1]!;
  const kimi = KIMI_TRANSCRIPT_RE.exec(norm);
  if (kimi) return `${kimi[1]!}:${kimi[2]!}`;
  const grok = GROK_SESSION_RE.exec(norm);
  if (grok) return `${grok[1]!}:${grok[2]!}`;
  const grokFallback = GROK_FALLBACK_RE.exec(norm);
  if (grokFallback) return `${grokFallback[1]!}:updates.jsonl`;
  const museSubagent = MUSE_SUBAGENT_RE.exec(norm);
  if (museSubagent) return `subagent:${museSubagent[1]!}`;
  const museSession = MUSE_SESSION_RE.exec(norm);
  if (museSession) return `${museSession[1]!}:${museSession[2]!}`;
  return basename(norm);
}

function resolvedConversation(resolved: ResolvedRecord): string | null {
  if (resolved.kind === "record") return conversationIdFromPath(resolved.path);
  if (resolved.kind === "fresh" && resolved.begun) return conversationIdFromPath(resolved.begun);
  return null;
}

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
  raw: readonly { name: string; about?: string; sign?: string; inside?: true }[],
): SlashCommand[] {
  const result: SlashCommand[] = [];
  const byKey = new Map<string, number>();

  for (const item of raw) {
    const sign: "$" | "@" | undefined =
      item.sign === "@" || item.sign === "$" ? item.sign : undefined;
    if (item.sign !== undefined && sign === undefined) continue;
    let name = item.name.trim();
    if (sign) {
      while (name.startsWith(sign)) name = name.slice(sign.length);
    } else {
      name = name.replace(/^\/+/, "");
    }
    if (!name) continue;
    const about = (item.about ?? "").trim();
    const key = `${sign ?? "/"}\0${name.toLowerCase()}`;
    const existingIdx = byKey.get(key);
    if (existingIdx !== undefined) {
      const existing = result[existingIdx]!;
      const merged: SlashCommand = {
        ...existing,
        ...(!existing.about && about ? { about } : {}),
        ...(item.inside ? { inside: true as const } : {}),
      };
      result[existingIdx] = merged;
      continue;
    }
    byKey.set(key, result.length);
    result.push({
      name,
      about,
      ...(sign ? { sign } : {}),
      ...(item.inside ? { inside: true as const } : {}),
    });
  }

  return result;
}

export interface ChatServiceErrorDetails {
  code?: RefusalCode;
  draft?: string;
  noEnter?: boolean;
}

export class ChatServiceError extends Error {
  readonly status: number;
  readonly code?: RefusalCode;
  readonly draft?: string;
  readonly noEnter?: boolean;

  constructor(status: number, message: string, details?: ChatServiceErrorDetails) {
    super(message);
    this.name = "ChatServiceError";
    this.status = status;
    if (details?.code !== undefined) this.code = details.code;
    if (details?.draft !== undefined) this.draft = details.draft;
    if (details?.noEnter !== undefined) this.noEnter = details.noEnter;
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
  recordInTurn?: boolean | null;
  hasCompletedAssistantEntry?: boolean;
  sentAt?: number;
  nowMs?: number;
}

const AGY_ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const AGY_DIALOG_HINT_LINE_RE = /^ *(?:↑\/↓ navigate|enter submit(?: all)?)(?: ·|$)/i;
const AGY_DIALOG_HINT_CANONICAL: readonly string[] = [
  "↑/↓ Navigate",
  "← Back",
  "→ Next",
  "space Toggle",
  "enter Select",
  "enter Submit All",
  "enter Submit",
  "enter Write-in",
  "enter Confirm",
  "esc Skip",
  "esc Back",
  "tab Amend",
  "tab Complete",
  "ctrl+r Review",
];

function normalizeAgyDialogHintLine(rawLine: string): string {
  const stripped = Bun.stripANSI(rawLine);
  const trimmedEnd = stripped.replace(/\r$/, "").trimEnd();
  if (!AGY_DIALOG_HINT_LINE_RE.test(trimmedEnd)) {
    return rawLine;
  }

  let plain = "";
  const rawIndices: number[] = [];
  AGY_ANSI_ESCAPE_RE.lastIndex = 0;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = AGY_ANSI_ESCAPE_RE.exec(rawLine)) !== null) {
    for (let i = cursor; i < match.index; i++) {
      plain += rawLine[i];
      rawIndices.push(i);
    }
    cursor = match.index + match[0].length;
  }
  for (let i = cursor; i < rawLine.length; i++) {
    plain += rawLine[i];
    rawIndices.push(i);
  }

  const content = plain.replace(/\r$/, "").trimEnd();
  const leadMatch = /^ */.exec(content);
  const startOffset = leadMatch ? leadMatch[0].length : 0;
  const bodyEnd = content.endsWith(" ·") ? content.length - 2 : content.length;

  const rawChars = rawLine.split("");
  let changed = false;
  let pos = startOffset;

  while (pos < bodyEnd) {
    const sepIdx = content.indexOf(" · ", pos);
    const segEnd = sepIdx >= 0 && sepIdx < bodyEnd ? sepIdx : bodyEnd;
    const isLast = segEnd === bodyEnd;
    const seg = content.slice(pos, segEnd);
    const segLower = seg.toLowerCase();

    let replacement: string | null = null;
    for (const canonical of AGY_DIALOG_HINT_CANONICAL) {
      if (canonical.toLowerCase() === segLower) {
        replacement = canonical;
        break;
      }
    }
    if (!replacement && isLast && seg.length > 0) {
      for (const canonical of AGY_DIALOG_HINT_CANONICAL) {
        if (canonical.toLowerCase().startsWith(segLower)) {
          replacement = canonical.slice(0, seg.length);
          break;
        }
      }
    }

    if (replacement && replacement !== seg) {
      for (let k = 0; k < replacement.length; k++) {
        if (seg[k] !== replacement[k]) {
          const rawIdx = rawIndices[pos + k];
          if (rawIdx !== undefined) {
            rawChars[rawIdx] = replacement[k]!;
            changed = true;
          }
        }
      }
    }

    pos = segEnd + 3;
  }

  return changed ? rawChars.join("") : rawLine;
}

/**
 * Normalize lowercase `agy 1.6.7` dialog key-hint lines to Title-Case tokens,
 * preserving inline ANSI SGR escapes so `isBold` / `isOwn` checks remain intact.
 * Upstream `vendor/ovis/packages/agents/agy/screen.ts` now parses lowercase
 * 1.6.7 hints natively; kept exported for backwards compatibility.
 */
export function normalizeAgyDialogHints(screen: string): string {
  if (!screen) return screen;
  const lines = screen.split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const next = normalizeAgyDialogHintLine(line);
    if (next !== line) {
      lines[i] = next;
      changed = true;
    }
  }
  return changed ? lines.join("\n") : screen;
}

const AGY_RULE_RE = /^─{8,}$/;
const AGY_PROMPT_SIGN_RE = /^[>!](?: |$)/;
const AGY_COMMAND_TAKES_RE = /^ *↑\/↓ navigate · enter select · tab c/i;
const AGY_DIALOG_KEYS_BEGIN_RE = /^ *(?:↑\/↓ navigate|enter submit)\b/i;
const AGY_DIALOG_KEYS_HINTS: readonly string[] = [
  "← back",
  "→ next",
  "space toggle",
  "enter select",
  "enter submit",
  "enter submit all",
  "enter write-in",
  "enter confirm",
  "esc skip",
  "esc back",
  "tab amend",
  "ctrl+g edit/expand",
  "ctrl+g edit/expand command",
  "f full diff",
  "ctrl+r review",
];
const AGY_MODE_PREFIX_RE = /^(?:Auto|Accept-edits|Plan|Best-of-N) mode: /;
const AGY_MODE_FULL_RE = /^(?:Auto|Accept-edits|Plan|Best-of-N) mode: .+ \(shift\+tab to cycle\)$/;
const AGY_MODE_PLACEHOLDERS: readonly string[] = [
  "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
  "Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
  "Plan mode: research & plan only (shift+tab to cycle)",
  "Best-of-N mode: parallel arms, /model to pick models (shift+tab to cycle)",
];

function matchAgyDialogKeys(
  lines: readonly string[],
  at: number,
  paneWidth: number,
): { keys: string; rows: number } | null {
  if (!AGY_DIALOG_KEYS_BEGIN_RE.test(lines[at] ?? "")) return null;
  const partsOf = (line: string): string[] =>
    line.trim().replace(/ ·$/, "").toLowerCase().split(" · ");
  const areKnown = (hints: readonly string[], line: string): boolean =>
    hints.every((hint, i) =>
      AGY_DIALOG_KEYS_HINTS.some(
        (known) =>
          known === hint ||
          (i === hints.length - 1 &&
            Bun.stringWidth(line) >= paneWidth - 2 &&
            known.startsWith(hint)),
      ),
    );
  const [first, ...hints] = partsOf(lines[at]!);
  if (
    (first !== "↑/↓ navigate" && !/^enter submit(?: all)?$/.test(first ?? "")) ||
    !areKnown(hints, lines[at]!)
  ) {
    return null;
  }
  let rows = 1;
  for (
    let line = lines[at + rows];
    line !== undefined && /^ {2}\S/.test(line) && areKnown(partsOf(line), line);
    line = lines[at + ++rows]
  ) {
    hints.push(...partsOf(line));
  }
  return hints.length > 0 ? { keys: [first, ...hints].join(" · "), rows } : null;
}

function findAgyPromptBox(lines: readonly string[]): {
  from: number;
  end: number;
  ruleWidth: number;
  away: boolean;
  lists: boolean;
} | null {
  const last = lines.findLastIndex((line) => AGY_RULE_RE.test(line));
  if (last < 0) return null;
  const below = lines.slice(last + 1).filter(Boolean);
  const takes = below.findIndex((line) => AGY_COMMAND_TAKES_RE.test(line));
  const lists = takes >= 0;
  const under = below.slice(takes + 1);
  const ruleWidth = Bun.stringWidth(lines[last]!);
  if (under.length === 0 || under.length > 3 || matchAgyDialogKeys(under, 0, ruleWidth)) {
    return null;
  }
  const rules = lines.flatMap((line, at) => (line === lines[last] ? [at] : []));
  const parts = rules.slice(1).map((end, at) => lines.slice(rules[at]! + 1, end));
  const isMore = (rows: readonly string[]): boolean =>
    rows.every((line) => /^(?: +|> )\S/.test(line));
  let away = false;
  for (let at = parts.length - 1; at >= 0; at--) {
    const rows = parts[at]!;
    const over = parts
      .slice(0, at)
      .findLast((r) => !isMore(r) || AGY_PROMPT_SIGN_RE.test(r[0] ?? ""));
    if (
      AGY_PROMPT_SIGN_RE.test(rows[0] ?? "") &&
      (rows[0]!.length === 1 || lists || !AGY_PROMPT_SIGN_RE.test(over?.[0] ?? ""))
    ) {
      return { from: rules[at]! + 1, end: rules[at + 1]!, ruleWidth, away, lists };
    }
    if (!isMore(rows)) return null;
    away ||= rows.some((line) => line.startsWith(">"));
  }
  return null;
}

const AGY_MODE_TRUNCATED_PREFIX_RE = /^(?:Auto|Accept-edits|Plan|Best-of-N) mode:(?: |$)/;

function isAgyModePlaceholderText(
  text: string,
  opts: { lastLineWidth: number; ruleWidth: number },
): boolean {
  const trimmed = text.trim();
  if (AGY_MODE_PLACEHOLDERS.includes(trimmed)) return true;
  if (AGY_MODE_FULL_RE.test(trimmed)) return true;

  const ellipsisMatch = /^(.*?)(?:…|\.{3})$/.exec(trimmed);
  const candidate = ellipsisMatch ? ellipsisMatch[1]!.trimEnd() : trimmed;
  const prefixRe = ellipsisMatch ? AGY_MODE_TRUNCATED_PREFIX_RE : AGY_MODE_PREFIX_RE;
  if (!prefixRe.test(candidate)) return false;
  const matched = AGY_MODE_PLACEHOLDERS.find((placeholder) =>
    placeholder.startsWith(candidate),
  );
  if (!matched) return false;
  if (ellipsisMatch) {
    // Only treat ellipsis truncation as a mode placeholder when the pane is actually
    // too narrow to display the full placeholder (plus the leading `> `).
    return opts.ruleWidth < matched.length + 2;
  }
  return opts.lastLineWidth >= opts.ruleWidth - 2;
}

function joinAgyPromptLines(
  trimmedParts: readonly string[],
  rawPromptLines: readonly string[],
  ruleWidth: number,
): string[] {
  const spaceJoined = trimmedParts.join(" ");
  let hyphenJoined = trimmedParts[0] ?? "";
  let hardWrapJoined = trimmedParts[0] ?? "";
  for (let i = 1; i < trimmedParts.length; i++) {
    const next = trimmedParts[i]!;
    if (/\w-$/.test(hyphenJoined) && /^\w/.test(next)) {
      hyphenJoined += next;
    } else {
      hyphenJoined += ` ${next}`;
    }
    const prevRawWidth = Bun.stringWidth(rawPromptLines[i - 1] ?? "");
    if (prevRawWidth >= ruleWidth - 1 && /[^\s]$/.test(hardWrapJoined) && /^[^\s]/.test(next)) {
      hardWrapJoined += next;
    } else {
      hardWrapJoined += ` ${next}`;
    }
  }
  const wrappedJoined = joined(trimmedParts, Math.max(1, ruleWidth - 2));
  return Array.from(new Set([spaceJoined, hyphenJoined, hardWrapJoined, wrappedJoined]));
}

/**
 * Normalize empty `agy` prompts showing a built-in mode placeholder (e.g.
 * `> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)`)
 * into a bare `>` line when the muxer screen has no ANSI colors under the
 * status rule (such as `hc` / `herdr` / `tuios` / `zellij` or `plainScreen`)
 * or when the placeholder is styled (`dim` / foreground color) differently
 * from `colorsUnder(screen)`.
 *
 * Without ANSI colors, `vendor/ovis/packages/agents/agy/screen.ts`'s
 * `colorsUnder(screen)` returns an empty set, causing `agy.typed()` /
 * `agy.input()` to misclassify the empty-prompt mode placeholder as unsent
 * user draft text and fail `Replace & send` because `Ctrl-U`/`Ctrl-K` cannot
 * clear a placeholder.
 */
export function normalizeAgyEmptyModePrompt(screen: string): string {
  if (!screen || !screen.includes("─")) return screen;
  const plainLines = linesOf(screen);
  const prompt = findAgyPromptBox(plainLines);
  if (!prompt || prompt.away || prompt.lists || prompt.end <= prompt.from) {
    return screen;
  }

  const promptPlainLines = plainLines.slice(prompt.from, prompt.end);
  const firstLine = promptPlainLines[0];
  if (!firstLine || !firstLine.startsWith("> ")) {
    return screen;
  }

  let nonEmptyEnd = promptPlainLines.length;
  while (nonEmptyEnd > 0 && !promptPlainLines[nonEmptyEnd - 1]!.trim()) {
    nonEmptyEnd -= 1;
  }
  if (nonEmptyEnd === 0) return screen;

  const trimmedParts: string[] = [];
  for (let i = 0; i < nonEmptyEnd; i++) {
    const part = i === 0 ? promptPlainLines[i]!.slice(1).trim() : promptPlainLines[i]!.trim();
    if (!part) return screen;
    trimmedParts.push(part);
  }

  const lastLineWidth = Bun.stringWidth(promptPlainLines[nonEmptyEnd - 1]!);
  const candidates = joinAgyPromptLines(trimmedParts, promptPlainLines.slice(0, nonEmptyEnd), prompt.ruleWidth);
  if (
    !candidates.some((candidate) =>
      isAgyModePlaceholderText(candidate, { lastLineWidth, ruleWidth: prompt.ruleWidth }),
    )
  ) {
    return screen;
  }

  const eol = screen.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = screen.split(/\r?\n/);
  const under = colorsUnder(screen);
  if (under.size > 0) {
    const promptCells = rawLines
      .slice(prompt.from, prompt.end)
      .flatMap(cells)
      .filter(({ char }) => char.trim())
      .slice(1);
    if (promptCells.length === 0) return screen;
    const allStyledAsPlaceholder = promptCells.every(
      ({ dim, color, inverse, back }, index) =>
        dim || color !== "" || (index === 0 && (inverse || back !== "")),
    );
    if (!allStyledAsPlaceholder) return screen;
  }

  rawLines.splice(prompt.from, prompt.end - prompt.from, ">");
  return rawLines.join(eol);
}

const AGY_QUEUED_LAST_RE = /^▸ .*\(alt\+m to send immediately\)$/;
const AGY_QUEUED_SUFFIX_RE = /\s*\(alt\+m to send immediately\)$/;

/**
 * Extract queued follow-up messages rendered right above `agy`'s composer rule:
 *   ▸ first queued message
 *   ▸ second queued message (alt+m to send immediately)
 * Matches `vendor/ovis/packages/agents/agy/screen.ts`'s `queued()` layout
 * without modifying vendored files.
 */
export function readAgyQueuedMessages(screen: string): string[] {
  if (!screen) return [];
  const lines = linesOf(screen);
  const at = findAgyPromptBox(lines);
  if (!at) return [];
  const over = lines.slice(0, at.from - 1);
  const lastRow = over.at(-1) ?? "";
  if (!AGY_QUEUED_LAST_RE.test(lastRow)) return [];

  const start = over.findLastIndex((line) => !line.startsWith("▸ ")) + 1;
  const rows = over.slice(start);
  const result: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    let text = rows[i]!.slice(2);
    if (i === rows.length - 1) {
      text = text.replace(AGY_QUEUED_SUFFIX_RE, "");
    }
    text = text.trim();
    if (text.length > 0) {
      result.push(text);
    }
  }
  return result;
}

function normalizeScreenForAgent(agent: Agent | undefined, screen: string): string {
  if (!screen || agent?.id !== "agy") return screen;
  return normalizeAgyEmptyModePrompt(screen);
}

function readScreenActivity(
  agent: Agent | undefined,
  screen: string | undefined,
): { working: boolean; count?: number } | null {
  if (!screen || !agent?.activity) return null;
  try {
    return agent.activity(normalizeScreenForAgent(agent, screen));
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
    return agent.turn(normalizeScreenForAgent(agent, screen)).seconds;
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

function readScreenFails(
  agent: Agent | undefined,
  screen: string | undefined,
): boolean {
  if (!screen || !agent?.fails) return false;
  try {
    return agent.fails(Bun.stripANSI(screen)) === true;
  } catch {
    return false;
  }
}

function readScreenLeaves(
  agent: Agent | undefined,
  screen: string | undefined,
): boolean {
  if (!screen || !agent?.leaves) return false;
  try {
    return agent.leaves(Bun.stripANSI(screen)) === true;
  } catch {
    return false;
  }
}

function isRemoteTab(agent: Agent | undefined, tab: MuxerTab): boolean {
  if (!agent?.isRemote) return false;
  const argv = runningOf(tab).processes[0]?.argv;
  if (!argv || argv.length === 0) return false;
  try {
    return agent.isRemote(argv) === true;
  } catch {
    return false;
  }
}

export function extractPaneTitleAndTopic(
  tab: Pick<MuxerTab, "id" | "title" | "app" | "cwd" | "cwd_label">,
  agent: Agent | undefined,
): { title: string; topic?: string } {
  const cwdLabel = tab.cwd_label || (tab.cwd ? basename(tab.cwd) : "");
  if (agent?.topic && tab.title) {
    try {
      const extracted = agent.topic(tab.title);
      if (typeof extracted === "string" && extracted.trim().length > 0) {
        const topic = extracted.trim();
        return { title: topic, topic };
      }
      // null (unnamed) or undefined (status-only title): avoid noisy banner titles
      return { title: cwdLabel || tab.app || tab.id };
    } catch {
      // fall back to raw title
    }
  }
  return { title: tab.title || tab.app || tab.id };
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
    recordInTurn,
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
    if (screenActivity.working) return "working";
    if (readScreenFails(agent, screen)) return "error";
    return restStatus();
  }

  if (fromTab !== "working" && turnSeconds === null && readScreenFails(agent, screen)) {
    return "error";
  }

  if (
    fromTab === "working" &&
    readBackgroundShown(agent, screen) === true &&
    turnSeconds === null
  ) {
    return restStatus();
  }

  const inSubmitGrace =
    fromTab === "working" &&
    sentAt !== undefined &&
    nowMs - sentAt >= 0 &&
    nowMs - sentAt < FRESH_SUBMIT_GRACE_MS;

  if (fromTab === "working" && turnSeconds === null && !inSubmitGrace) {
    if (recordInTurn === false) {
      return restStatus();
    }
    if (readScreenLeaves(agent, screen) && recordInTurn !== true) {
      return restStatus();
    }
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

  const normPlainScreen = normalizeScreenForAgent(agent, plainScreen);
  let draft: string | null | undefined = null;
  if (agent.written) {
    try {
      draft = agent.written(normPlainScreen);
    } catch {
      draft = null;
    }
  }
  if ((draft === null || draft === undefined) && agent.typed) {
    try {
      draft = agent.typed(normPlainScreen);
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

const EDIT_PAIR_KEYS: readonly (readonly [string, string])[] = [
  ["old_string", "new_string"],
  ["old_str", "new_str"],
  ["Target", "Replacement"],
  ["oldText", "newText"],
];

function firstNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

function extractEditPair(obj: Record<string, unknown>): [string, string] | null {
  for (const [oldKey, newKey] of EDIT_PAIR_KEYS) {
    const oldVal = obj[oldKey];
    const newVal = obj[newKey];
    if (typeof oldVal === "string" && typeof newVal === "string") {
      return [oldVal, newVal];
    }
  }
  return null;
}

function extractMultiEditDiff(given: Record<string, unknown>): string | undefined {
  for (const rawEdits of [given["Edits"], given["edits"]]) {
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) continue;
    const hunks: string[] = [];
    for (const item of rawEdits) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const pair = extractEditPair(item as Record<string, unknown>);
      if (!pair) continue;
      hunks.push(buildUnifiedDiff(pair[0], pair[1]));
    }
    if (hunks.length === 1) return hunks[0];
    if (hunks.length > 1) {
      return hunks.map((hunk, i) => `@@ edit ${i + 1} @@\n${hunk}`).join("\n");
    }
  }
  return undefined;
}

export function formatToolDetail(detail: Detail | null, cwd = ""): ToolDetail | undefined {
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

  const path = firstNonEmptyString(given, ["file_path", "path", "filename", "filePath", "Path"]);
  if (path) result.path = path;

  let diffText: string | undefined;
  const singlePair = extractEditPair(given);
  if (singlePair) {
    diffText = buildUnifiedDiff(singlePair[0], singlePair[1]);
  } else {
    const multiDiff = extractMultiEditDiff(given);
    if (multiDiff) {
      diffText = multiDiff;
    } else if (typeof given["patch"] === "string" && given["patch"].length > 0) {
      diffText = given["patch"];
    } else if (typeof given["diff"] === "string" && given["diff"].length > 0) {
      diffText = given["diff"];
    } else {
      const writeContent =
        typeof given["content"] === "string"
          ? given["content"]
          : typeof given["Content"] === "string"
            ? given["Content"]
            : undefined;
      if (writeContent !== undefined && path) {
        diffText = writeContent
          .split(/\r?\n/)
          .map((line) => `+ ${line}`)
          .join("\n");
      }
    }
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

function isUnreadableAsked(asked: Asked): boolean {
  return (
    asked === UNREADABLE ||
    (asked.text === "" &&
      asked.about === null &&
      asked.options.length === 0 &&
      !asked.write)
  );
}

export function buildScreenSnippet(screen: string): string {
  const plain = Bun.stripANSI(screen);
  const lines = plain
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  let end = lines.length;
  while (end > 0 && !lines[end - 1]?.trim()) end--;
  if (end === 0) return "";

  let nonEmpty = 0;
  let start = end;
  for (let i = end - 1; i >= 0; i--) {
    start = i;
    if (lines[i]!.trim().length > 0) {
      nonEmpty++;
      if (nonEmpty >= SCREEN_SNIPPET_LINES) break;
    }
  }

  const tail: string[] = [];
  let prevBlank = false;
  for (let i = start; i < end; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      if (tail.length > 0 && !prevBlank) {
        tail.push("");
      }
      prevBlank = true;
    } else {
      tail.push(line);
      prevBlank = false;
    }
  }
  return tail.join("\n");
}

function matchesTruncated(fragment: string | null | undefined, full: string): boolean {
  if (!fragment) return false;
  const trimmed = fragment.trim();
  if (!trimmed || trimmed === "…") return false;
  const clean = trimmed.endsWith("…") ? trimmed.slice(0, -1).trimEnd() : trimmed;
  if (!clean) return false;
  const normFull = normalizeForMatch(full);
  const normFrag = normalizeForMatch(clean);
  if (!normFrag) return false;
  if (normFull.includes(normFrag)) return true;
  if (normFrag.length > 24 && normFull.includes(normFrag.slice(0, 24))) return true;
  return false;
}

function detailTextFromGiven(
  detail: Detail,
  cwd: string,
): { about: string | null; command?: string } {
  const given = detail.given ?? {};
  const cmd =
    typeof given["command"] === "string"
      ? given["command"]
      : typeof given["cmd"] === "string"
        ? given["cmd"]
        : undefined;
  if (cmd && cmd.trim()) {
    return { about: cmd, command: cmd };
  }
  const formatted = formatToolDetail(detail, cwd);
  if (formatted?.diff) {
    const header = formatted.path ? `${formatted.path}\n` : "";
    return { about: `${header}${formatted.diff}` };
  }
  if (formatted?.path) {
    return { about: formatted.path };
  }
  if (formatted?.args_preview) {
    return { about: formatted.args_preview };
  }
  return { about: null };
}

function hydrateAskedFromDetail(
  asked: Asked,
  toolName: string,
  detail: Detail,
  cwd: string,
): Asked | null {
  const given = detail.given ?? {};

  // 1. Structured ask-user-question tools (via vendor/ovis/packages/wire/asks.ts)
  const asks = asksIn(given);
  if (asks.length > 0) {
    const placeIdx = asked.place
      ? Number(/^(\d+)\//.exec(asked.place)?.[1] ?? NaN) - 1
      : -1;
    const matched =
      (asked.topic
        ? asks.find(
            (a) =>
              a.header &&
              normalizeForMatch(a.header) === normalizeForMatch(asked.topic!),
          )
        : undefined) ??
      asks.find((a) => matchesTruncated(asked.text, a.question)) ??
      (placeIdx >= 0 && placeIdx < asks.length ? asks[placeIdx] : undefined) ??
      (asks.length === 1 ? asks[0] : undefined);

    if (matched) {
      const nextText =
        asked.text.endsWith("…") || asked.cut ? matched.question : asked.text;
      const nextOptions = asked.options.map((opt, idx) => {
        const srcOpt =
          matched.options.find((o) => matchesTruncated(opt.label, o.label)) ??
          matched.options[idx];
        if (!srcOpt) return opt;
        const nextLabel =
          opt.label.endsWith("…") || asked.cut ? srcOpt.label : opt.label;
        const baseDetail =
          srcOpt.description && (!opt.detail || opt.detail.endsWith("…") || asked.cut)
            ? srcOpt.description
            : opt.detail;
        const fullDetail =
          srcOpt.preview && (!baseDetail || !baseDetail.includes(srcOpt.preview))
            ? baseDetail
              ? `${baseDetail}\n\n${srcOpt.preview}`
              : srcOpt.preview
            : baseDetail;
        return {
          ...opt,
          label: nextLabel,
          detail: fullDetail ?? null,
        };
      });
      return {
        ...asked,
        text: nextText,
        options: nextOptions,
      };
    }
  }

  // 2. Plan approval prompt: hydrate full Markdown plan from tool call
  if (asked.plan) {
    const planText =
      typeof given["plan"] === "string"
        ? given["plan"]
        : typeof given["content"] === "string"
          ? given["content"]
          : typeof given["markdown"] === "string"
            ? given["markdown"]
            : typeof detail.answer === "string" && detail.answer.trim().length > 0
              ? detail.answer
              : null;
    if (planText && planText.trim().length > 0) {
      return {
        ...asked,
        about: planText,
      };
    }
  }

  // 3. Truncated command / permission prompt hydration (`cut` with `about`/`command`, or `called`)
  if (!asked.called && !asked.about && !asked.command) {
    return null;
  }
  if (asked.called?.tool) {
    const want = normalizeForMatch(asked.called.tool);
    const have = normalizeForMatch(toolName);
    if (want && have && have !== want && !have.includes(want) && !want.includes(have)) {
      return null;
    }
  }

  const extracted = detailTextFromGiven(detail, cwd);
  if (!extracted.about) return null;

  const fragment = asked.called?.part || asked.command || asked.about;
  const fragmentOk =
    !fragment ||
    fragment.trim() === "" ||
    fragment.trim() === "…" ||
    matchesTruncated(fragment, extracted.about);
  if (!fragmentOk && !asked.called?.tool) {
    return null;
  }

  const beside = asked.called?.beside?.trim();
  const fullAbout = beside ? `${extracted.about}\n\n${beside}` : extracted.about;
  return {
    ...asked,
    about: fullAbout,
    ...(extracted.command ? { command: extracted.command } : {}),
  };
}

function toPendingQuestion(
  asked: Asked,
  agent: Agent,
  screen: string,
  nowMs: number,
  fallbackTopic?: string,
): PendingQuestion {
  if (isUnreadableAsked(asked)) {
    return {
      text: "",
      about: null,
      ...(fallbackTopic ? { topic: fallbackTopic } : {}),
      many: false,
      write: false,
      unreadable: true,
      screen_snippet: buildScreenSnippet(screen),
      keys: [...KEYS],
      options: [],
    };
  }

  const rawOptions = answersOf(asked);
  const options: PendingQuestionOption[] = rawOptions.map((opt) => {
    let key: string | undefined;
    let shows: boolean | undefined;
    if (agent.press && !opt.away) {
      try {
        const press = agent.press(normalizeScreenForAgent(agent, screen), { options: [opt.id], text: null });
        if (press && "key" in press) {
          key = press.key;
          if (press.shows) shows = true;
        }
      } catch {
        // ignore
      }
    }
    return {
      id: opt.id,
      label: opt.label,
      detail: opt.detail,
      ...(key ? { key } : {}),
      ...(opt.away ? { away: true } : {}),
      ...(shows ? { shows: true } : {}),
    };
  });

  const ends =
    typeof asked.left === "number" && Number.isFinite(asked.left) && asked.left >= 0
      ? nowMs + Math.round(asked.left * 1000)
      : undefined;

  return {
    text: asked.text,
    about: asked.about,
    ...(asked.command ? { command: asked.command } : {}),
    ...(asked.plan ? { plan: true } : {}),
    ...(asked.prose ? { prose: true } : {}),
    ...(asked.topic ? { topic: asked.topic } : {}),
    ...(asked.place ? { place: asked.place } : {}),
    many: asked.many,
    write: asked.write,
    ...(asked.optional ? { optional: true } : {}),
    ...(asked.sends ? { sends: true } : {}),
    ...(asked.away ? { away: true } : {}),
    ...(asked.back ? { back: asked.back } : {}),
    ...(typeof asked.left === "number" ? { left: asked.left } : {}),
    ...(ends !== undefined ? { ends } : {}),
    ...(asked.given ? { given: { options: [...asked.given.options], text: asked.given.text } } : {}),
    options,
  };
}

function stripZeroWidth(text: string): string {
  return text.replace(/\u200B/g, "");
}

const PASTE_BADGE_INLINE_RE = /\[pasted?(?:\s+text)?\s+#\d+[^\]]*\]/i;
const PASTE_BADGE_LEADING_RE = /^\[(?:paste|pasted|\.{3}truncated)/i;

function softWrapRemainder(shownLines: readonly string[], target: string): string | null {
  let rest = target;
  for (const line of shownLines) {
    if (!rest.startsWith(line)) return null;
    rest = rest.slice(line.length).trimStart();
  }
  return rest;
}

function matchesSoftWrappedSuffix(shownLines: readonly string[], target: string): boolean {
  let rest = target;
  for (let i = shownLines.length - 1; i >= 0; i--) {
    const line = shownLines[i]!;
    if (!rest.endsWith(line)) return false;
    rest = rest.slice(0, rest.length - line.length).trimEnd();
  }
  return true;
}

type PastedMatchKind = "none" | "partial" | "full";

function classifyPastedMatch(shown: string, expected: string): PastedMatchKind {
  const cleanShown = stripZeroWidth(shown);
  const normShown = normalizeForMatch(cleanShown);
  const normExpected = normalizeForMatch(stripZeroWidth(expected));
  if (!normExpected) return "full";
  if (!normShown) return "none";

  if (PASTE_BADGE_INLINE_RE.test(normShown)) {
    return expected.includes("\n") || expected.length >= 40 ? "full" : "none";
  }
  if (PASTE_BADGE_LEADING_RE.test(normShown)) {
    return expected.includes("\n") || expected.length >= 60 ? "full" : "none";
  }

  if (normShown === normExpected) return "full";
  if (normShown.includes(normExpected)) return "full";

  const shownLines = cleanShown
    .split(/\r?\n/)
    .map((line) => normalizeForMatch(line))
    .filter((line) => line.length > 0);
  const shownCharCount = shownLines.reduce((sum, line) => sum + line.length, 0);
  const minPrefix = Math.min(16, normExpected.length);

  if (shownLines.length > 0) {
    const rem = softWrapRemainder(shownLines, normExpected);
    if (rem === "") return "full";
    if (rem !== null && shownCharCount >= minPrefix) return "partial";
  }

  if (
    normShown.length >= minPrefix &&
    (normExpected.startsWith(normShown) || normExpected.endsWith(normShown))
  ) {
    return "partial";
  }

  if (
    shownLines.length > 0 &&
    shownCharCount >= minPrefix &&
    matchesSoftWrappedSuffix(shownLines, normExpected)
  ) {
    return "partial";
  }

  return "none";
}

export function matchesPastedText(shown: string, expected: string): boolean {
  return classifyPastedMatch(shown, expected) !== "none";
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

export function isTaskActive(task: Pick<Task, "state" | "ended"> | Pick<ChatTask, "state" | "ended">): boolean {
  return task.state === "runs" || (task.state === "unknown" && task.ended === null);
}

function sortTasks(tasks: readonly Task[]): Task[] {
  const active: Task[] = [];
  const finished: Task[] = [];
  for (const task of tasks) {
    if (isTaskActive(task)) active.push(task);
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

const AGY_EFFORT_LEVELS = new Set([
  "none",
  "minimal",
  "extra-low",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const AGY_FOOTER_RULE_RE = /^─{8,}$/;
const AGY_FOOTER_KEYS_RE = /^ *(?:Keyboard: |↑\/↓ navigate\b|enter submit\b)/i;
const AGY_FOOTER_HINTS = [
  "? for shortcuts",
  "esc to cancel",
  "press ↑ to edit queued messages",
  "Press up to edit queued messages",
];
const MODELS_WARM_RETRY_MS = 15_000;

function isAgyFooterHint(words = ""): boolean {
  const begins = words.replace(/(?:…|\.{3})$/, "");
  return begins.length > 6 && AGY_FOOTER_HINTS.some((hint) => hint.startsWith(begins));
}

function extractAgyFooterRight(screen: string): string | null {
  if (!screen) return null;
  const lines = Bun.stripANSI(screen)
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  const over = lines.findLastIndex(
    (line) => AGY_FOOTER_RULE_RE.test(line) || AGY_FOOTER_KEYS_RE.test(line),
  );
  if (over < 0) return null;
  const paneWidth = Math.max(0, ...lines.map((line) => Bun.stringWidth(line)));
  const keys = matchAgyDialogKeys(lines, over, paneWidth);
  const below = lines.slice(over + (keys?.rows ?? 1)).filter((line) => line.trim().length > 0);
  if (below.length === 0 || below.length > 3) return null;
  const rows = below.map((line) => line.split(/ {2,}/));
  const matchedRow =
    rows.findLast((parts) => isAgyFooterHint(parts.find(Boolean))) ??
    rows.slice(0, 1).find(([left]) => left === "");
  const right = matchedRow?.at(-1)?.trim() ?? null;
  return right && right.length > 0 ? right : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchAgyOrchestratorSubModel(
  subModel: string,
  orchestratorModels: readonly ModelChoiceItem[],
): { model: { id: string; name: string }; effort: null } | null {
  const trimmedSub = subModel.trim();
  if (!trimmedSub) return null;

  const qualified: Array<{ candidate: ModelChoiceItem; qualifier: string }> = [];
  for (const candidate of orchestratorModels) {
    const qMatch = /^orchestrator\s*\(([^)]+)\)$/i.exec(candidate.name.trim());
    const qualifier = qMatch?.[1]?.trim();
    if (qualifier) {
      qualified.push({ candidate, qualifier });
    }
  }
  qualified.sort((a, b) => b.qualifier.length - a.qualifier.length);

  for (const { candidate, qualifier } of qualified) {
    const wordRe = new RegExp(`(?:^|[^\\w])${escapeRegExp(qualifier)}(?=$|[^\\w])`, "i");
    if (wordRe.test(trimmedSub)) {
      return { model: { id: candidate.id, name: candidate.name }, effort: null };
    }
  }

  for (const candidate of orchestratorModels) {
    if (candidate.name.trim().toLowerCase() === trimmedSub.toLowerCase()) {
      return { model: { id: candidate.id, name: candidate.name }, effort: null };
    }
  }

  const firstToken = trimmedSub.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  if (!AGY_EFFORT_LEVELS.has(firstToken)) {
    const literalOrchestrator = orchestratorModels.find((candidate) =>
      /^orchestrator$/i.test(candidate.name.trim()),
    );
    if (literalOrchestrator) {
      return {
        model: { id: literalOrchestrator.id, name: literalOrchestrator.name },
        effort: null,
      };
    }
  }

  return null;
}

export function readAgyNoEffortFooterModel(
  screen: string,
  models: readonly ModelChoiceItem[],
): { model: { id: string; name: string }; effort: null } | null {
  if (!screen || models.length === 0) return null;
  const right = extractAgyFooterRight(screen);
  if (!right) return null;
  const stripped = right.replace(/^[a-z][a-z-]* · /, "").trim();
  if (!stripped) return null;

  const orchestratorModels = models.filter((candidate) =>
    /^orchestrator(?:\b|\s*\()/i.test(candidate.name.trim()),
  );
  const segments = stripped
    .split(/\s*·\s*/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (segments.length >= 2 && /^orchestrator$/i.test(segments[0]!)) {
    return matchAgyOrchestratorSubModel(segments[1]!, orchestratorModels);
  }

  const sorted = [...models].sort((a, b) => b.name.length - a.name.length);
  for (const candidate of sorted) {
    const name = candidate.name.trim();
    if (!name) continue;
    if (stripped === name) {
      return { model: { id: candidate.id, name: candidate.name }, effort: null };
    }
    if (stripped.startsWith(`${name} · `)) {
      const after = stripped.slice(name.length + 3).trim();
      const nextToken = after.split(/[ ·]/, 1)[0]?.toLowerCase() ?? "";
      if (AGY_EFFORT_LEVELS.has(nextToken)) {
        return null;
      }
      return { model: { id: candidate.id, name: candidate.name }, effort: null };
    }
    if (stripped.startsWith(`${name} `)) {
      return { model: { id: candidate.id, name: candidate.name }, effort: null };
    }
  }

  if (
    segments.length === 1 &&
    /^orchestrator(?:\s|$)/i.test(stripped) &&
    orchestratorModels.length === 1
  ) {
    const onlyOrchestrator = orchestratorModels[0]!;
    return {
      model: { id: onlyOrchestrator.id, name: onlyOrchestrator.name },
      effort: null,
    };
  }
  return null;
}

function readLiveScreenRunsOnly(agent: Agent | undefined, normScreen: string): Runs | undefined {
  if (!agent?.runs || !normScreen) return undefined;
  try {
    return agent.runs(normScreen, {} as Runs);
  } catch {
    return undefined;
  }
}

function modelRunsKey(runs?: ChatRuns): string | null {
  if (!runs?.model) return null;
  return `${runs.model.id.toLowerCase()}|${runs.model.name.toLowerCase()}|${(runs.effort ?? "").toLowerCase()}`;
}

function sameModelChoice(
  a: ChatRuns | undefined,
  b: { model: { id: string; name: string }; effort: string | null },
  models?: readonly ModelChoiceItem[],
): boolean {
  if (!a?.model) return false;
  const aListed = models && models.length > 0 ? listedAs(models, a as Runs) : undefined;
  const bListed =
    models && models.length > 0
      ? listedAs(models, { model: b.model, effort: b.effort } as Runs)
      : undefined;
  const sameModel =
    aListed && bListed
      ? aListed.id === bListed.id
      : a.model.id.toLowerCase() === b.model.id.toLowerCase() ||
        a.model.name.toLowerCase() === b.model.name.toLowerCase();
  const sameEffort = (a.effort ?? null) === (b.effort ?? null);
  return sameModel && sameEffort;
}

export function mergeLiveRuns(
  agent: Agent | undefined,
  screen: string,
  recorded?: ChatRuns,
  models?: readonly ModelChoiceItem[],
): ChatRuns | undefined {
  if (!agent?.runs || !screen) {
    return extractRuns(recorded);
  }
  const normScreen = normalizeScreenForAgent(agent, screen);
  let live: Runs | undefined;
  if (agent.id === "agy") {
    const screenOnly = readLiveScreenRunsOnly(agent, normScreen);
    if (screenOnly?.model) {
      live = screenOnly;
    } else {
      const noEffort =
        models && models.length > 0
          ? readAgyNoEffortFooterModel(normScreen, models)
          : null;
      if (noEffort) {
        live = {
          ...(screenOnly ?? {}),
          model: noEffort.model,
          effort: null,
        };
      } else {
        try {
          live = agent.runs(normScreen, (recorded ?? {}) as Runs);
        } catch {
          return extractRuns(recorded);
        }
      }
    }
  } else {
    try {
      live = agent.runs(normScreen, (recorded ?? {}) as Runs);
    } catch {
      return extractRuns(recorded);
    }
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
  readonly #postSubmitSettleStepMs: number;
  readonly #postSubmitSettleMaxMs: number | undefined;
  readonly #uploadRootDir: string;
  readonly #now: () => Date;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #cache = new Map<string, CachedTranscript>();
  readonly #helperMeta = new Map<string, CachedHelperMeta>();
  readonly #commandsCache = new Map<string, CachedCommands>();
  readonly #sentAtByTab = new Map<string, number>();
  readonly #lastInterruptAtByTab = new Map<string, number>();
  readonly #recordMeta = new Map<string, CachedRecordMeta>();
  readonly #tabInputLocks = new Map<string, Promise<unknown>>();
  readonly #modelsCache = new Map<string, ModelChoiceItem[]>();
  readonly #modelsWarmInFlight = new Map<string, Promise<ModelChoiceItem[] | null>>();
  readonly #modelsWarmFailedAt = new Map<string, number>();
  #nodeStatusCache: { at: number; node: string | undefined } | null = null;
  #tabManagementUnsupported = false;
  readonly #confirmedModelByTab = new Map<
    string,
    {
      conversation: string | null;
      model: { id: string; name: string };
      effort: string | null;
      baselineRecordedKey: string | null;
    }
  >();

  constructor(muxer: MuxerClientLike, options: ChatServiceOptions = {}) {
    this.#muxer = muxer;
    this.#resolveAgent = options.resolveAgent ?? identifyAgent;
    this.#modelPollMs = options.modelPollMs ?? DEFAULT_MODEL_POLL_MS;
    this.#modelPollMax = options.modelPollMax ?? DEFAULT_MODEL_POLL_MAX;
    this.#postSubmitSettleStepMs =
      options.postSubmitSettleStepMs ?? DEFAULT_POST_SUBMIT_SETTLE_STEP_MS;
    this.#postSubmitSettleMaxMs = options.postSubmitSettleMaxMs;
    this.#uploadRootDir = resolveUploadRootDir(options.uploadRootDir);
    this.#now = options.now ?? (() => new Date());
    this.#sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
  }

  get uploadRootDir(): string {
    return this.#uploadRootDir;
  }

  get sockPath(): string {
    return this.#muxer.sockPath;
  }

  async #resolveNodeName(): Promise<string | undefined> {
    if (typeof this.#muxer.getNodeStatus !== "function") {
      return undefined;
    }
    const nowMs = this.#now().getTime();
    if (this.#nodeStatusCache !== null) {
      const ttl =
        this.#nodeStatusCache.node !== undefined
          ? NODE_STATUS_CACHE_TTL_MS
          : NODE_STATUS_MISS_TTL_MS;
      if (nowMs - this.#nodeStatusCache.at < ttl) {
        return this.#nodeStatusCache.node;
      }
    }
    try {
      const status = await this.#muxer.getNodeStatus();
      const node = status?.node?.trim() || undefined;
      this.#nodeStatusCache = { at: nowMs, node };
      return node;
    } catch {
      this.#nodeStatusCache = { at: nowMs, node: undefined };
      return undefined;
    }
  }

  async health(): Promise<HealthResponse> {
    const nodePromise = this.#resolveNodeName();
    try {
      const [res, node] = await Promise.all([this.#muxer.listTabs(), nodePromise]);
      return {
        ok: true,
        service: CHAT_SERVICE_NAME,
        pid: process.pid,
        sock_connected: true,
        muxer: res.muxer,
        ...(node ? { node } : {}),
        sock_path: this.#muxer.sockPath,
      };
    } catch (error) {
      await nodePromise.catch(() => undefined);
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
    const nodePromise = this.#resolveNodeName();
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      this.#tabManagementUnsupported = false;
      await nodePromise.catch(() => undefined);
      return {
        sock_connected: false,
        muxer: "",
        panes: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }

    this.#pruneCache(tabsRes.tabs);
    const nowMs = this.#now().getTime();
    const [panes, node] = await Promise.all([
      Promise.all(
        tabsRes.tabs.map(async (tab): Promise<PaneSummary> => {
          const { info, agent } = this.#resolveAgent(tab);
          const hasTranscript = await this.#hasAnyTranscript(tab, agent);
          const workActivity = await this.#cachedWorkActivity(tab, agent);
          const recordInTurn = await this.#cachedRecordInTurn(tab, agent, workActivity);
          const status = deriveStatus(tab, agent, {
            workActivity,
            recordInTurn,
            sentAt: this.#sentAtByTab.get(tab.id),
            nowMs,
          });
          return this.#buildPaneSummary(tab, info, agent, hasTranscript, status);
        }),
      ),
      nodePromise,
    ]);

    const hasTabMetadata =
      typeof tabsRes.home === "string" || Array.isArray(tabsRes.harnesses);
    const canManageTabs =
      Boolean(tabsRes.muxer.trim()) &&
      hasTabMetadata &&
      !this.#tabManagementUnsupported;

    return {
      sock_connected: true,
      muxer: tabsRes.muxer,
      ...(node ? { node } : {}),
      ...(typeof tabsRes.home === "string" ? { home: tabsRes.home } : {}),
      ...(Array.isArray(tabsRes.harnesses) ? { harnesses: tabsRes.harnesses } : {}),
      can_manage_tabs: canManageTabs,
      panes,
    };
  }

  async createPane(req: CreatePaneRequest = {}): Promise<CreatePaneResponse> {
    if (!req || typeof req !== "object" || Array.isArray(req)) {
      throw new ChatServiceError(400, "JSON body must be an object");
    }
    const raw = req as Record<string, unknown>;
    for (const field of ["cwd", "workspace", "harness", "prompt"] as const) {
      if (raw[field] !== undefined && typeof raw[field] !== "string") {
        throw new ChatServiceError(400, `Field \`${field}\` must be a string`);
      }
    }

    const cwd = typeof raw["cwd"] === "string" ? raw["cwd"].trim() : "";
    const workspace = typeof raw["workspace"] === "string" ? raw["workspace"].trim() : "";
    const harness = typeof raw["harness"] === "string" ? raw["harness"].trim() : "";
    const prompt = typeof raw["prompt"] === "string" ? raw["prompt"].trim() : "";

    if (prompt.length > 0 && harness.length === 0) {
      throw new ChatServiceError(400, "Initial prompt requires selecting an agent harness");
    }

    if (typeof this.#muxer.createTab !== "function") {
      this.#tabManagementUnsupported = true;
      throw new ChatServiceError(501, "Tab creation is not supported by this daemon");
    }

    const payload: MuxerCreateTabRequest = {
      ...(cwd ? { cwd } : {}),
      ...(workspace ? { workspace } : {}),
      ...(harness ? { harness } : {}),
      ...(prompt ? { prompt } : {}),
    };

    let created;
    try {
      created = await this.#muxer.createTab(payload);
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "not_implemented") {
        this.#tabManagementUnsupported = true;
      }
      throw this.#mapMuxerError(error);
    }

    const id = created.id ?? "";
    if (id) {
      try {
        const listed = await this.listPanes();
        const pane = listed.panes.find((p) => p.id === id);
        if (pane) {
          return { id, pane };
        }
      } catch {
        // Return the created id even if immediate refresh does not yet include it
      }
    }
    return { id };
  }

  async closePane(tabId: string): Promise<ClosePaneResponse> {
    if (!tabId || !tabId.trim()) {
      throw new ChatServiceError(400, "Tab id cannot be empty");
    }
    if (typeof this.#muxer.closeTab !== "function") {
      this.#tabManagementUnsupported = true;
      throw new ChatServiceError(501, "Tab closing is not supported by this daemon");
    }

    return this.#withTabInputLock(tabId, async () => {
      let closed;
      try {
        closed = await this.#muxer.closeTab!(tabId);
      } catch (error) {
        if (error instanceof MuxerClientError && error.kind === "not_implemented") {
          this.#tabManagementUnsupported = true;
        }
        throw this.#mapMuxerError(error);
      }
      if (!closed.ok) {
        throw new ChatServiceError(502, `Failed to close tab ${tabId}`);
      }
      this.#clearTabCaches(tabId);
      return {
        ok: true,
        fallback_id: closed.fallback_id ?? "",
      };
    });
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
    const sentAt = this.#sentAtByTab.get(tab.id);
    const nowMs = this.#now().getTime();
    const basePane = (hasTranscript: boolean, status: PaneStatus): PaneSummary =>
      this.#buildPaneSummary(tab, info, agent, hasTranscript, status);

    if (!info) {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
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

    if (isRemoteTab(agent, tab)) {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
      const screenMeta = this.#extractScreenMeta(agent, screen, {});
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = await this.#resolveRuns(tab.id, null, agent, screen, undefined);
      return {
        pane: basePane(false, status),
        from: "none",
        reason: "cloud",
        conversation: null,
        fresh: true,
        before: null,
        after: null,
        entries: [],
        ...(liveRuns ? { runs: liveRuns } : {}),
        ...screenMeta,
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      };
    }

    if (!agent?.records) {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
      const screenMeta = this.#extractScreenMeta(agent, screen, {});
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = await this.#resolveRuns(tab.id, null, agent, screen, undefined);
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
        ...screenMeta,
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      };
    }

    const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
    if (resolved.kind === "fresh") {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
      const screenMeta = this.#extractScreenMeta(agent, screen, {});
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const freshConv = resolvedConversation(resolved);
      const liveRuns = await this.#resolveRuns(tab.id, freshConv, agent, screen, undefined);
      return {
        pane: basePane(false, status),
        from: "record",
        conversation: freshConv,
        fresh: true,
        before: null,
        after: null,
        entries: [],
        ...(liveRuns ? { runs: liveRuns } : {}),
        ...screenMeta,
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      };
    }

    if (resolved.kind === "none") {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
      const screenMeta = this.#extractScreenMeta(agent, screen, {});
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = await this.#resolveRuns(tab.id, null, agent, screen, undefined);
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
        ...screenMeta,
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      };
    }

    const recordPath = resolved.path;
    const conversation = conversationIdFromPath(recordPath);
    const sameRequestedConv = !requestedConv || requestedConv === conversation;
    let wantDelta = Boolean(afterCursor && sameRequestedConv);
    if (wantDelta && agent.id === "agy") {
      const afterByte = parseByteOffsetCursor(afterCursor);
      if (afterByte !== null) {
        const folded = await foldAgyTranscriptOffsets(recordPath);
        if (folded?.hadNonMonotonicAfter(afterByte)) {
          wantDelta = false;
        }
      }
    }

    const [mark, initialParsed, workData, pages, workedBytes] = await Promise.all([
      agent.records.mark(recordPath).catch(() => null),
      wantDelta
        ? this.#readTranscript(agent.records, recordPath, tab.cwd, { after: afterCursor }, agent.id)
        : this.#readTranscript(agent.records, recordPath, tab.cwd, undefined, agent.id),
      this.#collectWork(agent.records, recordPath, tab.cwd),
      this.#collectPages(agent.records, recordPath),
      this.#readRecordSize(agent.records, recordPath),
    ]);

    let fresh = !wantDelta;
    let parsed = initialParsed;
    if (wantDelta && !parsed) {
      // Rewind or cursor past EOF: fall back to a full fresh page
      parsed = await this.#readTranscript(agent.records, recordPath, tab.cwd, undefined, agent.id);
      fresh = true;
    }

    if (!parsed) {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
      const screenMeta = this.#extractScreenMeta(agent, screen, workData);
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        workActivity: workData.activity,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = await this.#resolveRuns(tab.id, null, agent, screen, undefined);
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
        ...screenMeta,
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
    const pendingTools = this.#updatePendingTools(prevMeta?.pendingTools, parsed.entries, fresh);

    this.#setRecordMeta(recordPath, {
      mark,
      ...(recordedRuns ? { runs: recordedRuns } : {}),
      hasAssistantText: hasCompletedAssistantEntry,
      work: workData,
      ...(workedBytes !== undefined ? { worked_bytes: workedBytes } : {}),
      ...(pages ? { pages } : {}),
      ...(pendingTools.length > 0 ? { pendingTools } : {}),
    });

    const [question, recordInTurn] = await Promise.all([
      this.#readAndHydrateQuestion(
        tab,
        agent,
        screen,
        recordPath,
        tab.cwd,
        pendingTools,
        nowMs,
      ),
      this.#readRecordInTurn(tab, agent, recordPath, workData),
    ]);
    const screenMeta = this.#extractScreenMeta(agent, screen, workData);
    const status = deriveStatus(tab, agent, {
      screen,
      hasQuestion: question !== null,
      workActivity: workData.activity,
      recordInTurn,
      hasCompletedAssistantEntry,
      sentAt,
      nowMs,
    });
    const suggestion = extractSuggestion(agent, screen, status);
    const mergedRuns = await this.#resolveRuns(tab.id, conversation, agent, screen, recordedRuns);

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
      ...(workedBytes !== undefined ? { worked_bytes: workedBytes } : {}),
      ...(pages ? { pages } : {}),
      ...screenMeta,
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
    const compacts = readCompacts(agent, screen);
    const sentAt = this.#sentAtByTab.get(tab.id);
    const nowMs = this.#now().getTime();
    const basePane = (hasTranscript: boolean, status: PaneStatus): PaneSummary =>
      this.#buildPaneSummary(tab, info, agent, hasTranscript, status);

    if (!info || isRemoteTab(agent, tab) || !agent?.records) {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
      const screenMeta = info ? this.#extractScreenMeta(agent, screen, {}) : {};
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = await this.#resolveRuns(tab.id, null, agent, screen, undefined);
      const reason = !info
        ? "no_agent"
        : isRemoteTab(agent, tab)
          ? "cloud"
          : "unsupported_agent";
      return {
        chat: {
          pane: basePane(false, status),
          from: "none",
          reason,
          conversation: null,
          fresh: true,
          before: null,
          after: null,
          entries: [],
          ...(liveRuns ? { runs: liveRuns } : {}),
          ...screenMeta,
          question,
          ...(suggestion ? { suggestion } : {}),
          updated_at: Date.now(),
        },
        recordPath: null,
        mark: null,
        fileStamp: null,
        screen,
        agent,
        compacts,
        unchangedTranscript: false,
      };
    }

    const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
    if (resolved.kind !== "record") {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
      const screenMeta = this.#extractScreenMeta(agent, screen, {});
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const freshConv = resolvedConversation(resolved);
      const liveRuns = await this.#resolveRuns(tab.id, freshConv, agent, screen, undefined);
      return {
        chat: {
          pane: basePane(false, status),
          from: resolved.kind === "fresh" ? "record" : "none",
          ...(resolved.kind === "none" ? { reason: "no_transcript" } : {}),
          conversation: freshConv,
          fresh: true,
          before: null,
          after: null,
          entries: [],
          ...(liveRuns ? { runs: liveRuns } : {}),
          ...screenMeta,
          question,
          ...(suggestion ? { suggestion } : {}),
          updated_at: Date.now(),
        },
        recordPath: null,
        mark: null,
        fileStamp: null,
        screen,
        agent,
        compacts,
        unchangedTranscript: false,
      };
    }

    const recordPath = resolved.path;
    const conversation = conversationIdFromPath(recordPath);
    const mark = await agent.records.mark(recordPath).catch(() => null);
    let sameRecord = state.recordPath === recordPath && state.after !== null;

    // Prefix-rewrite guard: verify (dev, ino, size >= afterByte) and SHA-256 of [0, afterByte)
    // before trusting either the unchanged-mark fast path or an incremental `after` delta.
    if (sameRecord && state.fileStamp) {
      const prefixOk = await isPrefixUnchanged(recordPath, state.fileStamp);
      if (!prefixOk) {
        sameRecord = false;
        if (agent.id === "agy") {
          invalidateAgyFoldCache(recordPath);
        }
      }
    }

    const cachedMeta = this.#recordMeta.get(recordPath);

    // Fast path: record mark unchanged since last poll — skip transcript & pages re-read
    if (sameRecord && mark !== null && state.mark === mark && cachedMeta) {
      const hasRunningTask = Boolean(cachedMeta.work.tasks?.some((t) => isTaskActive(t)));
      const workData = hasRunningTask
        ? await this.#collectWork(agent.records, recordPath, tab.cwd)
        : cachedMeta.work;
      if (hasRunningTask) {
        this.#setRecordMeta(recordPath, { ...cachedMeta, work: workData });
      }
      const [question, recordInTurn] = await Promise.all([
        this.#readAndHydrateQuestion(
          tab,
          agent,
          screen,
          recordPath,
          tab.cwd,
          cachedMeta.pendingTools ?? [],
          nowMs,
        ),
        this.#readRecordInTurn(tab, agent, recordPath, workData),
      ]);
      const screenMeta = this.#extractScreenMeta(agent, screen, workData);
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        workActivity: workData.activity,
        recordInTurn,
        hasCompletedAssistantEntry: cachedMeta.hasAssistantText,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const mergedRuns = await this.#resolveRuns(tab.id, conversation, agent, screen, cachedMeta.runs);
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
          ...(cachedMeta.worked_bytes !== undefined ? { worked_bytes: cachedMeta.worked_bytes } : {}),
          ...(cachedMeta.pages ? { pages: cachedMeta.pages } : {}),
          ...screenMeta,
          question,
          ...(suggestion ? { suggestion } : {}),
          updated_at: Date.now(),
        },
        recordPath,
        mark,
        fileStamp: state.fileStamp ?? null,
        screen,
        agent,
        compacts,
        unchangedTranscript: true,
      };
    }

    if (sameRecord) {
      const afterByte = parseByteOffsetCursor(state.after);
      if (afterByte === 0) {
        sameRecord = false;
      } else if (agent.id === "agy" && afterByte !== null) {
        const folded = await foldAgyTranscriptOffsets(recordPath);
        if (folded?.hadNonMonotonicAfter(afterByte)) {
          sameRecord = false;
        }
      }
    }

    const [initialParsed, workData, pages, workedBytes] = await Promise.all([
      sameRecord
        ? this.#readTranscript(agent.records, recordPath, tab.cwd, { after: state.after! }, agent.id)
        : this.#readTranscript(agent.records, recordPath, tab.cwd, undefined, agent.id),
      this.#collectWork(agent.records, recordPath, tab.cwd),
      this.#collectPages(agent.records, recordPath),
      this.#readRecordSize(agent.records, recordPath),
    ]);

    let fresh = !sameRecord;
    let parsed = initialParsed;
    if (sameRecord && !parsed) {
      parsed = await this.#readTranscript(agent.records, recordPath, tab.cwd, undefined, agent.id);
      fresh = true;
    }

    if (!parsed) {
      const question = this.#readQuestion(tab, agent, screen, nowMs);
      const screenMeta = this.#extractScreenMeta(agent, screen, workData);
      const status = deriveStatus(tab, agent, {
        screen,
        hasQuestion: question !== null,
        workActivity: workData.activity,
        sentAt,
        nowMs,
      });
      const suggestion = extractSuggestion(agent, screen, status);
      const liveRuns = await this.#resolveRuns(tab.id, null, agent, screen, undefined);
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
          ...screenMeta,
          question,
          ...(suggestion ? { suggestion } : {}),
          updated_at: Date.now(),
        },
        recordPath: null,
        mark: null,
        fileStamp: null,
        screen,
        agent,
        compacts,
        unchangedTranscript: false,
      };
    }

    const nextAfterByte = parseByteOffsetCursor(parsed.after);
    const fileStamp =
      nextAfterByte !== null
        ? await computeFilePrefixStamp(recordPath, nextAfterByte)
        : null;

    const recordedRuns = fresh
      ? extractRuns(parsed.runs)
      : mergeRecordedRuns(cachedMeta?.runs, parsed.runs);
    const hasCompletedAssistantEntry = fresh
      ? parsed.entries.some((e) => e.type === "text")
      : Boolean(cachedMeta?.hasAssistantText) || parsed.entries.some((e) => e.type === "text");
    const pendingTools = this.#updatePendingTools(cachedMeta?.pendingTools, parsed.entries, fresh);

    this.#setRecordMeta(recordPath, {
      mark,
      ...(recordedRuns ? { runs: recordedRuns } : {}),
      hasAssistantText: hasCompletedAssistantEntry,
      work: workData,
      ...(workedBytes !== undefined ? { worked_bytes: workedBytes } : {}),
      ...(pages ? { pages } : {}),
      ...(pendingTools.length > 0 ? { pendingTools } : {}),
    });

    const [question, recordInTurn] = await Promise.all([
      this.#readAndHydrateQuestion(
        tab,
        agent,
        screen,
        recordPath,
        tab.cwd,
        pendingTools,
        nowMs,
      ),
      this.#readRecordInTurn(tab, agent, recordPath, workData),
    ]);
    const screenMeta = this.#extractScreenMeta(agent, screen, workData);
    const status = deriveStatus(tab, agent, {
      screen,
      hasQuestion: question !== null,
      workActivity: workData.activity,
      recordInTurn,
      hasCompletedAssistantEntry,
      sentAt,
      nowMs,
    });
    const suggestion = extractSuggestion(agent, screen, status);
    const mergedRuns = await this.#resolveRuns(tab.id, conversation, agent, screen, recordedRuns);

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
        ...(workedBytes !== undefined ? { worked_bytes: workedBytes } : {}),
        ...(pages ? { pages } : {}),
        ...screenMeta,
        question,
        ...(suggestion ? { suggestion } : {}),
        updated_at: Date.now(),
      },
      recordPath,
      mark,
      fileStamp,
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
    const conversation = conversationIdFromPath(recordPath);
    if (requestedConv && requestedConv !== conversation) {
      throw new ChatServiceError(409, "Conversation has changed");
    }

    const parsed = await this.#readTranscript(
      agent.records!,
      recordPath,
      tab.cwd,
      { before: beforeCursor },
      agent.id,
    );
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
      pane: this.#buildPaneSummary(tab, info, agent, true, status),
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
        agent.id,
      ),
      this.#collectWork(agent.records, recordPath, tab.cwd),
    ]);

    if (!parsed) {
      throw new ChatServiceError(404, `Subagent transcript unreadable for task: ${cleanTaskId}`);
    }

    const recordInTurn = await this.#readRecordInTurn(tab, agent, recordPath, workData);
    const matchingTask = workData.tasks?.find((t) => t.id === cleanTaskId);
    const pane = this.#buildPaneSummary(
      tab,
      info,
      agent,
      true,
      deriveStatus(tab, agent, {
        screen,
        workActivity: workData.activity,
        recordInTurn,
        sentAt: this.#sentAtByTab.get(tab.id),
        nowMs: this.#now().getTime(),
      }),
    );

    return {
      pane,
      from: "record",
      conversation: conversationIdFromPath(helperPath),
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

    const normalizedModels = Array.isArray(listed) ? listed : [];
    if (normalizedModels.length > 0) {
      this.#modelsCache.set(agent.id, normalizedModels);
      this.#modelsWarmFailedAt.delete(agent.id);
    }

    return {
      supported: true,
      models: normalizedModels,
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

    return this.#withTabInputLock(tabId, async () => {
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
        const asked = agent.question(normalizeScreenForAgent(agent, screen));
        hasQuestion = Boolean(asked && typeof asked === "object");
      } catch {
        hasQuestion = false;
      }
    }

    const wantConv = req.conversation?.trim() || undefined;
    let resolvedRecordPath: string | null = null;
    let actualConv: string | null = null;
    if (agent.records) {
      const resolved = await this.#resolveRecord(
        tab,
        agent,
        agent.records,
        screen,
        liveTabIds,
        Boolean(wantConv),
      );
      if (resolved.kind === "record") {
        resolvedRecordPath = resolved.path;
      }
      actualConv = resolvedConversation(resolved);
    }
    if (wantConv && actualConv !== wantConv) {
      throw new ChatServiceError(409, "Conversation has changed", { code: "conversation" });
    }
    const workActivity = resolvedRecordPath && agent.records?.work
      ? (await agent.records.work(resolvedRecordPath, false).catch(() => null))?.activity
      : undefined;
    const recordInTurn = await this.#readRecordInTurn(
      tab,
      agent,
      resolvedRecordPath,
      { activity: workActivity },
    );
    const status = deriveStatus(tab, agent, {
      screen,
      hasQuestion,
      workActivity,
      recordInTurn,
      sentAt: this.#sentAtByTab.get(tab.id),
      nowMs: this.#now().getTime(),
    });
    if (status === "working" || status === "blocked") {
      throw new ChatServiceError(
        409,
        "Wait for the current turn to finish before switching model or effort.",
      );
    }

    if (agent.input && screen.trim().length > 0) {
      let inputState: "empty" | "draft" | null = null;
      try {
        inputState = agent.input(normalizeScreenForAgent(agent, screen));
      } catch {
        inputState = null;
      }
      if (inputState === "draft") {
        const existingDraft = this.#readDraftText(agent, screen);
        throw new ChatServiceError(
          409,
          "Cannot switch model while unsent draft text is in the terminal prompt.",
          {
            code: "draft",
            ...(existingDraft ? { draft: existingDraft } : {}),
          },
        );
      }
      if (inputState === null) {
        throw new ChatServiceError(
          409,
          "Terminal prompt is not ready to switch model or effort.",
          { code: "no_input" },
        );
      }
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
    this.#modelsCache.set(agent.id, models);
    this.#modelsWarmFailedAt.delete(agent.id);

    // Resolve current runs from active transcript merged with live screen readout
    let recordedRuns: ChatRuns | undefined;
    if (agent.records && resolvedRecordPath) {
      const stretch = await agent.records.read(resolvedRecordPath).catch(() => null);
      recordedRuns = extractRuns(stretch?.runs);
    }
    const currentRuns = await this.#resolveRuns(tabId, actualConv, agent, screen, recordedRuns);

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
      await this.#sleep(this.#modelPollMs);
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
          press = typed.press(normalizeScreenForAgent(agent, latestScreen));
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
    const nextRuns = mergeLiveRuns(agent, latestScreen, baseRuns, models);
    if (confirmed && nextRuns?.model) {
      this.#confirmedModelByTab.set(tabId, {
        conversation: actualConv,
        model: nextRuns.model,
        effort: nextRuns.effort ?? null,
        baselineRecordedKey: modelRunsKey(recordedRuns),
      });
    }

    return {
      ok: true,
      confirmed,
      ...(nextRuns ? { runs: nextRuns } : {}),
    };
    });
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

    const { info, agent } = this.#resolveAgent(tab);
    if (!info) {
      throw new ChatServiceError(409, "No coding agent is running in this pane.", {
        code: "no_agent",
      });
    }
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

  async sendMessage(
    tabId: string,
    text: string,
    options: SendMessageOptions = {},
  ): Promise<SendMessageResponse> {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new ChatServiceError(400, "Message text cannot be empty");
    }

    return this.#withTabInputLock(tabId, async () => {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { info, agent } = this.#resolveAgent(tab);
    if (!info) {
      throw new ChatServiceError(409, "No coding agent is running in this pane.", {
        code: "no_agent",
      });
    }
    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "not_found") {
        throw new ChatServiceError(404, `Pane not found: ${tabId}`);
      }
      screen = "";
    }

    if (options.conversation) {
      await this.#assertConversation(tab, agent, screen, liveTabIds, options.conversation);
    }

    // 1. Shell command execution guard (`mayRun` / `asWords`)
    let preparedText = text;
    if (info && agent) {
      if (mayRun(agent, text)) {
        throw new ChatServiceError(
          409,
          "Message starts with a shell command prefix and cannot be safely escaped for this agent.",
          { code: "command" },
        );
      }
      preparedText = asWords(agent, text);
    }

    // 2. Live prompt input check (`agent.input`, `written`, `typed`)
    if (agent?.input && screen.trim().length > 0) {
      let inputState: "empty" | "draft" | null = null;
      try {
        inputState = agent.input(normalizeScreenForAgent(agent, screen));
      } catch {
        inputState = null;
      }
      if (inputState === null) {
        throw new ChatServiceError(
          409,
          "Terminal input is unavailable (a modal or dialog is covering the prompt).",
          { code: "no_input" },
        );
      }
      if (inputState === "draft") {
        const existingDraft = this.#readDraftText(agent, screen);
        const allowOverride =
          options.over === true ||
          (typeof options.over === "string" &&
            existingDraft !== null &&
            normalizeForMatch(options.over) === normalizeForMatch(existingDraft));
        if (!allowOverride) {
          throw new ChatServiceError(
            409,
            "Unsent draft text is already in the terminal prompt.",
            {
              code: "draft",
              ...(existingDraft ? { draft: existingDraft } : {}),
            },
          );
        }
        screen = await this.#clearTerminalDraft(tabId, agent, screen);
      }
    }

    // 3. Working-turn queueing vs direct non-blocking reply (`replyTo`, `queueKey`, `queuesWords`)
    let workActivity = await this.#cachedWorkActivity(tab, agent);
    let recordInTurn = await this.#cachedRecordInTurn(tab, agent, workActivity);
    if (
      workActivity === undefined &&
      recordInTurn === undefined &&
      agent?.records?.inTurn &&
      normalizeStatus(tab.status?.state) === "working" &&
      !matchesCachedTab(this.#cache.get(tab.id), agent.id, tab)
    ) {
      const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
      if (resolved.kind === "record") {
        workActivity = agent.records.work
          ? (await agent.records.work(resolved.path, false).catch(() => null))?.activity
          : undefined;
        recordInTurn = await this.#readRecordInTurn(tab, agent, resolved.path, {
          activity: workActivity,
        });
      }
    }
    const hasQuestion = Boolean(
      agent?.question &&
        screen &&
        (() => {
          try {
            const q = agent.question!(normalizeScreenForAgent(agent, screen));
            return Boolean(q && typeof q === "object");
          } catch {
            return false;
          }
        })(),
    );
    const status = deriveStatus(tab, agent, {
      screen,
      hasQuestion,
      workActivity,
      recordInTurn,
      sentAt: this.#sentAtByTab.get(tab.id),
      nowMs: this.#now().getTime(),
    });

    let replyingToPrompt = false;
    if (agent?.replyTo && screen) {
      try {
        replyingToPrompt = Boolean(agent.replyTo(normalizeScreenForAgent(agent, screen)));
      } catch {
        replyingToPrompt = false;
      }
    }

    const isSlashCmd = /^\s*\//.test(preparedText);
    let queueKeySpec: string | null = null;
    if (
      status === "working" &&
      !replyingToPrompt &&
      agent?.queueKey &&
      !(agent.queuesWords && isSlashCmd)
    ) {
      queueKeySpec = await this.#resolveQueueKey(agent, tab);
    }
    const isEnterWorkingQueue =
      status === "working" &&
      !replyingToPrompt &&
      !isSlashCmd &&
      !agent?.queueKey &&
      Boolean(agent?.queued || agent?.waiting || agent?.readsNow);

    // 4. Slash command (`hasRow`, `takes`, `opensList`, `writesDown`) & `@skill` (`picks`) preparation
    const trimmedPrepared = preparedText.trim();
    const slashMatch = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmedPrepared);
    let effectiveCmdName = slashMatch?.[1] ?? null;
    const hasSlashArgs = Boolean(slashMatch?.[2]?.trim());
    let rowKind: "own" | "added" | "none" | `/${string}` | null = null;

    if (slashMatch && effectiveCmdName && agent?.hasRow) {
      try {
        rowKind = await agent.hasRow(effectiveCmdName, runningOf(tab), false);
      } catch {
        rowKind = null;
      }
      if (typeof rowKind === "string" && rowKind.startsWith("/")) {
        const rest = slashMatch[2] ? ` ${slashMatch[2]}` : "";
        preparedText = `${rowKind}${rest}`;
        effectiveCmdName = rowKind.slice(1);
      } else if (rowKind === "none" && !hasSlashArgs && !preparedText.endsWith(" ")) {
        preparedText = `${preparedText} `;
      }
    }

    let skillPick: { name: string; others: string[] } | null = null;
    if (agent?.picks) {
      const atMatch = /(?:^|\s)@([^\s]+)$/.exec(preparedText.trimEnd());
      if (atMatch?.[1]) {
        const candidateName = atMatch[1];
        let otherSkillNames: string[] = [];
        if (agent.commands) {
          try {
            const cmds = await agent.commands(runningOf(tab).folder || "", runningOf(tab).processes);
            const atCmds = cmds.filter((c) => c.sign === "@").map((c) => c.name);
            if (atCmds.includes(candidateName)) {
              otherSkillNames = atCmds.filter((n) => n !== candidateName);
              skillPick = { name: candidateName, others: otherSkillNames };
            }
          } catch {
            // fallback: if screen opens a list we still check picks
          }
        }
        if (!skillPick && !agent.commands) {
          skillPick = { name: candidateName, others: [] };
        }
      }
    }

    const trailingSlashAnywhere =
      !slashMatch &&
      agent?.opensList === "anywhere" &&
      /(?:^|\s)\/([^\s]+)$/.exec(preparedText.trimEnd());

    // herdr-core (hc) terminal.send always pastes text and presses Enter atomically;
    // there is no paste-without-Enter RPC, so skip two-phase post-paste verification/submit.
    const muxerAutoSubmitsText = tabsRes.muxer.trim().toLowerCase() === "hc";
    const isWorkingQueue = Boolean(
      (!muxerAutoSubmitsText && queueKeySpec) || isEnterWorkingQueue,
    );

    const needsTwoPhase =
      !muxerAutoSubmitsText &&
      Boolean(
        queueKeySpec ||
          (typeof agent?.entersAfter === "number" && agent.entersAfter > 0) ||
          (process.platform === "win32" && agent?.asKeys) ||
          (slashMatch && (agent?.takes || agent?.opensList || agent?.writesDown)) ||
          trailingSlashAnywhere ||
          skillPick ||
          (agent?.pasted && screen.trim().length > 0),
      );

    if (!needsTwoPhase) {
      try {
        await this.#muxer.sendInput(tabId, { text: preparedText, submit: true });
        this.#recordSentAt(tabId);
      } catch (error) {
        throw this.#mapMuxerError(error);
      }
      if (
        !muxerAutoSubmitsText &&
        agent &&
        screen.trim().length > 0 &&
        (agent.input || agent.typed)
      ) {
        await this.#waitForPostSubmitClear(tabId, agent, preparedText);
      }
      return isWorkingQueue ? { ok: true, queued: true } : { ok: true };
    }

    // Two-phase send: paste text -> wait/verify/handle completion list -> send submit or queue key
    const beforeScreen = screen;
    try {
      await this.#muxer.sendInput(tabId, { text: preparedText });
    } catch (error) {
      throw this.#mapMuxerError(error);
    }

    const delayMs = this.#computePostPasteDelayMs(agent, preparedText);
    if (delayMs > 0) {
      await this.#sleep(delayMs);
    } else if (slashMatch || trailingSlashAnywhere || skillPick || agent?.pasted) {
      await this.#sleep(30);
    }

    let afterScreen = beforeScreen;
    try {
      afterScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch {
      afterScreen = beforeScreen;
    }

    // 5. Post-paste verification (`agent.typed` first with bounded settle polling;
    //    fall back to `agent.pasted` only when `agent.typed` is absent or returns `null`)
    if (agent && beforeScreen.trim().length > 0 && (agent.typed || agent.pasted || agent.input)) {
      const pasteSettleStepMs = DEFAULT_PASTE_SETTLE_STEP_MS;
      const pasteSettleMaxMs = computePasteSettleMaxMs(preparedText.length);

      const normBeforeScreen = normalizeScreenForAgent(agent, beforeScreen);
      const readTyped = (scr: string): string | null => {
        if (!agent.typed) return null;
        try {
          return agent.typed(normalizeScreenForAgent(agent, scr));
        } catch {
          return null;
        }
      };

      const readInput = (scr: string): "empty" | "draft" | null => {
        if (!agent.input) return "draft";
        try {
          return agent.input(normalizeScreenForAgent(agent, scr));
        } catch {
          return null;
        }
      };

      let pasteThrew = false;
      const readPasted = (scr: string): boolean | undefined => {
        if (!agent.pasted) return undefined;
        try {
          pasteThrew = false;
          return agent.pasted(normBeforeScreen, normalizeScreenForAgent(agent, scr), preparedText);
        } catch {
          pasteThrew = true;
          return undefined;
        }
      };

      let verified = false;
      let shown: string | null = null;
      let pasteVerdict: boolean | undefined;
      let prevPartialShown: string | null = null;
      let prevInconclusiveScreen: string | null = null;

      for (let waitedMs = 0; ; waitedMs += pasteSettleStepMs) {
        shown = readTyped(afterScreen);
        if (shown !== null) {
          prevInconclusiveScreen = null;
          pasteVerdict = undefined;
          pasteThrew = false;
          const matchKind = classifyPastedMatch(shown, preparedText);
          if (matchKind === "full") {
            verified = true;
            break;
          }
          if (matchKind === "partial") {
            if (
              (prevPartialShown !== null && shown === prevPartialShown) ||
              waitedMs >= pasteSettleMaxMs
            ) {
              verified = true;
              break;
            }
            prevPartialShown = shown;
          } else {
            prevPartialShown = null;
          }
        } else {
          prevPartialShown = null;
          pasteVerdict = readPasted(afterScreen);
          if (pasteVerdict === true) {
            verified = true;
            break;
          }
          if (
            agent.pasted &&
            !pasteThrew &&
            pasteVerdict === undefined &&
            afterScreen !== beforeScreen
          ) {
            if (
              prevInconclusiveScreen !== null &&
              afterScreen === prevInconclusiveScreen
            ) {
              break;
            }
            prevInconclusiveScreen = afterScreen;
          } else {
            prevInconclusiveScreen = null;
          }
        }

        if (waitedMs >= pasteSettleMaxMs) break;
        await this.#sleep(pasteSettleStepMs);
        try {
          afterScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
        } catch {
          break;
        }
      }

      if (!verified) {
        if ((!agent.typed || shown === null) && pasteVerdict === false) {
          throw new ChatServiceError(
            409,
            "Pasted text could not be verified in the terminal prompt; Enter was withheld.",
            { code: "unclear", noEnter: true },
          );
        }

        if (afterScreen !== beforeScreen) {
          const pastedExplicitlyInconclusive =
            Boolean(agent.pasted) &&
            !pasteThrew &&
            shown === null &&
            pasteVerdict === undefined;

          if (
            agent.input &&
            !pastedExplicitlyInconclusive &&
            readInput(afterScreen) === null
          ) {
            throw new ChatServiceError(
              409,
              "Terminal prompt disappeared after pasting; Enter was withheld.",
              { code: "unclear", noEnter: true },
            );
          }

          if (shown !== null && !matchesPastedText(shown, preparedText)) {
            throw new ChatServiceError(
              409,
              "Terminal prompt text did not match the pasted message; Enter was withheld.",
              { code: "unclear", noEnter: true },
            );
          }
        }
      }
    }

    let currentScreen = afterScreen;

    // 6. `@skill` list picker (`agent.picks`)
    if (skillPick && agent?.picks) {
      let lastPickKey = "";
      for (let step = 0; step < MAX_PRESS_STEPS; step++) {
        let pickRes: ReturnType<NonNullable<Agent["picks"]>> = null;
        try {
          pickRes = agent.picks(normalizeScreenForAgent(agent, currentScreen), skillPick.name, skillPick.others);
        } catch {
          pickRes = null;
        }
        if (pickRes === "taken" || pickRes === null) break;
        if (pickRes === "open") {
          await this.#sendKeySpec(tabId, "esc");
          await this.#sleep(30);
          try {
            currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
          } catch {
            break;
          }
          break;
        }
        const pickSig = `${pickRes.at}:${pickRes.key}`;
        if (step > 0 && pickSig === lastPickKey) break;
        lastPickKey = pickSig;
        await this.#sendKeySpec(tabId, pickRes.key);
        await this.#sleep(30);
        try {
          currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
        } catch {
          break;
        }
        if (pickRes.last) break;
      }
    }

    // 7. Slash command completion menu handling (`takes`, `opensList`, `writesDown`)
    if (slashMatch && effectiveCmdName && agent?.takes) {
      let taken: number | null = null;
      try {
        taken = agent.takes(normalizeScreenForAgent(agent, currentScreen), effectiveCmdName, !hasSlashArgs);
      } catch {
        taken = null;
      }

      if (taken === 0) {
        // Highlighted row is a different command; dismiss list before Enter
        if (!hasSlashArgs && rowKind === "none") {
          await this.#muxer.sendInput(tabId, { text: " " }).catch((e) => {
            throw this.#mapMuxerError(e);
          });
        } else {
          await this.#sendKeySpec(tabId, "esc");
        }
        await this.#sleep(30);
        try {
          currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
          taken = agent.takes(normalizeScreenForAgent(agent, currentScreen), effectiveCmdName, !hasSlashArgs);
        } catch {
          taken = null;
        }
        if (taken === 0) {
          throw new ChatServiceError(
            409,
            `Command completion menu selected a different command than /${effectiveCmdName}; Enter was withheld.`,
            { code: "unclear", noEnter: true },
          );
        }
      } else if (
        typeof taken === "number" &&
        taken > 1 &&
        (rowKind === "added" || rowKind === "none")
      ) {
        await this.#muxer.sendInput(tabId, { text: " " }).catch((e) => {
          throw this.#mapMuxerError(e);
        });
        await this.#sleep(30);
        try {
          currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
        } catch {
          // keep
        }
      } else if (typeof taken === "number" && taken >= 1 && agent.writesDown) {
        // First Enter only writes down the command and closes the list; second Enter runs it
        await this.#sendKeySpec(tabId, "enter");
        await this.#sleep(40);
        try {
          currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
        } catch {
          // proceed to final Enter
        }
        let stillOpen: number | null = null;
        try {
          stillOpen = agent.takes(normalizeScreenForAgent(agent, currentScreen), effectiveCmdName, !hasSlashArgs);
        } catch {
          stillOpen = null;
        }
        let afterWriteInput: "empty" | "draft" | null = "draft";
        if (agent.input) {
          try {
            afterWriteInput = agent.input(normalizeScreenForAgent(agent, currentScreen));
          } catch {
            afterWriteInput = null;
          }
        }
        if (stillOpen === null && afterWriteInput === "empty") {
          // First Enter already executed the command
          this.#recordSentAt(tabId);
          return { ok: true };
        }
      }
    } else if (trailingSlashAnywhere && agent?.takes) {
      let openCount: number | null = null;
      try {
        openCount = agent.takes(normalizeScreenForAgent(agent, currentScreen), trailingSlashAnywhere[1]!, true);
      } catch {
        openCount = null;
      }
      if (openCount !== null) {
        await this.#sendKeySpec(tabId, "esc");
        await this.#sleep(30);
      }
    }

    // 8. Final submit or queue key
    const canWaitForPostSubmitClear =
      !muxerAutoSubmitsText &&
      Boolean(agent && (agent.input || agent.typed)) &&
      (beforeScreen.trim().length > 0 || currentScreen.trim().length > 0);
    if (queueKeySpec) {
      await this.#sendKeySpec(tabId, queueKeySpec);
      this.#recordSentAt(tabId);
      if (canWaitForPostSubmitClear && agent) {
        await this.#waitForPostSubmitClear(tabId, agent, preparedText);
      }
      return { ok: true, queued: true };
    }

    try {
      await this.#muxer.sendInput(tabId, { keys: ["Enter"] });
      this.#recordSentAt(tabId);
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    if (canWaitForPostSubmitClear && agent) {
      await this.#waitForPostSubmitClear(tabId, agent, preparedText);
    }
    return isWorkingQueue ? { ok: true, queued: true } : { ok: true };
    });
  }

  async readNow(tabId: string, req: ReadNowRequest = {}): Promise<ReadNowResponse> {
    return this.#withTabInputLock(tabId, async () => {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { agent } = this.#resolveAgent(tab);
    if (!agent?.readsNow) {
      throw new ChatServiceError(400, "Read-now is not supported for this agent.");
    }

    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch (error) {
      if (error instanceof MuxerClientError && error.kind === "not_found") {
        throw new ChatServiceError(404, `Pane not found: ${tabId}`);
      }
      screen = "";
    }

    if (req.conversation) {
      await this.#assertConversation(tab, agent, screen, liveTabIds, req.conversation);
    }

    let calls: string[] = [];
    let recordQueue: string[] = [];
    if (agent.records?.work) {
      const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds);
      if (resolved.kind === "record") {
        const work = await agent.records.work(resolved.path, false).catch(() => null);
        if (work) {
          calls = [...work.calls.values()];
          recordQueue = work.queue();
        }
      }
    }

    const normScreen = normalizeScreenForAgent(agent, screen);
    let keySpec: string | null = null;
    try {
      keySpec = agent.readsNow(normScreen, calls);
    } catch {
      keySpec = null;
    }

    if (!keySpec) {
      const screenWaiting = agent.waiting
        ? (() => {
            try {
              return agent.waiting!(normScreen);
            } catch {
              return [];
            }
          })()
        : [];
      const screenQueued = agent.queued
        ? (() => {
            try {
              return agent.queued!(normScreen);
            } catch {
              return 0;
            }
          })()
        : 0;
      if (recordQueue.length === 0 && screenWaiting.length === 0 && screenQueued === 0) {
        return { ok: true, triggered: false };
      }
      throw new ChatServiceError(
        409,
        "Agent cannot read queued messages right now.",
        { code: "no_queue" },
      );
    }

    await this.#sendKeySpec(tabId, keySpec);
    return { ok: true, triggered: true };
    });
  }

  async sendAction(tabId: string, action: ActionRequest): Promise<ActionResponse> {
    return this.#withTabInputLock(tabId, async () => {
    if (action.interrupt) {
      await this.#interruptTab(tabId, action.conversation);
      return { ok: true };
    }

    if (action.back) {
      await this.#goBackQuestion(tabId, action.conversation);
      return { ok: true };
    }

    if (typeof action.screen_key === "string" && action.screen_key.length > 0) {
      const key = action.screen_key.trim().toLowerCase();
      if (!ALLOWED_SCREEN_KEYS.has(key)) {
        throw new ChatServiceError(400, `Unsupported screen key: ${action.screen_key}`);
      }
      if (action.conversation) {
        await this.#assertTabConversation(tabId, action.conversation);
      }
      await this.#sendKeySpec(tabId, key);
      return { ok: true };
    }

    const answerText =
      typeof action.answer_text === "string" && action.answer_text.trim().length > 0
        ? action.answer_text.trim()
        : null;

    const optionIds = Array.isArray(action.options)
      ? action.options.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : action.option_id
        ? [action.option_id]
        : [];

    if (optionIds.length > 0 || answerText || action.skip) {
      return this.#answerOption(tabId, optionIds, answerText, Boolean(action.skip), action.conversation);
    }

    if (action.conversation) {
      await this.#assertTabConversation(tabId, action.conversation);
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
      throw new ChatServiceError(
        400,
        "Action requires interrupt, back, skip, screen_key, option_id, options, keys, text, or submit",
      );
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
    });
  }

  async #withTabInputLock<T>(tabId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tabInputLocks.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate, () => gate);
    this.#tabInputLocks.set(tabId, tail);

    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.#tabInputLocks.get(tabId) === tail) {
        this.#tabInputLocks.delete(tabId);
      }
    }
  }

  async #getModelsForRuns(
    agent: Agent | undefined,
    screen: string,
  ): Promise<readonly ModelChoiceItem[]> {
    if (!agent?.models) return [];
    const cached = this.#modelsCache.get(agent.id);
    if (cached && cached.length > 0) {
      return cached;
    }
    if (agent.id !== "agy" || screen.trim().length === 0) {
      return [];
    }
    // Only opportunistically warm when agy screen did not already yield `name · level`
    const normScreen = normalizeScreenForAgent(agent, screen);
    if (readLiveScreenRunsOnly(agent, normScreen)?.model) {
      return [];
    }
    const nowMs = this.#now().getTime();
    const failedAt = this.#modelsWarmFailedAt.get(agent.id);
    if (failedAt !== undefined && nowMs - failedAt < MODELS_WARM_RETRY_MS) {
      return [];
    }
    let inflight = this.#modelsWarmInFlight.get(agent.id);
    if (!inflight) {
      inflight = Promise.resolve()
        .then(() => agent.models!.list())
        .catch(() => null)
        .finally(() => {
          this.#modelsWarmInFlight.delete(agent.id);
        });
      this.#modelsWarmInFlight.set(agent.id, inflight);
    }
    const listed = await inflight;
    if (Array.isArray(listed) && listed.length > 0) {
      this.#modelsCache.set(agent.id, listed);
      this.#modelsWarmFailedAt.delete(agent.id);
      return listed;
    }
    this.#modelsWarmFailedAt.set(agent.id, this.#now().getTime());
    return [];
  }

  async #waitForPostSubmitClear(
    tabId: string,
    agent: Agent,
    preparedText: string,
  ): Promise<void> {
    const maxMs = computePostSubmitSettleMaxMs(
      preparedText.length,
      this.#postSubmitSettleMaxMs,
    );
    if (maxMs === 0) return;
    const stepMs = Math.max(1, this.#postSubmitSettleStepMs);
    const maxPolls = Math.ceil(maxMs / stepMs);

    for (let poll = 0; ; poll++) {
      let pollScreen: string;
      try {
        pollScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
      } catch (error) {
        if (
          error instanceof MuxerClientError &&
          (error.kind === "offline" || error.kind === "not_found")
        ) {
          return;
        }
        if (poll >= maxPolls) return;
        await this.#sleep(stepMs);
        continue;
      }

      if (pollScreen.trim().length > 0) {
        const normScreen = normalizeScreenForAgent(agent, pollScreen);
        let inputChecked = false;
        if (agent.input) {
          try {
            const inputState = agent.input(normScreen);
            inputChecked = true;
            if (inputState !== "draft") {
              return;
            }
          } catch {
            // ignore transient parse error
          }
        }
        if (!inputChecked && agent.typed) {
          try {
            const shown = agent.typed(normScreen);
            if (shown !== null && !matchesPastedText(shown, preparedText)) {
              return;
            }
            if (shown === null && !agent.input) {
              return;
            }
          } catch {
            // ignore transient parse error
          }
        }
      }

      if (poll >= maxPolls) return;
      await this.#sleep(stepMs);
    }
  }

  async #resolveRuns(
    tabId: string,
    conversation: string | null,
    agent: Agent | undefined,
    screen: string,
    recordedRuns?: ChatRuns,
  ): Promise<ChatRuns | undefined> {
    const models = await this.#getModelsForRuns(agent, screen);
    const merged = mergeLiveRuns(agent, screen, recordedRuns, models);
    const saved = this.#confirmedModelByTab.get(tabId);
    if (!saved) return merged;

    const freshTransition = saved.conversation === null && conversation !== null;
    if (saved.conversation !== conversation && !freshTransition) {
      this.#confirmedModelByTab.delete(tabId);
      return merged;
    }

    let hasLiveScreenModel = false;
    if (agent?.runs && screen) {
      const normScreen = normalizeScreenForAgent(agent, screen);
      const screenOnly = readLiveScreenRunsOnly(agent, normScreen);
      hasLiveScreenModel =
        Boolean(screenOnly?.model) ||
        (agent.id === "agy" &&
          models.length > 0 &&
          readAgyNoEffortFooterModel(normScreen, models) !== null);
    }

    if (hasLiveScreenModel) {
      if (!sameModelChoice(merged, saved, models)) {
        this.#confirmedModelByTab.delete(tabId);
      } else if (freshTransition) {
        saved.conversation = conversation;
      }
      return merged;
    }

    const recKey = modelRunsKey(recordedRuns);
    if (
      recKey !== null &&
      recKey !== saved.baselineRecordedKey &&
      !sameModelChoice(recordedRuns, saved, models)
    ) {
      this.#confirmedModelByTab.delete(tabId);
      return merged;
    }

    if (freshTransition) {
      saved.conversation = conversation;
    }

    return extractRuns({
      ...(merged ?? {}),
      model: saved.model,
      effort: saved.effort,
    });
  }

  #buildPaneSummary(
    tab: MuxerTab,
    info: AgentInfo | null,
    agent: Agent | undefined,
    hasTranscript: boolean,
    status: PaneStatus,
  ): PaneSummary {
    const statusMsg = liveStatusMsg(tab);
    const { title, topic } = extractPaneTitleAndTopic(tab, agent);
    return {
      id: tab.id,
      title,
      ...(topic ? { topic } : {}),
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

  #blockedUnreadableFallback(
    tab: MuxerTab,
    agent: Agent | undefined,
    screen: string,
  ): PendingQuestion | null {
    if (normalizeStatus(tab.status?.state) !== "blocked") return null;
    if (!agent?.input || !screen.trim()) return null;
    let inputState: "empty" | "draft" | null = null;
    try {
      inputState = agent.input(normalizeScreenForAgent(agent, screen));
    } catch {
      return null;
    }
    if (inputState !== null) return null;
    const snippet = buildScreenSnippet(screen);
    if (!snippet) return null;
    const topic = liveStatusMsg(tab)?.trim() || "Terminal dialog";
    return {
      text: "",
      about: null,
      topic,
      many: false,
      write: false,
      unreadable: true,
      screen_snippet: snippet,
      keys: [...KEYS],
      options: [],
    };
  }

  #readQuestion(
    tab: MuxerTab,
    agent: Agent | undefined,
    screen: string,
    nowMs = this.#now().getTime(),
  ): PendingQuestion | null {
    if (!screen) return null;
    const parsedScreen = normalizeScreenForAgent(agent, screen);
    let asked: Asked | null | false = null;
    if (agent?.question) {
      try {
        asked = agent.question(parsedScreen);
      } catch {
        asked = null;
      }
    }
    if (asked && typeof asked === "object") {
      return toPendingQuestion(asked, agent!, screen, nowMs, liveStatusMsg(tab)?.trim() || undefined);
    }
    if (asked === false) return null;
    return this.#blockedUnreadableFallback(tab, agent, screen);
  }

  async #readAndHydrateQuestion(
    tab: MuxerTab,
    agent: Agent | undefined,
    screen: string,
    recordPath: string | null,
    cwd: string,
    pendingTools: readonly PendingToolRef[],
    nowMs: number,
  ): Promise<PendingQuestion | null> {
    if (!screen) return null;
    const parsedScreen = normalizeScreenForAgent(agent, screen);
    let asked: Asked | null | false = null;
    if (agent?.question) {
      try {
        asked = agent.question(parsedScreen);
      } catch {
        asked = null;
      }
    }
    if (asked === false) return null;
    if (!asked || typeof asked !== "object") {
      return this.#blockedUnreadableFallback(tab, agent, screen);
    }

    if (
      !isUnreadableAsked(asked) &&
      !asked.elsewhere &&
      recordPath &&
      agent?.records?.detail &&
      (asked.cut || asked.called || asked.plan)
    ) {
      let hydratedAsked: Asked | null = null;

      if (pendingTools.length > 0) {
        const candidates = pendingTools.slice(-MAX_HYDRATE_TOOL_LOOKUPS).reverse();
        for (const tool of candidates) {
          const detail = await agent.records.detail(recordPath, tool.id).catch(() => null);
          if (!detail) continue;
          const hydrated = hydrateAskedFromDetail(asked, tool.name, detail, cwd);
          if (hydrated) {
            hydratedAsked = hydrated;
            break;
          }
        }
      }

      if (!hydratedAsked && agent.records.family) {
        const rawFamily = await agent.records.family(recordPath).catch(() => []);
        const seenFamily = new Set<string>([recordPath]);
        const uniqueFamily: string[] = [];
        for (const famPath of rawFamily) {
          if (typeof famPath === "string" && famPath.length > 0 && !seenFamily.has(famPath)) {
            seenFamily.add(famPath);
            uniqueFamily.push(famPath);
          }
        }
        const recentFamily = uniqueFamily.slice(-MAX_FAMILY_HYDRATE_RECORDS).reverse();
        for (const famPath of recentFamily) {
          const stretch = await agent.records.read(famPath).catch(() => null);
          if (!stretch) continue;
          const famPending = stretch.entries
            .filter(
              (entry): entry is Extract<Entry, { type: "tool" }> =>
                entry.type === "tool" && entry.ok === null,
            )
            .slice(-MAX_HYDRATE_TOOL_LOOKUPS)
            .reverse();
          for (const tool of famPending) {
            const detail = await agent.records.detail(famPath, tool.id).catch(() => null);
            if (!detail) continue;
            const hydrated = hydrateAskedFromDetail(asked, tool.name, detail, cwd);
            if (hydrated) {
              hydratedAsked = hydrated;
              break;
            }
          }
          if (hydratedAsked) break;
        }
      }

      if (hydratedAsked) {
        asked = hydratedAsked;
      }
    }

    return toPendingQuestion(asked, agent!, screen, nowMs, liveStatusMsg(tab)?.trim() || undefined);
  }

  #updatePendingTools(
    prev: readonly PendingToolRef[] | undefined,
    entries: readonly ChatEntry[],
    fresh: boolean,
  ): PendingToolRef[] {
    const byId = new Map<string, PendingToolRef>();
    if (!fresh && prev) {
      for (const ref of prev) byId.set(ref.id, ref);
    }
    for (const entry of entries) {
      if (entry.type !== "tool") continue;
      if (entry.ok === null && entry.detail) {
        byId.set(entry.id, { id: entry.id, name: entry.name });
      } else {
        byId.delete(entry.id);
      }
    }
    return [...byId.values()].slice(-MAX_HYDRATE_TOOL_LOOKUPS * 2);
  }

  #extractScreenMeta(
    agent: Agent | undefined,
    screen: string,
    workData: CollectedWork,
  ): ScreenMeta {
    const meta: ScreenMeta = {};
    const plainScreen = screen ? Bun.stripANSI(screen) : "";
    const normScreen = screen ? normalizeScreenForAgent(agent, screen) : "";

    let screenWaiting: string[] = [];
    if (normScreen && agent?.waiting) {
      try {
        const w = agent.waiting(normScreen);
        if (Array.isArray(w)) screenWaiting = w.filter((s) => typeof s === "string" && s.trim().length > 0);
      } catch {
        screenWaiting = [];
      }
    }
    if (normScreen && agent?.id === "agy" && screenWaiting.length === 0) {
      try {
        screenWaiting = readAgyQueuedMessages(normScreen);
      } catch {
        screenWaiting = [];
      }
    }

    let screenQueued = 0;
    if (normScreen && agent?.queued) {
      try {
        const n = agent.queued(normScreen);
        if (typeof n === "number" && Number.isFinite(n) && n > 0) screenQueued = Math.floor(n);
      } catch {
        screenQueued = 0;
      }
    }

    const queue =
      workData.queue && workData.queue.length > 0 ? workData.queue : screenWaiting;
    const queuedCount = Math.max(queue.length, screenQueued);
    if (queue.length > 0) meta.queue = queue;
    if (queuedCount > 0) {
      meta.queued_count = queuedCount;
      meta.waits = true;
    }

    if (agent?.clears && queue.length > 0) {
      try {
        if (queue.some((words) => agent.clears!(words))) {
          meta.clears = true;
        }
      } catch {
        // ignore
      }
    }

    if (normScreen && agent?.readsNow) {
      try {
        const keySpec = agent.readsNow(normScreen, workData.calls ?? []);
        if (typeof keySpec === "string" && keySpec.trim().length > 0) {
          meta.now = true;
        }
      } catch {
        // ignore
      }
    }

    if (screen && agent?.asides) {
      try {
        const count = agent.asides(screen);
        if (typeof count === "number" && Number.isFinite(count) && count > 0) {
          meta.asides = Math.floor(count);
        }
      } catch {
        // ignore
      }
    }

    if (normScreen && agent?.replyTo) {
      try {
        const prompt = agent.replyTo(normScreen);
        if (typeof prompt === "string" && prompt.trim().length > 0) {
          meta.reply_to = prompt.trim();
        }
      } catch {
        // ignore
      }
    }

    if (plainScreen && agent?.isUp) {
      try {
        if (agent.isUp(plainScreen) === true) {
          meta.scrolled_up = true;
        }
      } catch {
        // ignore
      }
    }

    if (plainScreen && agent?.isBeside) {
      try {
        if (agent.isBeside(plainScreen) === true) {
          meta.beside = true;
        }
      } catch {
        // ignore
      }
    }

    return meta;
  }

  #readDraftText(agent: Agent, screen: string): string | null {
    const parsedScreen = normalizeScreenForAgent(agent, screen);
    if (agent.written) {
      try {
        const w = agent.written(parsedScreen);
        if (typeof w === "string") return w;
      } catch {
        // fall through
      }
    }
    if (agent.typed) {
      try {
        const t = agent.typed(parsedScreen);
        if (typeof t === "string") return t;
      } catch {
        // ignore
      }
    }
    return null;
  }

  async #clearTerminalDraft(tabId: string, agent: Agent, initialScreen: string): Promise<string> {
    let currentScreen = initialScreen;
    for (let step = 0; step < MAX_CLEAR_DRAFT_STEPS; step++) {
      try {
        await this.#muxer.sendInput(tabId, { keys: ["Ctrl-U", "Ctrl-K"] });
      } catch (error) {
        throw this.#mapMuxerError(error);
      }
      await this.#sleep(25);
      try {
        currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
      } catch {
        return currentScreen;
      }
      let state: "empty" | "draft" | null = null;
      try {
        state = agent.input ? agent.input(normalizeScreenForAgent(agent, currentScreen)) : "empty";
      } catch {
        state = null;
      }
      if (state === "empty") return currentScreen;
      if (state === null) {
        throw new ChatServiceError(
          409,
          "Terminal input became unavailable while clearing the draft.",
          { code: "no_input" },
        );
      }
    }
    const remaining = this.#readDraftText(agent, currentScreen);
    throw new ChatServiceError(
      409,
      "Could not clear existing draft text from the terminal prompt.",
      { code: "draft", ...(remaining ? { draft: remaining } : {}) },
    );
  }

  async #resolveQueueKey(agent: Agent, tab: MuxerTab): Promise<string | null> {
    if (!agent.queueKey) return null;
    let raw: string | undefined;
    if (typeof agent.queueKey === "string") {
      raw = agent.queueKey;
    } else {
      try {
        const list = await agent.queueKey(runningOf(tab), false);
        raw = list.find((item) => typeof item === "string" && item.trim().length > 0);
      } catch {
        raw = undefined;
      }
    }
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    if (lower === "enter" || lower === "return") return null;
    return trimmed;
  }

  #computePostPasteDelayMs(agent: Agent | undefined, text: string): number {
    let delay = typeof agent?.entersAfter === "number" && agent.entersAfter > 0 ? agent.entersAfter : 0;
    if (process.platform === "win32" && agent?.asKeys) {
      const asKeysDelay = Math.min(4_000, agent.asKeys.each * text.length + agent.asKeys.after);
      delay = Math.max(delay, asKeysDelay);
    }
    return delay;
  }

  async #sendKeySpec(tabId: string, spec: string): Promise<void> {
    const tokens = spec.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return;

    const normalized: Array<{ kind: "key"; value: string } | { kind: "text"; value: string }> = [];
    for (const token of tokens) {
      const muxerKey = normalizeMuxerKey(token);
      if (muxerKey) {
        normalized.push({ kind: "key", value: muxerKey });
      } else {
        normalized.push({ kind: "text", value: token });
      }
    }

    if (normalized.every((item) => item.kind === "key")) {
      const keys = normalized.map((item) => item.value);
      try {
        if (keys.length === 1 && keys[0] === "Ctrl-C") {
          await this.#muxer.sendInput(tabId, { interrupt: true });
        } else {
          await this.#muxer.sendInput(tabId, { keys });
        }
        return;
      } catch (error) {
        throw this.#mapMuxerError(error);
      }
    }

    for (const item of normalized) {
      try {
        if (item.kind === "key") {
          if (item.value === "Ctrl-C") {
            await this.#muxer.sendInput(tabId, { interrupt: true });
          } else {
            await this.#muxer.sendInput(tabId, { keys: [item.value] });
          }
        } else {
          await this.#muxer.sendInput(tabId, { text: item.value });
        }
      } catch (error) {
        throw this.#mapMuxerError(error);
      }
    }
  }

  async #assertTabConversation(tabId: string, expectedConversation: string): Promise<void> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }
    const { agent } = this.#resolveAgent(tab);
    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch {
      screen = "";
    }
    await this.#assertConversation(tab, agent, screen, liveTabIds, expectedConversation);
  }

  async #assertConversation(
    tab: MuxerTab,
    agent: Agent | undefined,
    screen: string,
    liveTabIds: ReadonlySet<string>,
    expectedConversation: string,
  ): Promise<void> {
    const want = expectedConversation.trim();
    if (!want) return;
    if (!agent?.records) {
      throw new ChatServiceError(409, "Conversation has changed", { code: "conversation" });
    }
    const resolved = await this.#resolveRecord(tab, agent, agent.records, screen, liveTabIds, true);
    const actual = resolvedConversation(resolved);
    if (actual !== want) {
      throw new ChatServiceError(409, "Conversation has changed", { code: "conversation" });
    }
  }

  async #goBackQuestion(tabId: string, expectedConversation?: string): Promise<void> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) throw new ChatServiceError(404, `Pane not found: ${tabId}`);

    const { agent } = this.#resolveAgent(tab);
    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch {
      screen = "";
    }

    if (expectedConversation) {
      await this.#assertConversation(tab, agent, screen, liveTabIds, expectedConversation);
    }

    let backKey = "left";
    if (agent?.question && screen) {
      try {
        const asked = agent.question(normalizeScreenForAgent(agent, screen));
        if (asked && typeof asked === "object" && asked.back) {
          backKey = asked.back;
        }
      } catch {
        // fallback to left
      }
    }
    await this.#sendKeySpec(tabId, backKey);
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
      conversationIdFromPath(cached.recordPath) === preferredConversation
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

    if (requestedConv && conversationIdFromPath(targetPath) !== requestedConv) {
      throw new ChatServiceError(409, "Conversation has changed");
    }
    return { tab, info, agent, targetPath };
  }

  async #readTranscript(
    records: Records,
    recordPath: string,
    cwd: string,
    cursor?: { before?: string; after?: string },
    agentId?: string,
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
    const agyFold = agentId === "agy" ? await foldAgyTranscriptOffsets(recordPath) : null;
    if (cursor?.after !== undefined && agyFold) {
      const afterByte = parseByteOffsetCursor(cursor.after);
      if (afterByte !== null && agyFold.hadNonMonotonicAfter(afterByte)) {
        return null;
      }
    }

    const mapped = stretch.entries.map((entry): ChatEntry => toChatEntry(entry, cwd));
    const entries = agyFold
      ? filterEntriesByActiveOffsets(mapped, agyFold.activeOffsets)
      : mapped;
    const runs = extractRuns(stretch.runs);
    return {
      entries,
      before: stretch.before,
      after: cursor?.before !== undefined ? null : stretch.after,
      ...(runs ? { runs } : {}),
    };
  }

  async #readRecordSize(records: Records, recordPath: string): Promise<number | undefined> {
    if (!records.size) return undefined;
    const bytes = await records.size(recordPath).catch(() => undefined);
    return typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0
      ? Math.round(bytes)
      : undefined;
  }

  async #readRecordInTurn(
    tab: MuxerTab,
    agent: Agent | undefined,
    recordPath: string | null,
    workData: CollectedWork,
  ): Promise<boolean | undefined> {
    if (
      !recordPath ||
      !agent?.records?.inTurn ||
      workData.activity !== undefined ||
      normalizeStatus(tab.status?.state) !== "working"
    ) {
      return undefined;
    }
    return agent.records.inTurn(recordPath).catch(() => undefined);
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

  #clearTabCaches(tabId: string): void {
    this.#cache.delete(tabId);
    this.#sentAtByTab.delete(tabId);
    this.#lastInterruptAtByTab.delete(tabId);
    this.#confirmedModelByTab.delete(tabId);
    const cmdPrefix = `${tabId}\0`;
    for (const key of this.#commandsCache.keys()) {
      if (key.startsWith(cmdPrefix)) {
        this.#commandsCache.delete(key);
      }
    }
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
        this.#confirmedModelByTab.delete(tabId);
      }
    }
    for (const tabId of this.#sentAtByTab.keys()) {
      if (!liveById.has(tabId)) {
        this.#sentAtByTab.delete(tabId);
      }
    }
    for (const tabId of this.#lastInterruptAtByTab.keys()) {
      if (!liveById.has(tabId)) {
        this.#lastInterruptAtByTab.delete(tabId);
      }
    }
    for (const tabId of this.#confirmedModelByTab.keys()) {
      if (!liveById.has(tabId)) {
        this.#confirmedModelByTab.delete(tabId);
      }
    }
    for (const key of this.#commandsCache.keys()) {
      const sepIdx = key.indexOf("\0");
      const tabId = sepIdx === -1 ? key : key.slice(0, sepIdx);
      if (!liveById.has(tabId)) {
        this.#commandsCache.delete(key);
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

  async #cachedRecordInTurn(
    tab: MuxerTab,
    agent: Agent | undefined,
    workActivity: Work["activity"],
  ): Promise<boolean | undefined> {
    if (
      !agent?.records?.inTurn ||
      workActivity !== undefined ||
      normalizeStatus(tab.status?.state) !== "working"
    ) {
      return undefined;
    }
    const cached = this.#cache.get(tab.id);
    if (!matchesCachedTab(cached, agent.id, tab)) {
      return undefined;
    }
    return agent.records.inTurn(cached.recordPath).catch(() => undefined);
  }

  async #interruptTab(tabId: string, expectedConversation?: string): Promise<void> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) {
      throw new ChatServiceError(404, `Pane not found: ${tabId}`);
    }

    const { agent } = this.#resolveAgent(tab);
    if (!agent) {
      if (expectedConversation) {
        throw new ChatServiceError(409, "Conversation has changed", { code: "conversation" });
      }
      try {
        await this.#muxer.sendInput(tabId, { interrupt: true });
        return;
      } catch (error) {
        throw this.#mapMuxerError(error);
      }
    }

    let screen = "";
    const needsScreen = Boolean(agent.stop || agent.turn || expectedConversation);
    if (needsScreen) {
      try {
        screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
      } catch (error) {
        if (error instanceof MuxerClientError && error.kind === "not_found") {
          throw new ChatServiceError(404, `Pane not found: ${tabId}`);
        }
        screen = "";
      }
    }

    if (expectedConversation) {
      await this.#assertConversation(tab, agent, screen, liveTabIds, expectedConversation);
    }

    // If an overlay/list covers part of the screen (`turn.open`), the first Esc only closes it.
    if (agent.turn && screen) {
      let turnInfo: ReturnType<NonNullable<Agent["turn"]>> | null = null;
      try {
        turnInfo = agent.turn(normalizeScreenForAgent(agent, screen));
      } catch {
        turnInfo = null;
      }
      if (turnInfo?.open) {
        const initialStop = agent.stop
          ? (() => {
              try {
                return agent.stop!(normalizeScreenForAgent(agent, screen));
              } catch {
                return null;
              }
            })()
          : "esc";
        if (initialStop && /^esc\b/i.test(initialStop.trim())) {
          await this.#sendKeySpec(tabId, "esc");
          await this.#sleep(80);
          try {
            screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
          } catch {
            return;
          }
          // If closing the overlay uncovered an already-stopped turn, do not send another Esc
          try {
            const afterTurn = agent.turn(normalizeScreenForAgent(agent, screen));
            if (afterTurn.seconds === null && afterTurn.stops > turnInfo.stops) {
              return;
            }
          } catch {
            // continue with stop
          }
        }
      }
    }

    let stopSpec: string | null = "esc";
    if (agent.stop) {
      try {
        stopSpec = agent.stop(normalizeScreenForAgent(agent, screen));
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

    // Honor `agent.forgets` double-stop window so an earlier stop timer cannot expire mid-pair
    if (typeof agent.forgets === "number" && agent.forgets > 0 && keys.length >= 2) {
      const lastAt = this.#lastInterruptAtByTab.get(tabId);
      if (lastAt !== undefined) {
        const elapsed = this.#now().getTime() - lastAt;
        const remaining = agent.forgets - elapsed;
        if (elapsed >= 0 && remaining > 0 && remaining <= 300) {
          await this.#sleep(remaining + 20);
        }
      }
    }

    try {
      if (keys.length === 1 && keys[0] === "Ctrl-C") {
        await this.#muxer.sendInput(tabId, { interrupt: true });
      } else {
        await this.#muxer.sendInput(tabId, { keys });
      }
      this.#lastInterruptAtByTab.set(tabId, this.#now().getTime());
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
              if (!step && isTaskActive(task) && meta.step) step = meta.step;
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

    const queue = work.queue().filter((item) => typeof item === "string" && item.trim().length > 0);
    const calls = [...work.calls.values()];

    return {
      ...(tasks.length > 0 ? { tasks } : {}),
      ...(planSteps.length > 0 ? { plan: { steps: planSteps } } : {}),
      ...(goal ? { goal } : {}),
      ...(workedMs !== undefined ? { worked: workedMs, worked_whole: Boolean(work.whole) } : {}),
      ...(work.activity ? { activity: work.activity } : {}),
      ...(queue.length > 0 ? { queue } : {}),
      ...(calls.length > 0 ? { calls } : {}),
    };
  }

  async #answerOption(
    tabId: string,
    optionIds: readonly string[],
    answerText: string | null,
    skip = false,
    expectedConversation?: string,
  ): Promise<ActionResponse> {
    let tabsRes;
    try {
      tabsRes = await this.#muxer.listTabs();
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    const liveTabIds = this.#pruneCache(tabsRes.tabs);
    const tab = tabsRes.tabs.find((t) => t.id === tabId);
    if (!tab) throw new ChatServiceError(404, `Pane not found: ${tabId}`);

    const { agent } = this.#resolveAgent(tab);
    let screen = "";
    try {
      screen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
    } catch {
      screen = "";
    }

    if (expectedConversation) {
      await this.#assertConversation(tab, agent, screen, liveTabIds, expectedConversation);
    }

    let initialAsked: Asked | null = null;
    if (agent?.question && screen) {
      try {
        const q = agent.question(normalizeScreenForAgent(agent, screen));
        if (q && typeof q === "object") initialAsked = q;
      } catch {
        initialAsked = null;
      }
    }

    let selectedLabel: string | null = null;
    if (initialAsked && !isUnreadableAsked(initialAsked)) {
      const offered = answersOf(initialAsked);
      for (const chosenId of optionIds) {
        const match = offered.find((opt) => opt.id === chosenId);
        if (match?.away) {
          throw new ChatServiceError(
            409,
            "This option may allow more than shown here and must be answered in the terminal.",
            { code: "question" },
          );
        }
        if (match && selectedLabel === null) {
          selectedLabel = match.label;
        }
      }
      if (skip && optionIds.length === 0 && !answerText && !initialAsked.optional) {
        throw new ChatServiceError(400, "This question is required and cannot be skipped.");
      }
    }

    const isMany = Boolean(initialAsked?.many) || optionIds.length > 1;
    const overGiven = initialAsked?.given;

    if (agent?.press) {
      if (!screen) {
        throw new ChatServiceError(
          409,
          "This dialog is no longer open or cannot be read from the terminal.",
          { code: "question" },
        );
      }
      const startedAt = this.#now().getTime();
      let currentScreen = screen;
      let didPress = false;
      let lastPressKey = "";
      let lastSentAt = 0;
      let polls = 0;

      const makeChoice = (opts: string[], txt: string | null): Choice => ({
        options: opts,
        text: txt,
        ...(isMany ? { many: true } : {}),
        ...(overGiven ? { over: overGiven } : {}),
      });

      while (
        this.#now().getTime() - startedAt < ANSWER_TIMEOUT_MS &&
        polls < MAX_ANSWER_POLLS
      ) {
        polls += 1;
        let press = null;
        const parsedCurrentScreen = normalizeScreenForAgent(agent, currentScreen);
        if (isMany) {
          press = agent.press(parsedCurrentScreen, makeChoice([...optionIds], answerText));
        } else if (answerText) {
          // Ovis agents expect options: [] with text for single-select free-text answers.
          press = agent.press(parsedCurrentScreen, makeChoice([], answerText));
          if (!press && optionIds.length > 0) {
            press = agent.press(parsedCurrentScreen, makeChoice([...optionIds], answerText));
          }
        } else if (optionIds.length > 0) {
          press = agent.press(parsedCurrentScreen, makeChoice([...optionIds], null));
        } else if (skip) {
          press = agent.press(parsedCurrentScreen, makeChoice([], null));
        }
        if (!press) break;

        const pressKey =
          "text" in press ? `t:${press.at}:${press.text}` : `k:${press.at}:${press.key}`;
        const elapsed = this.#now().getTime() - lastSentAt;
        if (
          didPress &&
          pressKey === lastPressKey &&
          ("text" in press || elapsed < ANSWER_DRAWN_MS)
        ) {
          await this.#sleep(ANSWER_LOOK_MS);
          try {
            currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
          } catch {
            return { ok: true };
          }
          continue;
        }

        lastPressKey = pressKey;
        didPress = true;

        if ("text" in press) {
          await this.#muxer.sendInput(tabId, { text: press.text }).catch((e) => {
            throw this.#mapMuxerError(e);
          });
        } else {
          await this.#sendKeySpec(tabId, press.key);
          if (press.shows) {
            // Two-stage inspection: pointer moved to reveal `under[id]` details; wait for user confirmation
            return { ok: true, shows: true };
          }
          if (press.last) {
            // Check `agent.asksMore(screen, label)` for follow-up confirmation prompts (e.g. OpenCode Reject reason)
            if (agent.asksMore && selectedLabel) {
              await this.#sleep(60);
              let nextScreen = "";
              try {
                nextScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
              } catch {
                nextScreen = "";
              }
              if (nextScreen) {
                let moreKey: string | null | undefined;
                try {
                  moreKey = agent.asksMore(normalizeScreenForAgent(agent, nextScreen), selectedLabel);
                } catch {
                  moreKey = undefined;
                }
                if (typeof moreKey === "string" && moreKey.trim().length > 0) {
                  await this.#sendKeySpec(tabId, moreKey);
                }
              }
            }
            return { ok: true };
          }
        }
        lastSentAt = this.#now().getTime();
        await this.#sleep(ANSWER_LOOK_MS);
        try {
          currentScreen = (await this.#muxer.getScreen(tabId, { ansi: true })).screen;
        } catch {
          return { ok: true };
        }
      }

      if (!didPress) {
        throw new ChatServiceError(
          409,
          "This dialog does not accept the requested answer or is no longer open.",
          { code: "question" },
        );
      }
      return { ok: true };
    }

    // Fallback when agent.press is unavailable
    if (answerText) {
      try {
        await this.#muxer.sendInput(tabId, { text: answerText, submit: true });
      } catch (error) {
        throw this.#mapMuxerError(error);
      }
      return { ok: true };
    }

    const firstOptionId = optionIds[0];
    if (!firstOptionId) return { ok: true };
    const norm = normalizeMuxerKey(firstOptionId);
    try {
      if (norm) {
        await this.#muxer.sendInput(tabId, { keys: [norm] });
      } else {
        await this.#muxer.sendInput(tabId, { text: firstOptionId, submit: true });
      }
    } catch (error) {
      throw this.#mapMuxerError(error);
    }
    return { ok: true };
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
    freshOwn = false,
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
        isUnsaid = agent.unsaid(normalizeScreenForAgent(agent, plainScreen)) !== null;
      } catch {
        isUnsaid = false;
      }
    }

    let parsedClaim: ParsedClaim = { kind: "none" };
    if (records.own) {
      const rawClaim = await records.own(running, [], freshOwn || undefined).catch(() => undefined);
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

    const screenObscured = Boolean(
      plainScreen &&
        ((agent.isUp &&
          (() => {
            try {
              return agent.isUp!(plainScreen) === true;
            } catch {
              return false;
            }
          })()) ||
          (agent.isBeside &&
            (() => {
              try {
                return agent.isBeside!(plainScreen) === true;
              } catch {
                return false;
              }
            })())),
    );

    const matchScreen = screenObscured ? "" : prepareScreenForMatch(agent, plainScreen);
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
