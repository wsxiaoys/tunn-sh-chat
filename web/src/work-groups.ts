/*
 * Tool action classification, turn-boundary helpers, and key-stability semantics
 * incorporate MIT-licensed algorithms adapted from ovis-sh/ovis (Copyright (c) 2026 devswha)
 * Upstream: https://github.com/ovis-sh/ovis
 * Paths:    apps/web/client/chat/did.ts, apps/web/client/chat/rows.ts, apps/web/client/chat/turns.ts
 * Commit:   2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2
 */

import type { ChatEntry, PaneStatus } from "../../src/types.ts";
import { didOf } from "./ovis-did.ts";

export {
  didOf,
  filesIn,
  GOES_ON,
  HELPS,
  isAskToolName,
  isHelperToolName,
  isPlanToolName,
  kindOf,
  LISTS,
  ownName,
  pathsOf,
  serverOf,
  workOf,
  type DidSummary,
  type ToolEntry,
  type ToolKind,
} from "./ovis-did.ts";
export {
  blockContainsEntryId,
  classifyTurnEntries,
  isAsideNote,
  isAskEntry,
  isCutBetween,
  isCutNote,
  isDoneEntry,
  isOverEntry,
  isPersonsEntry,
  isTurnStarterNote,
  stabilizeWorkBlockKeys,
  TURN_SILENT_CUTOFF_MS,
  type KeyedWorkBlockLike,
  type TurnBoundaryRole,
} from "./ovis-turns.ts";

export type WorkItemEntry = Extract<ChatEntry, { type: "thinking" | "tool" | "files" | "text" }>;

export function isGroupableUpdateEntry(
  entry: ChatEntry,
): entry is Extract<ChatEntry, { type: "text" }> {
  return (
    entry.type === "text" &&
    entry.update === true &&
    !entry.ends &&
    !entry.hands &&
    !entry.asks &&
    !(typeof entry.pictures === "number" && entry.pictures > 0)
  );
}

export type TimelineBlock =
  | { kind: "entry"; key: string; entry: ChatEntry }
  | { kind: "work"; key: string; entries: WorkItemEntry[]; active: boolean };

export interface WorkGroupSummary {
  isSingleThought: boolean;
  label: string;
  preview?: string;
  durationSec: number | null;
  hasError: boolean;
  toolCount: number;
  thoughtCount: number;
}

const USER_CLAMP_LINES = 12;
const USER_CLAMP_CHARS = 900;
const THINKING_CLAMP_LINES = 16;
const THINKING_CLAMP_CHARS = 1_400;

export function shouldClampUserText(text: string): boolean {
  if (text.length > USER_CLAMP_CHARS) return true;
  return text.split(/\r?\n/).length > USER_CLAMP_LINES;
}

export function shouldClampThinkingText(text: string): boolean {
  if (text.length > THINKING_CLAMP_CHARS) return true;
  return text.split(/\r?\n/).length > THINKING_CLAMP_LINES;
}

export function formatDuration(seconds: number): string {
  const s = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds)) : 0;
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

export function formatTokens(tokens: number): string {
  const safe = Number.isFinite(tokens) ? Math.max(0, tokens) : 0;
  if (safe < 1_000) return `${Math.round(safe)}`;
  if (safe < 10_000) {
    const k = safe / 1_000;
    const rounded = Math.round(k * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}k`;
  }
  if (safe < 1_000_000) return `${Math.round(safe / 1_000)}k`;
  const m = Math.round((safe / 1_000_000) * 10) / 10;
  return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
}

export function formatBytes(bytes: number): string {
  const n = Number.isFinite(bytes) ? Math.max(0, Math.round(bytes)) : 0;
  if (n < 1_024) return `${n} B`;
  const kb = n / 1_024;
  if (Math.round(kb) < 1_024) {
    if (kb < 10) {
      const rounded = Math.round(kb * 10) / 10;
      return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} KB`;
    }
    return `${Math.round(kb)} KB`;
  }
  const mb = n / (1_024 * 1_024);
  if (Math.round(mb * 10) / 10 < 1_024) {
    const rounded = Math.round(mb * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} MB`;
  }
  const gb = n / (1_024 * 1_024 * 1_024);
  const rounded = Math.round(gb * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} GB`;
}

