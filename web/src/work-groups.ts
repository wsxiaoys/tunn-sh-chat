import type { ChatEntry, PaneStatus } from "../../src/types.ts";

export type WorkItemEntry = Extract<ChatEntry, { type: "thinking" | "tool" | "files" | "text" }>;

export function isGroupableUpdateEntry(
  entry: ChatEntry,
): entry is Extract<ChatEntry, { type: "text" }> {
  return (
    entry.type === "text" &&
    entry.update === true &&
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
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

export function formatTokens(tokens: number): string {
  if (tokens < 1_000) return `${tokens}`;
  if (tokens < 10_000) {
    const k = tokens / 1_000;
    const rounded = Math.round(k * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}k`;
  }
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  const m = Math.round((tokens / 1_000_000) * 10) / 10;
  return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
}

export function formatBytes(bytes: number): string {
  const n = Math.max(0, Math.round(bytes));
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
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const cleaned = raw
      .replace(/^\s*(?:#{1,6}\s+|[-*+•]\s+|\d+\.\s+|>\s+)+/, "")
      .replace(/[*_`]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length > 0) {
      return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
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

  const flushPending = (nextEntry: ChatEntry | null) => {
    if (pending.length === 0) return;

    const hasCoreWork = pending.some((e) => e.type !== "text");
    if (!hasCoreWork) {
      for (const item of pending) {
        blocks.push({ kind: "entry", key: item.id, entry: item });
      }
      pending = [];
      return;
    }

    const hasPendingTool = pending.some((e) => e.type === "tool" && e.ok === null);
    const isTrailingActive =
      nextEntry === null && (paneStatus === "working" || hasPendingTool);
    const followedByAssistantText = nextEntry?.type === "text";

    const trailingUpdates: Extract<ChatEntry, { type: "text" }>[] = [];
    if (!isTrailingActive && !followedByAssistantText) {
      while (pending.length > 0 && pending.at(-1)!.type === "text") {
        trailingUpdates.unshift(pending.pop() as Extract<ChatEntry, { type: "text" }>);
      }
    }

    if (pending.length > 0) {
      blocks.push({
        kind: "work",
        key: `work-${pending[0]!.id}`,
        entries: pending,
        active: false,
      });
    }
    for (const item of trailingUpdates) {
      blocks.push({ kind: "entry", key: item.id, entry: item });
    }
    pending = [];
  };

  for (const entry of entries) {
    if (entry.type === "thinking" || entry.type === "tool") {
      pending.push(entry);
    } else if (entry.type === "files" && pending.length > 0) {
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

type ToolCategory = "read" | "search" | "edit" | "command" | "agent" | "other";

function categorizeTool(name: string): ToolCategory {
  const n = name.toLowerCase();
  if (/^(?:read|read_file|view|view_file|cat|open)$/.test(n)) return "read";
  if (/^(?:grep|glob|find|search|ls|list|list_dir|find_by_name|grep_search|websearch|webfetch|search_web)$/.test(n)) {
    return "search";
  }
  if (/^(?:edit|write|multiedit|patch|apply_patch|notebookedit|edit_file|write_file|write_to_file|replace_file_content)$/.test(n)) {
    return "edit";
  }
  if (/^(?:bash|shell|exec|command|shell_command|run_command|terminal)$/.test(n)) return "command";
  if (/^(?:agent|task|subagent|spawn_agent|invoke_subagent)$/.test(n)) return "agent";
  return "other";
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

  // Duration calculation from entry timestamps
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  for (const entry of entries) {
    if (entry.at !== null) {
      if (firstAt === null || entry.at < firstAt) firstAt = entry.at;
      if (lastAt === null || entry.at > lastAt) lastAt = entry.at;
    }
  }
  let durationSec: number | null = null;
  if (firstAt !== null) {
    if (active) {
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

  const counts: Record<ToolCategory, number> = {
    read: 0,
    search: 0,
    edit: 0,
    command: 0,
    agent: 0,
    other: 0,
  };
  for (const tool of tools) {
    counts[categorizeTool(tool.name)]++;
  }

  const clauses: string[] = [];
  if (counts.read > 0) clauses.push(`read ${plural(counts.read, "file")}`);
  if (counts.search > 0) clauses.push(`searched ${plural(counts.search, "time")}`);
  if (counts.edit > 0) clauses.push(`edited ${plural(counts.edit, "file")}`);
  if (counts.command > 0) clauses.push(`ran ${plural(counts.command, "command")}`);
  if (counts.agent > 0) clauses.push(`spawned ${plural(counts.agent, "subagent")}`);
  if (counts.other > 0) clauses.push(plural(counts.other, "tool call"));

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
  const count = Math.max(0, Math.floor(visibleCount));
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
