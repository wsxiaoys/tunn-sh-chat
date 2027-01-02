/*
 * Adapted from ovis-sh/ovis (MIT License, Copyright (c) 2026 devswha)
 * Upstream: https://github.com/ovis-sh/ovis
 * Path:     apps/web/client/chat/did.ts
 * Commit:   2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2
 */

import type { ChatEntry } from "../../src/types.ts";

export type ToolEntry = Extract<ChatEntry, { type: "tool" }>;
export type ToolKind = "edit" | "read" | "search" | "web" | "command" | "plan" | "ask" | "other";

/**
 * Unwrap an MCP tool name (`mcp__shop__read_order` -> `read_order`).
 * Agent-native tools are returned as-is.
 */
export const ownName = (name: string): string =>
  /^mcp__.+?__(.+)$/.exec(name)?.[1] ?? name.split("__").at(-1) ?? name;

/**
 * Extract the MCP server name (`mcp__linear__create_issue` -> `"linear"`),
 * stripping `claude_ai_` and `plugin_` prefixes; null for native agent tools.
 */
export const serverOf = (name: string): string | null =>
  /^mcp__(.+?)__/.exec(name)?.[1]!
    .replace(/^claude_ai_(?=.)/, "")
    .replace(/^plugin_(.+)$/, (_, own: string) => /^(.+)_\1$/.exec(own)?.[1] ?? own) ?? null;

/** Tools that delegate work to a subagent/helper (matched by full tool name). */
export const HELPS = /^(?:agent|task|subagent|spawn_agent|invoke_subagent|mcp__ovis__hand_on)$/i;

/** Tools that list a directory. */
export const LISTS = /^(?:ls|list(?:_dir|_directory|_files)?)$/i;

/** Tools that continue or poll an already-running command. */
export const GOES_ON =
  /stdin|^wait$|^process_|^(?:bash|task)_?output$|^command_status$|^send_command_input$/i;

/** Classify a tool by its name across Claude Code, Codex, OpenCode, Pi, and Antigravity. */
export function kindOf(name: string): ToolKind {
  const word = ownName(name).toLowerCase();
  if (/todo(?!_?read)|^update_(?:plan|steps)$|^task(?:create|update)$/.test(word)) return "plan";
  // Only native asking tools count as user questions (not MCP server tools named ask_question).
  if (
    /^(?:ask(?:_?user)?(?:_?question)?|question|clarify|request_(?:user_input|permissions)|exit_?plan_?mode)$/i.test(
      name,
    )
  ) {
    return "ask";
  }
  if (GOES_ON.test(word)) return "command";
  if (/edit|write|patch|replace|create_file/.test(word.replaceAll("dispatch", ""))) return "edit";
  if (/^kill|^tool_?search$/.test(word)) return "other";
  if (/bash|shell|exec|command|terminal|^run/.test(word)) return "command";
  if (/web|url|fetch/.test(word)) return "web";
  if (LISTS.test(word) || /grep|glob|search|find/.test(word)) return "search";
  return /read|view|^cat$|^open$/.test(word) ? "read" : "other";
}

export const isAskToolName = (name: string): boolean => kindOf(name) === "ask";
export const isPlanToolName = (name: string): boolean => kindOf(name) === "plan";
export const isHelperToolName = (name: string): boolean => HELPS.test(name);

const HAS_PATH_ROOT = /^(?:~?[\\/]|[A-Za-z]:[\\/])/;
const MCP_PATH_LOOKALIKE =
  /^(?:~?[\\/]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|(?:[\w.@+-]+[\\/])+[\w.@+-]+\.[A-Za-z\d]{1,8}|[\w.@-]+\.[A-Za-z\d]{1,8})(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)?$/;
const NATIVE_PATH_LOOKALIKE = /^(?:~?[\\/]|[A-Za-z]:[\\/]|\S*[\\/.]\S*)$/;

