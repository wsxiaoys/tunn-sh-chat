import type { NodeStats, PanesResponse, PaneSummary } from "../../src/types.ts";

export type DesktopPaneDecision =
  | { action: "keep" }
  | { action: "select"; paneId: string }
  | { action: "clear" };

/**
 * Decides how desktop routing should react after a `/api/panes` poll completes.
 *
 * - When `sockConnected` is false, never alter the selected pane (avoid wiping
 *   the current route during transient daemon or server disconnects).
 * - When `currentPaneId` is non-null and no longer exists in `panes`:
 *   - switches to the remaining `active` pane (or first pane) if any remain,
 *   - otherwise clears back to `/`.
 * - When `currentPaneId` is null and `panes` is non-empty, selects the `active`
 *   pane (or first pane).
 */
export function resolveDesktopPaneAfterList(
  currentPaneId: string | null,
  panes: readonly PaneSummary[],
  sockConnected: boolean,
): DesktopPaneDecision {
  if (!sockConnected) {
    return { action: "keep" };
  }
  if (currentPaneId !== null) {
    if (panes.some((pane) => pane.id === currentPaneId)) {
      return { action: "keep" };
    }
    if (panes.length > 0) {
      const preferred = panes.find((pane) => pane.active) ?? panes[0]!;
      return { action: "select", paneId: preferred.id };
    }
    return { action: "clear" };
  }
  if (panes.length > 0) {
    const preferred = panes.find((pane) => pane.active) ?? panes[0]!;
    return { action: "select", paneId: preferred.id };
  }
  return { action: "keep" };
}

/**
 * Overlays live SSE `chat.pane` fields (`status`, `status_msg`, `title`, `topic`, `agent`)
 * onto the matching pane row in the desktop sidebar so live status changes appear immediately
 * instead of lagging behind the 4-second `/api/panes` poll.
 */
export function overlayLivePane(
  pane: PaneSummary,
  livePane: PaneSummary | null | undefined,
): PaneSummary {
  if (!livePane || livePane.id !== pane.id) {
    return pane;
  }
  return {
    ...pane,
    status: livePane.status,
    status_msg: livePane.status_msg,
    title: livePane.title,
    topic: livePane.topic,
    agent: livePane.agent,
  };
}

export function overlayLivePaneInList(
  panes: readonly PaneSummary[],
  livePane: PaneSummary | null | undefined,
): PaneSummary[] {
  return panes.map((pane) => overlayLivePane(pane, livePane));
}

/**
 * Builds an explicit offline `PanesResponse` when `/api/panes` returns a non-OK HTTP
 * status or throws a network error, rather than leaving stale `sock_connected: true`.
 */
export const NODE_STAT_WARN_THRESHOLD = 90;

export type NodeStatKey = "cpu" | "mem" | "disk";

export interface FormattedNodeStat {
  key: NodeStatKey;
  label: NodeStatKey;
  valueText: string;
  known: boolean;
  warn: boolean;
}

export function hasVisibleNodeStats(
  stats: NodeStats | null | undefined,
): stats is NodeStats {
  return Boolean(
    stats &&
      ((typeof stats.cpu === "number" && Number.isFinite(stats.cpu) && stats.cpu >= 0) ||
        (typeof stats.mem === "number" && Number.isFinite(stats.mem) && stats.mem >= 0) ||
        (typeof stats.disk === "number" && Number.isFinite(stats.disk) && stats.disk >= 0)),
  );
}

export function formatNodeStat(
  key: NodeStatKey,
  value: number | null | undefined,
): FormattedNodeStat {
  const known = typeof value === "number" && Number.isFinite(value) && value >= 0;
  const rounded = known ? Math.round(value) : -1;
  return {
    key,
    label: key,
    valueText: known ? `${rounded}%` : "—",
    known,
    warn: known && rounded >= NODE_STAT_WARN_THRESHOLD,
  };
}

export function formatNodeStats(
  stats: NodeStats | null | undefined,
): FormattedNodeStat[] | null {
  if (!hasVisibleNodeStats(stats)) {
    return null;
  }
  return [
    formatNodeStat("cpu", stats.cpu),
    formatNodeStat("mem", stats.mem),
    formatNodeStat("disk", stats.disk),
  ];
}

