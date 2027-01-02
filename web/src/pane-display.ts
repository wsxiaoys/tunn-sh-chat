import type { PaneStatus, PaneSummary } from "../../src/types.ts";

export interface PaneDisplay {
  workspaceLabel: string;
  title: string;
  agentLabel: string | null;
  cwdLabel: string | null;
  sidebarSubtitle: string | null;
  headerMeta: string[];
}

export interface FormatPaneDisplayOptions {
  /** Visible cwd/section header label directly above this pane in the sidebar. */
  visibleCwdLabel?: string | null;
}

const OPAQUE_WORKSPACE_RE =
  /^(?:ovis-[0-9a-f-]{16,}|sp[0-9a-f]{16,}|[a-z0-9_-]*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/i;

const SHELL_PROMPT_RE =
  /^\[?[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(?::.*|\s+[~/].*)\]?$/;

function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function isOpaqueWorkspaceLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return true;
  return OPAQUE_WORKSPACE_RE.test(trimmed);
}

export function isShellPromptTitle(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return false;
  return SHELL_PROMPT_RE.test(trimmed);
}

export function shortAgentLabel(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "Claude Code") return "Claude";
  return trimmed;
}

export function paneStatusLabel(status: PaneStatus): string {
  switch (status) {
    case "working":
      return "Working";
    case "blocked":
      return "Waiting";
    case "error":
      return "Error";
    case "done":
      return "Done";
    case "idle":
      return "Idle";
  }
}

export function formatWorkspaceLabel(
  pane: Pick<PaneSummary, "workspace_label" | "cwd_label">,
): string {
  const ws = pane.workspace_label.trim();
  if (ws && !isOpaqueWorkspaceLabel(ws)) {
    return ws;
  }
  const cwd = pane.cwd_label.trim();
  return cwd || "Workspace";
}

export function formatPaneDisplay(
  pane: PaneSummary,
  options?: FormatPaneDisplayOptions,
): PaneDisplay {
  const workspaceLabel = formatWorkspaceLabel(pane);
  const rawTopic = pane.topic?.trim() ?? "";
  const rawTitle =
    rawTopic && !isShellPromptTitle(rawTopic) && !isOpaqueWorkspaceLabel(rawTopic)
      ? rawTopic
      : pane.title.trim();
  const rawCwd = pane.cwd_label.trim();
  const fullAgent = pane.agent?.name.trim() || null;
  const shortAgent = fullAgent ? shortAgentLabel(fullAgent) : null;
  const agentId = pane.agent?.id.trim() || null;

  const isAgentOnlyTitle =
    Boolean(rawTitle) &&
    (sameText(rawTitle, shortAgent) || sameText(rawTitle, fullAgent) || sameText(rawTitle, agentId));

  let title: string;
  if (!rawTitle || isShellPromptTitle(rawTitle) || isOpaqueWorkspaceLabel(rawTitle)) {
    title = rawCwd || shortAgent || pane.id;
  } else if (isAgentOnlyTitle && rawCwd) {
    title = rawCwd;
  } else {
    title = rawTitle;
  }

  const agentLabel =
    shortAgent && !sameText(title, shortAgent) && !sameText(title, fullAgent)
      ? shortAgent
      : null;

  const cwdLabel = rawCwd && !sameText(title, rawCwd) ? rawCwd : null;
  const sidebarCwdLabel =
    cwdLabel && !sameText(cwdLabel, options?.visibleCwdLabel) ? cwdLabel : null;

  const isUrgentStatus =
    pane.status === "working" || pane.status === "blocked" || pane.status === "error";

  const subtitleParts: string[] = [];
  if (agentLabel) {
    subtitleParts.push(agentLabel);
    if (isUrgentStatus) {
      subtitleParts.push(paneStatusLabel(pane.status));
    } else if (sidebarCwdLabel) {
      subtitleParts.push(sidebarCwdLabel);
    } else if (pane.status === "done") {
      subtitleParts.push(paneStatusLabel(pane.status));
    }
  } else {
    if (sidebarCwdLabel) subtitleParts.push(sidebarCwdLabel);
    if (isUrgentStatus || (subtitleParts.length === 0 && pane.status !== "idle")) {
      subtitleParts.push(paneStatusLabel(pane.status));
    }
  }

  const headerMeta: string[] = [];
  if (agentLabel) headerMeta.push(agentLabel);
  if (cwdLabel) headerMeta.push(cwdLabel);

  return {
    workspaceLabel,
    title,
    agentLabel,
    cwdLabel,
    sidebarSubtitle: subtitleParts.length > 0 ? subtitleParts.join(" · ") : null,
    headerMeta,
  };
}
