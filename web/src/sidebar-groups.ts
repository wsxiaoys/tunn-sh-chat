import type { PaneSummary } from "../../src/types.ts";
import { isOpaqueWorkspaceLabel } from "./pane-display.ts";

const WINDOWS_DRIVE_PATH_RE = /^\/?[a-zA-Z]:(?:$|[/\\])/;
const ONLY_FORWARD_SLASHES_RE = /^\/+$/;
const WINDOWS_DRIVE_ROOT_RE = /^\/?[a-zA-Z]:[/\\]+$/;

export interface SidebarPaneItem {
  pane: PaneSummary;
}

export interface SidebarFolderGroup<T extends SidebarPaneItem = SidebarPaneItem> {
  /** Canonical directory key (trimmed cwd / legacy path workspace, or "" when absent). */
  key: string;
  /** Human-readable folder label ("tunn-sh-chat", "~", "Other", or "" when omitted). */
  label: string;
  /** Whether to render a visible folder header row above this group's panes. */
  showHeader: boolean;
  /** Directory path used to pre-fill NewPaneModal ("" when unknown). */
  cwd: string;
  items: T[];
}

export interface SidebarWorkspaceSection<T extends SidebarPaneItem = SidebarPaneItem> {
  /** Native workspace ID, or "" for the non-native bucket / collapsed single workspace. */
  id: string;
  /** Human-readable workspace label ("" when Level 1 is collapsed). */
  label: string;
  /** Whether to render a top-level vertical workspace section header. */
  showHeader: boolean;
  /** All items in this workspace section in exact vertical folder-grouped order. */
  items: T[];
  /** Unindented cwd folder sub-groups inside this workspace in first-seen order. */
  folders: SidebarFolderGroup<T>[];
}

export interface SidebarGrouping<T extends SidebarPaneItem = SidebarPaneItem> {
  /** True when >= 2 distinct native workspaces exist and vertical workspace headers are shown. */
  showWorkspaceHeader: boolean;
  sections: SidebarWorkspaceSection<T>[];
}

/**
 * Whether `value` starts with a Windows drive prefix (`C:\...`, `C:/...`, `C:`, `/C:/...`).
 */
export function isWindowsDrivePath(value: string): boolean {
  return WINDOWS_DRIVE_PATH_RE.test(value.trim());
}

/**
 * Whether `workspace` represents a filesystem path fallback (`/...`, `C:\...`, `~`, `~/...`, `~\...`).
 */
export function isPathWorkspace(workspace: string): boolean {
  const trimmed = workspace.trim();
  if (!trimmed) return false;
  return (
    trimmed.startsWith("/") ||
    isWindowsDrivePath(trimmed) ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\")
  );
}

/**
 * Whether `workspace` names a native muxer workspace/session rather than an empty
 * or path-based folder fallback. Mirrors Flutter's `isNativeTerminalWorkspace`.
 */
export function isNativeWorkspace(workspace: string): boolean {
  const trimmed = workspace.trim();
  if (!trimmed) return false;
  return !isPathWorkspace(trimmed);
}

/**
 * Returns the final path segment, ignoring trailing `/` and `\` separators.
 * Mirrors Flutter's `baseName` in `posix_paths.dart`.
 */
export function baseName(path: string): string {
  if (!path) return path;
  let trimmed = path;
  while (trimmed.length > 1 && (trimmed.endsWith("/") || trimmed.endsWith("\\"))) {
    trimmed = trimmed.slice(0, -1);
  }
  if (trimmed === "/" || trimmed === "\\") return trimmed;
  const slash = trimmed.lastIndexOf("/");
  const backslash = trimmed.lastIndexOf("\\");
  const sep = Math.max(slash, backslash);
  return sep === -1 ? trimmed : trimmed.slice(sep + 1);
}

function normalizeFolderKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (ONLY_FORWARD_SLASHES_RE.test(trimmed)) return "/";
  if (WINDOWS_DRIVE_ROOT_RE.test(trimmed)) {
    return trimmed.replace(/[/\\]+$/, trimmed.includes("\\") ? "\\" : "/");
  }
  return trimmed.replace(/[/\\]+$/, "");
}