export function buildOfflinePanesState(
  prev: PanesResponse | null,
  errorMessage: string,
): PanesResponse {
  // Intentionally drop stale `stats` when offline so the header never shows frozen telemetry.
  return {
    sock_connected: false,
    muxer: prev?.muxer ?? "",
    ...(prev?.node ? { node: prev.node } : {}),
    panes: prev?.panes ?? [],
    error: errorMessage,
  };
}

export function formatDocumentTitle(params: {
  activeTitle?: string | null;
  node?: string | null;
  hasBlockedPane?: boolean;
}): string {
  const title = params.activeTitle?.trim() || "";
  const node = params.node?.trim() || "";
  const base = title ? `${title} · ${node || "tunn-chat"}` : node || "tunn-chat";
  return params.hasBlockedPane ? `● ${base}` : base;
}

export function formatPaneTooltip(
  pane: Pick<PaneSummary, "cwd">,
  display: { title: string; sidebarSubtitle: string | null; cwdLabel?: string | null },
): string {
  const lines: string[] = [];
  const title = display.title.trim();
  if (title) lines.push(title);
  const subtitle = display.sidebarSubtitle?.trim() || "";
  if (subtitle && subtitle.toLowerCase() !== title.toLowerCase()) {
    lines.push(subtitle);
  }
  const cwd = pane.cwd?.trim() || display.cwdLabel?.trim() || "";
  if (
    cwd &&
    cwd.toLowerCase() !== title.toLowerCase() &&
    cwd.toLowerCase() !== subtitle.toLowerCase()
  ) {
    lines.push(cwd);
  }
  return lines.join("\n");
}

export type LegacyGroupedPanesInput = ReadonlyArray<
  readonly [string, ReadonlyArray<{ pane: { id: string } }>]
>;

export type TwoLevelGroupedPanesInput =
  | {
      readonly sections: ReadonlyArray<{
        readonly folders: ReadonlyArray<{
          readonly items: ReadonlyArray<{ pane: { id: string } }>;
        }>;
      }>;
    }
  | ReadonlyArray<{
      readonly folders: ReadonlyArray<{
        readonly items: ReadonlyArray<{ pane: { id: string } }>;
      }>;
    }>;

export function flattenGroupedPaneIds(
  groupedPanes: LegacyGroupedPanesInput | TwoLevelGroupedPanesInput,
): string[] {
  const ids: string[] = [];
  if ("sections" in groupedPanes) {
    for (const section of groupedPanes.sections) {
      for (const folder of section.folders) {
        for (const item of folder.items) {
          ids.push(item.pane.id);
        }
      }
    }
    return ids;
  }
  for (const entry of groupedPanes) {
    if ("folders" in entry) {
      for (const folder of entry.folders) {
        for (const item of folder.items) {
          ids.push(item.pane.id);
        }
      }
    } else {
      for (const item of entry[1]) {
        ids.push(item.pane.id);
      }
    }
  }
  return ids;
}

export function cycleAdjacentPaneId(
  orderedPaneIds: readonly string[],
  currentPaneId: string | null,
  direction: -1 | 1,
): string | null {
  if (orderedPaneIds.length <= 1) return null;
  const idx = currentPaneId ? orderedPaneIds.indexOf(currentPaneId) : -1;
  if (idx < 0) {
    return direction > 0 ? orderedPaneIds[0]! : orderedPaneIds[orderedPaneIds.length - 1]!;
  }
  const nextIdx = (idx + direction + orderedPaneIds.length) % orderedPaneIds.length;
  return orderedPaneIds[nextIdx] ?? null;
}

/**
 * Fetches `/api/panes` and converts non-OK HTTP responses or network failures into an
 * offline `PanesResponse` state.
 */
export async function fetchPanesWithOfflineFallback(
  fetchImpl: typeof fetch,
  getPrev: () => PanesResponse | null,
): Promise<PanesResponse> {
  try {
    const res = await fetchImpl("/api/panes");
    if (!res.ok) {
      let detail = `Unable to reach tunn-sh-chat server (HTTP ${res.status})`;
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body?.error === "string" && body.error.trim()) {
          detail = body.error.trim();
        }
      } catch {
        // ignore non-JSON error body
      }
      return buildOfflinePanesState(getPrev(), detail);
    }
    return (await res.json()) as PanesResponse;
  } catch {
    return buildOfflinePanesState(getPrev(), "Unable to reach tunn-sh-chat server");
  }
}