function looksLikePathForTool(raw: string, isMcp: boolean): boolean {
  const path = raw.trim();
  if (!path || path.length > 4_096 || path.includes("://")) return false;
  if (isMcp) {
    return MCP_PATH_LOOKALIKE.test(path) && !/\s/.test(path);
  }
  if (HAS_PATH_ROOT.test(path)) return true;
  return NATIVE_PATH_LOOKALIKE.test(path);
}

/**
 * Extract file paths touched by a read/edit/list tool from its summary or tool_detail.path.
 * Returns `[]` for search/command tools or prose summaries.
 */
export function pathsOf(tool: Pick<ToolEntry, "name" | "summary" | "tool_detail">): string[] {
  const kind = kindOf(tool.name);
  const rawSummary = tool.summary.trim() || tool.tool_detail?.path?.trim() || "";
  if (
    !rawSummary ||
    rawSummary === tool.name ||
    (kind !== "edit" && kind !== "read" && !LISTS.test(ownName(tool.name)))
  ) {
    return [];
  }
  const isMcp = serverOf(tool.name) !== null;
  const all = /patch|^edit$/i.test(ownName(tool.name))
    ? rawSummary.split(", ").map((s) => s.trim()).filter(Boolean)
    : [rawSummary];
  return all.length > 0 && all.every((p) => looksLikePathForTool(p, isMcp)) ? all : [];
}

/** Effective work kind: MCP tools without file paths are reported under `"other"`. */
export const workOf = (tool: Pick<ToolEntry, "name" | "summary" | "tool_detail">): ToolKind =>
  serverOf(tool.name) !== null && pathsOf(tool).length === 0 ? "other" : kindOf(tool.name);

export interface DidSummary {
  edited: number;
  read: number;
  searched: number;
  looked: number;
  ran: number;
  asked: boolean;
  planned: boolean;
  helped: number;
  others: [string, number][];
}

/**
 * Count distinct files among paths, collapsing `./a.ts` with `a.ts` and
 * collapsing a relative `a.ts` that is the suffix of an absolute `/repo/a.ts`.
 */
export function filesIn(paths: readonly string[]): number {
  const normalized = [...new Set(paths.map((p) => p.replace(/^\.[\\/]/, "")))];
  const isWhole = (p: string): boolean => /^(?:~?[\\/]|[A-Za-z]:)/.test(p);
  return normalized.filter(
    (p) =>
      isWhole(p) ||
      !normalized.some((other) => isWhole(other) && (other.endsWith(`/${p}`) || other.endsWith(`\\${p}`))),
  ).length;
}

/**
 * Summarize completed/attempted tool calls into human counts:
 * - Deduplicates repeated reads/edits of the same file (only counting `ok === true`).
 * - Collapses `write_stdin` / `wait` / `command_status` continuations into a single command.
 * - Groups MCP tools by server name and helper delegations under `helped`.
 */
export function didOf(tools: readonly ToolEntry[]): DidSummary {
  const files = { edit: [] as string[], read: [] as string[] };
  const many = { search: 0, web: 0, command: 0, plan: 0, ask: 0 };
  const others = new Map<string, number>();
  let waited = false;
  let helped = 0;

  for (const tool of tools) {
    const kind = workOf(tool);
    const paths = pathsOf(tool);
    const own = ownName(tool.name);
    if (kind === "command" && GOES_ON.test(own)) {
      waited = true;
    } else if ((kind === "edit" || kind === "read") && paths.length > 0) {
      if (tool.ok === true) {
        files[kind].push(...paths);
      }
    } else if (HELPS.test(tool.name)) {
      helped += 1;
    } else if (kind === "edit" || kind === "read" || kind === "other") {
      const label = serverOf(tool.name) ?? /^browser(?=_)/.exec(own)?.[0] ?? own;
      others.set(label, (others.get(label) ?? 0) + 1);
    } else {
      many[kind] += 1;
    }
  }

  return {
    edited: filesIn(files.edit),
    read: filesIn(files.read),
    searched: many.search,
    looked: many.web,
    ran: many.command || Number(waited),
    asked: many.ask > 0,
    planned: many.plan > 0,
    helped,
    others: [...others],
  };
}