function sameLabel(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Groups pane items in first-seen order by working directory (`cwd` / `cwd_label`,
 * falling back to legacy path-based `workspace` / `workspace_label` when `cwd` is absent).
 * Mirrors Flutter's `groupTerminalTabsByFolder`, plus duplicate sub-header suppression
 * when rendered under a matching single-folder workspace header.
 */
export function groupItemsByFolder<T extends SidebarPaneItem>(
  items: readonly T[],
  options?: { workspaceHeaderLabel?: string | null },
): SidebarFolderGroup<T>[] {
  if (items.length === 0) return [];

  const order: string[] = [];
  const byFolder = new Map<string, T[]>();
  const labels = new Map<string, string>();
  const cwds = new Map<string, string>();

  for (const item of items) {
    const pane = item.pane;
    const rawCwd = pane.cwd.trim();
    let folderKey = "";
    let folderLabel = "";
    let folderCwd = "";

    if (rawCwd) {
      folderKey = normalizeFolderKey(rawCwd);
      const rawCwdLabel = pane.cwd_label.trim();
      folderLabel = rawCwdLabel || (folderKey === "~" ? "~" : baseName(folderKey));
      folderCwd = rawCwd;
    } else if (isPathWorkspace(pane.workspace)) {
      const rawWs = pane.workspace.trim();
      folderKey = normalizeFolderKey(rawWs);
      const rawWsLabel = pane.workspace_label.trim();
      folderLabel =
        rawWsLabel && !isOpaqueWorkspaceLabel(rawWsLabel)
          ? rawWsLabel
          : folderKey === "~"
            ? "~"
            : baseName(folderKey);
      folderCwd = rawWs;
    }

    let list = byFolder.get(folderKey);
    if (!list) {
      list = [];
      byFolder.set(folderKey, list);
      order.push(folderKey);
    }
    if (!labels.get(folderKey) && folderLabel) {
      labels.set(folderKey, folderLabel);
    }
    if (!cwds.get(folderKey) && folderCwd) {
      cwds.set(folderKey, folderCwd);
    }
    list.push(item);
  }

  const hasLabeledFolder = order.some((key) => key !== "");
  const workspaceHeaderLabel = options?.workspaceHeaderLabel?.trim() ?? "";

  const groups: SidebarFolderGroup<T>[] = order.map((key) => {
    const groupItems = byFolder.get(key)!;
    if (!hasLabeledFolder) {
      return {
        key: "",
        label: "",
        showHeader: false,
        cwd: "",
        items: groupItems,
      };
    }
    const label = key === "" ? "Other" : labels.get(key) || baseName(key);
    return {
      key,
      label,
      showHeader: true,
      cwd: cwds.get(key) ?? "",
      items: groupItems,
    };
  });

  if (
    workspaceHeaderLabel &&
    groups.length === 1 &&
    groups[0]!.showHeader &&
    sameLabel(groups[0]!.label, workspaceHeaderLabel)
  ) {
    groups[0] = { ...groups[0]!, showHeader: false };
  }

  return groups;
}

/**
 * Groups desktop sidebar panes into an all-vertical two-level hierarchy:
 * - Level 1: native workspaces (shown only when >= 2 distinct native workspaces exist)
 * - Level 2: unindented `cwd` folder groups inside each workspace in first-seen order
 */
export function groupPanesTwoLevel<T extends SidebarPaneItem>(
  items: readonly T[],
): SidebarGrouping<T> {
  if (items.length === 0) {
    return { showWorkspaceHeader: false, sections: [] };
  }

  const nativeIds = new Set<string>();
  for (const item of items) {
    const ws = item.pane.workspace.trim();
    if (isNativeWorkspace(ws)) {
      nativeIds.add(ws);
    }
  }

  if (nativeIds.size <= 1) {
    const singleNativeId = nativeIds.size === 1 ? [...nativeIds][0]! : "";
    const folders = groupItemsByFolder(items);
    const orderedItems = folders.flatMap((folder) => folder.items);
    return {
      showWorkspaceHeader: false,
      sections: [
        {
          id: singleNativeId,
          label: "",
          showHeader: false,
          items: orderedItems,
          folders,
        },
      ],
    };
  }

  const order: string[] = [];
  const byWorkspace = new Map<string, T[]>();
  const explicitLabels = new Map<string, string>();

  for (const item of items) {
    const rawWs = item.pane.workspace.trim();
    const wsKey = isNativeWorkspace(rawWs) ? rawWs : "";
    let list = byWorkspace.get(wsKey);
    if (!list) {
      list = [];
      byWorkspace.set(wsKey, list);
      order.push(wsKey);
    }
    if (wsKey && !explicitLabels.has(wsKey)) {
      const wsLabel = item.pane.workspace_label.trim();
      if (wsLabel && !isOpaqueWorkspaceLabel(wsLabel)) {
        explicitLabels.set(wsKey, wsLabel);
      }
    }
    list.push(item);
  }

  // Fall back to non-opaque native workspace id when no human workspace_label was found
  for (const wsKey of order) {
    if (wsKey && !explicitLabels.has(wsKey) && !isOpaqueWorkspaceLabel(wsKey)) {
      explicitLabels.set(wsKey, wsKey);
    }
  }

  // Disambiguate unlabeled opaque workspaces and non-native fallback bucket cleanly
  const usedLowerLabels = new Set<string>();
  for (const label of explicitLabels.values()) {
    usedLowerLabels.add(label.toLowerCase());
  }
  const fallbackKeys = order.filter((wsKey) => !explicitLabels.has(wsKey));
  const resolvedLabels = new Map<string, string>(explicitLabels);

  if (fallbackKeys.length === 1 && !usedLowerLabels.has("default")) {
    resolvedLabels.set(fallbackKeys[0]!, "Default");
  } else if (fallbackKeys.length > 0) {
    let seq = usedLowerLabels.has("default") ? 2 : 1;
    for (const wsKey of fallbackKeys) {
      while (usedLowerLabels.has(`default ${seq}`)) {
        seq += 1;
      }
      const label = `Default ${seq}`;
      resolvedLabels.set(wsKey, label);
      usedLowerLabels.add(label.toLowerCase());
      seq += 1;
    }
  }

  const sections: SidebarWorkspaceSection<T>[] = order.map((wsKey) => {
    const bucketItems = byWorkspace.get(wsKey)!;
    const label = resolvedLabels.get(wsKey) ?? "Default";
    const folders = groupItemsByFolder(bucketItems, { workspaceHeaderLabel: label });
    const orderedItems = folders.flatMap((folder) => folder.items);
    return {
      id: wsKey,
      label,
      showHeader: true,
      items: orderedItems,
      folders,
    };
  });

  return {
    showWorkspaceHeader: true,
    sections,
  };
}
