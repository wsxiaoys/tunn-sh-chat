import type {
  CreatePaneRequest,
  HarnessInfo,
  PanesResponse,
  PaneStatus,
  PaneSummary,
} from "../../src/types.ts";
import type { BoundedLruCache } from "./pane-cache.ts";
import type { PendingMessage } from "./pending-messages.ts";

export interface RecentDirectoryOption {
  cwd: string;
  label: string;
}

export interface WorkspaceNewTabTarget {
  workspace: string;
  workspaceLabel: string;
  cwd?: string;
  referencePane: PaneSummary | null;
}

export type PostCloseNavigationDecision =
  | { action: "keep" }
  | { action: "select"; paneId: string }
  | { action: "clear" };

const HARNESS_ALIASES: Readonly<Record<string, readonly string[]>> = {
  agy: ["antigravity", "agy"],
  antigravity: ["antigravity", "agy"],
  claude: ["claude", "claude-code"],
  "claude-code": ["claude", "claude-code"],
  codex: ["codex"],
};

function stripTrailingSlashes(path: string): string {
  if (/^\/+$/.test(path)) return "/";
  return path.replace(/\/+$/, "");
}

export function canManageDesktopTabs(params: {
  embed: boolean;
  panesState: PanesResponse | null;
  unsupported: boolean;
}): boolean {
  return (
    !params.embed &&
    Boolean(params.panesState?.sock_connected) &&
    params.panesState?.can_manage_tabs === true &&
    !params.unsupported
  );
}

/**
 * Formats an absolute directory path with a leading `~` when it falls inside `home`.
 */
export function formatTildePath(cwd: string, home?: string | null): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  const normHome = home?.trim() ? stripTrailingSlashes(home.trim()) : "";
  if (normHome && normHome !== "/") {
    const normCwd = stripTrailingSlashes(trimmed);
    if (normCwd === normHome) return "~";
    if (normCwd.startsWith(`${normHome}/`)) {
      return `~${normCwd.slice(normHome.length)}`;
    }
  }
  return trimmed;
}

/**
 * Expands a leading `~` or `~/` using the daemon-reported `home` directory.
 */
export function expandTildePath(input: string, home?: string | null): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  const normHome = home?.trim() ? stripTrailingSlashes(home.trim()) : "";
  if (!normHome) return trimmed;
  if (trimmed === "~") return normHome;
  if (trimmed.startsWith("~/")) {
    const rest = trimmed.slice(2);
    return normHome === "/" ? `/${rest}` : `${normHome}/${rest}`;
  }
  return trimmed;
}

/**
 * Deduplicates recent working directories from open panes, putting the active pane's
 * directory first when present and formatting labels with `~`.
 */
