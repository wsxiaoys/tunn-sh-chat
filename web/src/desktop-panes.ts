import type { PanesResponse, PaneSummary } from "../../src/types.ts";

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
export function buildOfflinePanesState(
  prev: PanesResponse | null,
  errorMessage: string,
): PanesResponse {
  return {
    sock_connected: false,
    muxer: prev?.muxer ?? "",
    panes: prev?.panes ?? [],
    error: errorMessage,
  };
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