export function extractThoughtPreview(text: string, maxChars = 110): string {
  const limit = Number.isFinite(maxChars) ? Math.max(2, Math.floor(maxChars)) : 110;
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const cleaned = raw
      .replace(/^\s*(?:#{1,6}\s+|[-*+•]\s+|\d+\.\s+|>\s+)+/, "")
      .replace(/[*_`]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length > 0) {
      return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
    }
  }
  return "";
}

export function groupTimelineEntries(
  entries: readonly ChatEntry[],
  paneStatus: PaneStatus,
): TimelineBlock[] {
  const blocks: TimelineBlock[] = [];
  let pending: WorkItemEntry[] = [];
  let pendingHasCoreWork = false;

  const flushPending = (nextEntry: ChatEntry | null) => {
    if (pending.length === 0) return;

    if (!pendingHasCoreWork) {
      for (const item of pending) {
        blocks.push({ kind: "entry", key: item.id, entry: item });
      }
      pending = [];
      pendingHasCoreWork = false;
      return;
    }

    const hasPendingTool = pending.some((e) => e.type === "tool" && e.ok === null);
    const isTrailingActive =
      nextEntry === null && (paneStatus === "working" || hasPendingTool);
    const followedByAssistantText = nextEntry?.type === "text";

    // When a turn ends or is interrupted (stop/cut/session/user) without a final non-update
    // assistant text, keep the last progress update visible outside the folded WorkGroup
    // (mirroring Ovis turns.ts behavior where the last word stays in sight).
    let trailingUpdate: Extract<ChatEntry, { type: "text" }> | null = null;
    if (!isTrailingActive && !followedByAssistantText && pending.at(-1)?.type === "text") {
      trailingUpdate = pending.pop() as Extract<ChatEntry, { type: "text" }>;
    }

    if (pending.length > 0) {
      blocks.push({
        kind: "work",
        key: `work-${pending[0]!.id}`,
        entries: pending,
        active: false,
      });
    }
    if (trailingUpdate !== null) {
      blocks.push({ kind: "entry", key: trailingUpdate.id, entry: trailingUpdate });
    }
    pending = [];
    pendingHasCoreWork = false;
  };

  for (const entry of entries) {
    if (entry.type === "thinking" || entry.type === "tool") {
      pending.push(entry);
      pendingHasCoreWork = true;
    } else if (entry.type === "files" && pendingHasCoreWork) {
      pending.push(entry);
    } else if (isGroupableUpdateEntry(entry)) {
      pending.push(entry);
    } else {
      flushPending(entry);
      blocks.push({ kind: "entry", key: entry.id, entry });
    }
  }
  flushPending(null);

  const last = blocks.at(-1);
  if (last && last.kind === "work") {
    const hasPendingTool = last.entries.some((e) => e.type === "tool" && e.ok === null);
    if (paneStatus === "working" || hasPendingTool) {
      last.active = true;
    }
  }

  return blocks;
}

function plural(n: number, singular: string, pluralWord = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralWord}`;
}

export function summarizeWorkGroup(
  entries: readonly WorkItemEntry[],
  active: boolean,
  nowMs = Date.now(),
): WorkGroupSummary {
  const tools = entries.filter((e): e is Extract<WorkItemEntry, { type: "tool" }> => e.type === "tool");
  const thoughts = entries.filter((e): e is Extract<WorkItemEntry, { type: "thinking" }> => e.type === "thinking");
  const updates = entries.filter((e): e is Extract<WorkItemEntry, { type: "text" }> => e.type === "text");
  const filesEntries = entries.filter((e): e is Extract<WorkItemEntry, { type: "files" }> => e.type === "files");
  const hasError = tools.some((t) => t.ok === false);
  const isSingleThought = entries.length === 1 && thoughts.length === 1;
  const updatePreview = extractThoughtPreview(updates.at(-1)?.text ?? "");

  // Duration calculation from finite entry timestamps (Ovis rows.ts guards against non-finite clocks)
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  for (const entry of entries) {
    if (entry.at !== null && Number.isFinite(entry.at)) {
      if (firstAt === null || entry.at < firstAt) firstAt = entry.at;
      if (lastAt === null || entry.at > lastAt) lastAt = entry.at;
    }
  }
  let durationSec: number | null = null;
  if (firstAt !== null) {
    if (active && Number.isFinite(nowMs)) {
      durationSec = Math.max(0, Math.round((nowMs - firstAt) / 1_000));
    } else if (lastAt !== null && lastAt > firstAt) {
      durationSec = Math.max(1, Math.round((lastAt - firstAt) / 1_000));
    }
  }

  if (active) {
    const runningTool = [...tools].reverse().find((t) => t.ok === null);
    if (runningTool) {
      const detail = runningTool.summary ? ` · ${runningTool.summary}` : "";
      const raw = `Running ${runningTool.name}${detail}`;
      const label = raw.length > 96 ? `${raw.slice(0, 95)}…` : raw;
      return {
        isSingleThought: false,
        label,
        durationSec,
        hasError,
        toolCount: tools.length,
        thoughtCount: thoughts.length,
      };
    }
    const lastEntry = entries.at(-1);
    const base = lastEntry?.type === "thinking" ? "Thinking…" : "Working…";
    const label = tools.length > 0 ? `${base} · ${plural(tools.length, "tool call")}` : base;
    return {
      isSingleThought: false,
      label,
      ...(updatePreview ? { preview: updatePreview } : {}),
      durationSec,
      hasError,
      toolCount: tools.length,
      thoughtCount: thoughts.length,
    };
  }

  if (isSingleThought) {
    const preview = extractThoughtPreview(thoughts[0]!.text);
    return {
      isSingleThought: true,
      label: "Thought",
      ...(preview ? { preview } : {}),
      durationSec,
      hasError: false,
      toolCount: 0,
      thoughtCount: 1,
    };
  }

  if (tools.length === 0) {
    const preview = extractThoughtPreview(thoughts[0]?.text ?? "") || updatePreview;
    const label =
      thoughts.length > 1
        ? `Thought (${thoughts.length} steps)`
        : thoughts.length === 1
          ? "Thought"
          : filesEntries.length > 0
            ? "Edited files"
            : "Worked";
    return {
      isSingleThought: false,
      label,
      ...(preview ? { preview } : {}),
      durationSec,
      hasError: false,
      toolCount: 0,
      thoughtCount: thoughts.length,
    };
  }

  const did = didOf(tools);
  const searchCount = did.searched + did.looked;
  const otherCount = did.others.reduce((sum, [, count]) => sum + count, 0);

  const clauses: string[] = [];
  if (did.read > 0) clauses.push(`read ${plural(did.read, "file")}`);
  if (searchCount > 0) clauses.push(`searched ${plural(searchCount, "time")}`);
  if (did.edited > 0) clauses.push(`edited ${plural(did.edited, "file")}`);
  if (did.ran > 0) clauses.push(`ran ${plural(did.ran, "command")}`);
  if (did.helped > 0) clauses.push(`spawned ${plural(did.helped, "subagent")}`);
  if (otherCount > 0) clauses.push(plural(otherCount, "tool call"));

  let workDesc: string;
  if (clauses.length === 0 || clauses.length > 3) {
    workDesc = plural(tools.length, "tool call");
  } else {
    const joined = clauses.join(", ");
    workDesc = joined.charAt(0).toUpperCase() + joined.slice(1);
  }

  const label = thoughts.length > 0 ? `Thought · ${workDesc}` : workDesc;

  return {
    isSingleThought: false,
    label,
    ...(updatePreview ? { preview: updatePreview } : {}),
    durationSec,
    hasError,
    toolCount: tools.length,
    thoughtCount: thoughts.length,
  };
}

export const TIMELINE_WINDOW_SIZE = 40;

export interface WindowedTimelineBlocks {
  visible: TimelineBlock[];
  hiddenCount: number;
}

export function windowTimelineBlocks(
  blocks: readonly TimelineBlock[],
  visibleCount = TIMELINE_WINDOW_SIZE,
): WindowedTimelineBlocks {
  if (blocks.length === 0) {
    return { visible: [], hiddenCount: 0 };
  }
  let count: number;
  if (!Number.isFinite(visibleCount)) {
    count = visibleCount > 0 ? blocks.length : TIMELINE_WINDOW_SIZE;
  } else {
    // Always preserve at least the latest block so the latest turn is never dropped.
    count = Math.max(1, Math.floor(visibleCount));
  }
  if (blocks.length <= count) {
    return { visible: [...blocks], hiddenCount: 0 };
  }
  const hiddenCount = blocks.length - count;
  return {
    visible: blocks.slice(hiddenCount),
    hiddenCount,
  };
}

const HOME_PREFIX_RE = /^(?:\/home\/[^/]+|\/Users\/[^/]+)(\/.*)?$/;

export function formatDisplayPath(rawPath: string, cwd?: string | null): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";

  const cleanCwd = cwd?.trim().replace(/\/+$/, "") ?? "";
  if (cleanCwd) {
    if (trimmed === cleanCwd) return ".";
    const prefix = `${cleanCwd}/`;
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length);
    }
  }

  const homeMatch = HOME_PREFIX_RE.exec(trimmed);
  if (homeMatch) {
    const rest = homeMatch[1] ?? "";
    const homeShort = rest ? `~${rest}` : "~";
    if (homeShort.length > 56) {
      const segs = rest.split("/").filter(Boolean);
      if (segs.length > 3) {
        return `~/…/${segs.slice(-2).join("/")}`;
      }
    }
    return homeShort;
  }

  if (trimmed.startsWith("/") && trimmed.length > 48) {
    const segs = trimmed.split("/").filter(Boolean);
    if (segs.length > 2) {
      return `…/${segs.slice(-2).join("/")}`;
    }
  }

  return trimmed;
}

export function formatToolSummary(
  summary: string,
  detailPath?: string | null,
  cwd?: string | null,
): string {
  const raw = summary.trim();
  if (!raw) {
    return detailPath ? formatDisplayPath(detailPath, cwd) : "";
  }
  if (detailPath && raw === detailPath.trim()) {
    return formatDisplayPath(raw, cwd);
  }
  if ((raw.startsWith("/") || raw.startsWith("~/")) && !/\s/.test(raw)) {
    return formatDisplayPath(raw, cwd);
  }
  return raw;
}