export function collectRecentDirectories(
  panes: readonly PaneSummary[],
  home?: string | null,
  activePaneId?: string | null,
  limit = 6,
): RecentDirectoryOption[] {
  const ordered: PaneSummary[] = [];
  if (activePaneId) {
    const active = panes.find((p) => p.id === activePaneId);
    if (active) ordered.push(active);
  }
  for (const pane of panes) {
    if (pane.id !== activePaneId) ordered.push(pane);
  }

  if (limit <= 0) return [];
  const seen = new Set<string>();
  const result: RecentDirectoryOption[] = [];
  for (const pane of ordered) {
    const raw = pane.cwd.trim();
    if (!raw) continue;
    const key = stripTrailingSlashes(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      cwd: key,
      label: formatTildePath(key, home),
    });
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * Selects the default harness for the New Tab modal: matches the active pane's
 * agent if installed, otherwise falls back to the first installed harness or ""
 * when no coding agent harnesses are available.
 */
export function resolveDefaultHarnessId(
  harnesses: readonly HarnessInfo[],
  activePane: PaneSummary | null,
): string {
  if (harnesses.length === 0) return "";
  const agentId = activePane?.agent?.id?.trim().toLowerCase() ?? "";
  const agentName = activePane?.agent?.name?.trim().toLowerCase() ?? "";

  if (agentId) {
    const exact = harnesses.find((h) => h.id.trim().toLowerCase() === agentId);
    if (exact) return exact.id;

    const aliases = HARNESS_ALIASES[agentId];
    if (aliases) {
      const aliased = harnesses.find((h) => aliases.includes(h.id.trim().toLowerCase()));
      if (aliased) return aliased.id;
    }
  }

  if (agentName) {
    const byLabel = harnesses.find((h) => h.label.trim().toLowerCase() === agentName);
    if (byLabel) return byLabel.id;
  }

  return harnesses[0]!.id;
}

/**
 * Keeps the selected harness valid when the detected harness list changes.
 * Preserves `currentHarness` if it is still present in `harnesses`, otherwise
 * falls back to `resolveDefaultHarnessId(harnesses, referencePane)` (or "" when
 * no coding agent harnesses are available).
 */
export function resolveSelectedHarnessId(
  currentHarness: string,
  harnesses: readonly HarnessInfo[],
  referencePane: PaneSummary | null,
): string {
  const trimmed = currentHarness.trim();
  if (trimmed && harnesses.some((h) => h.id === trimmed)) {
    return trimmed;
  }
  return resolveDefaultHarnessId(harnesses, referencePane);
}

/**
 * Resolves the target workspace and representative reference pane when opening the
 * New Tab modal from a specific sidebar workspace group header.
 */
export function resolveWorkspaceNewTabTarget(
  groupName: string,
  groupPanes: readonly PaneSummary[],
  activePaneId: string | null,
): WorkspaceNewTabTarget {
  const activeInGroup = activePaneId
    ? groupPanes.find((p) => p.id === activePaneId) ?? null
    : null;
  const referencePane =
    activeInGroup ??
    groupPanes.find((p) => p.workspace.trim() && p.cwd.trim()) ??
    groupPanes.find((p) => p.workspace.trim() || p.cwd.trim()) ??
    groupPanes[0] ??
    null;
  const workspace =
    referencePane?.workspace?.trim() ||
    groupPanes.find((p) => p.workspace.trim())?.workspace.trim() ||
    "";
  const workspaceLabel =
    groupName.trim() || referencePane?.workspace_label?.trim() || "";
  return {
    workspace,
    workspaceLabel,
    referencePane,
  };
}

/**
 * Resolves the target workspace and directory when opening the New Tab modal
 * from a sidebar `cwd` folder group header, preserving both parent workspace
 * and folder directory.
 */
export function resolveFolderNewTabTarget(params: {
  workspaceId?: string;
  workspaceLabel?: string;
  folderCwd: string;
  folderLabel: string;
  folderPanes: readonly PaneSummary[];
  activePaneId: string | null;
}): WorkspaceNewTabTarget {
  const activeInFolder = params.activePaneId
    ? params.folderPanes.find((p) => p.id === params.activePaneId) ?? null
    : null;
  const referencePane =
    activeInFolder ??
    params.folderPanes.find((p) => p.workspace.trim() && p.cwd.trim()) ??
    params.folderPanes.find((p) => p.workspace.trim() || p.cwd.trim()) ??
    params.folderPanes[0] ??
    null;

  const workspace =
    params.workspaceId?.trim() ||
    referencePane?.workspace?.trim() ||
    params.folderPanes.find((p) => p.workspace.trim())?.workspace.trim() ||
    "";
  const cwd = params.folderCwd.trim() || referencePane?.cwd?.trim() || "";

  const wsLabel = params.workspaceLabel?.trim() || "";
  const fLabel = params.folderLabel.trim();
  let workspaceLabel = "";
  if (wsLabel && fLabel && wsLabel.toLowerCase() !== fLabel.toLowerCase()) {
    workspaceLabel = `${wsLabel} · ${fLabel}`;
  } else {
    workspaceLabel = fLabel || wsLabel || referencePane?.workspace_label?.trim() || "";
  }

  return {
    workspace,
    workspaceLabel,
    ...(cwd ? { cwd } : {}),
    referencePane,
  };
}

/**
 * Builds the `POST /api/panes` request payload for `NewPaneModal`, honoring an
 * optional explicit `workspaceInput` override first, then `targetWorkspace`
 * when launched from a workspace or folder group header, then `referencePane.workspace`.
 */
export function buildCreatePaneRequest(params: {
  cwdInput: string;
  home?: string;
  harness: string;
  prompt: string;
  activePane: PaneSummary | null;
  targetWorkspace?: WorkspaceNewTabTarget | null;
  workspaceInput?: string;
}): CreatePaneRequest {
  const referencePane = params.targetWorkspace?.referencePane ?? params.activePane;
  const cleanCwd =
    expandTildePath(params.cwdInput, params.home) ||
    expandTildePath(params.targetWorkspace?.cwd ?? "", params.home);
  const cleanHarness = params.harness.trim();
  const cleanPrompt = cleanHarness ? params.prompt.trim() : "";
  const explicitWorkspace = params.workspaceInput?.trim() ?? "";
  const workspace =
    explicitWorkspace ||
    params.targetWorkspace?.workspace?.trim() ||
    referencePane?.workspace?.trim() ||
    "";

  return {
    ...(cleanCwd ? { cwd: cleanCwd } : {}),
    ...(workspace ? { workspace } : {}),
    ...(cleanHarness ? { harness: cleanHarness } : {}),
    ...(cleanPrompt ? { prompt: cleanPrompt } : {}),
  };
}

export interface CloseConfirmCopy {
  prompt: string;
  confirmLabel: string;
}

/**
 * Every sidebar tab requires inline two-step confirmation before closing
 * to prevent accidental one-click muxer tab termination.
 */
export function requiresCloseConfirmation(_status: PaneStatus): boolean {
  return true;
}

/**
 * Returns status-accurate inline confirmation copy for `.pane-close-confirm`.
 */
export function formatCloseConfirmCopy(status: PaneStatus): CloseConfirmCopy {
  if (status === "blocked") {
    return {
      prompt: "Waiting for input — close tab?",
      confirmLabel: "Close anyway",
    };
  }
  if (status === "working") {
    return {
      prompt: "Agent is working — close tab?",
      confirmLabel: "Close anyway",
    };
  }
  return {
    prompt: "Close this tab?",
    confirmLabel: "Close",
  };
}

/**
 * Resolves which pane to navigate to after closing `closedPaneId`.
 */
export function resolvePostCloseTarget(params: {
  closedPaneId: string;
  activePaneId: string | null;
  fallbackId?: string | null;
  previousOrderedIds: readonly string[];
  nextPanes: readonly PaneSummary[];
}): PostCloseNavigationDecision {
  const { closedPaneId, activePaneId, fallbackId, previousOrderedIds, nextPanes } = params;
  if (activePaneId !== closedPaneId) {
    return { action: "keep" };
  }

  const remaining = nextPanes.filter((p) => p.id !== closedPaneId);
  if (remaining.length === 0) {
    return { action: "clear" };
  }

  const remainingById = new Set(remaining.map((p) => p.id));
  const cleanFallback = fallbackId?.trim() ?? "";
  if (cleanFallback && remainingById.has(cleanFallback)) {
    return { action: "select", paneId: cleanFallback };
  }

  const prevIdx = previousOrderedIds.indexOf(closedPaneId);
  if (prevIdx >= 0) {
    for (let i = prevIdx + 1; i < previousOrderedIds.length; i++) {
      const candidate = previousOrderedIds[i]!;
      if (remainingById.has(candidate)) {
        return { action: "select", paneId: candidate };
      }
    }
    for (let i = prevIdx - 1; i >= 0; i--) {
      const candidate = previousOrderedIds[i]!;
      if (remainingById.has(candidate)) {
        return { action: "select", paneId: candidate };
      }
    }
  }

  const preferred = remaining.find((p) => p.active) ?? remaining[0]!;
  return { action: "select", paneId: preferred.id };
}

/**
 * Resolves the target pane ID after creating a tab. When a muxer such as zellij
 * returns an empty `id`, picks the newly appeared pane by diffing against `previousPaneIds`.
 */
export function resolveNewPaneId(params: {
  createdId: string;
  previousPaneIds: ReadonlySet<string>;
  nextPanes: readonly PaneSummary[];
}): string | null {
  const direct = params.createdId.trim();
  if (direct) return direct;
  const appeared = params.nextPanes.filter((p) => !params.previousPaneIds.has(p.id));
  if (appeared.length === 0) return null;
  const activeAppeared = appeared.find((p) => p.active);
  return (activeAppeared ?? appeared[0]!).id;
}

export interface PurgePaneStateTargets {
  draftsMemory: Map<string, string>;
  storage?: Pick<Storage, "removeItem"> | null;
  draftStoragePrefix: string;
  chatCache: Pick<BoundedLruCache<string, unknown>, "delete">;
  commandsCache: Pick<BoundedLruCache<string, unknown>, "keys" | "delete">;
  modelsCache: Pick<BoundedLruCache<string, unknown>, "keys" | "delete">;
  clearAttachments?: ((paneId: string) => void) | null;
}

/**
 * Purges imperative client-side caches, attachments, and persisted draft storage for a closed pane.
 */
export function purgePaneImperativeState(
  paneId: string,
  targets: PurgePaneStateTargets,
): void {
  targets.draftsMemory.delete(paneId);
  try {
    targets.storage?.removeItem(`${targets.draftStoragePrefix}${paneId}`);
  } catch {
    // ignore storage errors
  }
  targets.chatCache.delete(paneId);

  const metaPrefix = `${paneId}:`;
  for (const key of [...targets.commandsCache.keys()]) {
    if (key.startsWith(metaPrefix)) {
      targets.commandsCache.delete(key);
    }
  }
  for (const key of [...targets.modelsCache.keys()]) {
    if (key.startsWith(metaPrefix)) {
      targets.modelsCache.delete(key);
    }
  }
  targets.clearAttachments?.(paneId);
}

/**
 * Returns true when an SSE 404 error corresponds to the pane currently being
 * intentionally closed by the user, preventing a transient error flash before navigation.
 */
export function shouldIgnorePaneSseError(params: {
  status?: number;
  paneId: string;
  closingPaneId: string | null;
}): boolean {
  return params.status === 404 && params.closingPaneId === params.paneId;
}

export function filterOutPanePendingMessages(
  messages: readonly PendingMessage[],
  paneId: string,
): PendingMessage[] {
  let changed = false;
  const next = messages.filter((msg) => {
    const keep = msg.paneId !== paneId;
    if (!keep) changed = true;
    return keep;
  });
  return changed ? next : (messages as PendingMessage[]);
}
