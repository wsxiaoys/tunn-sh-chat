import type { ModelsResponse, SlashCommand } from "../../src/types.ts";

export type SseConnectionState = "connecting" | "open" | "reconnecting";

export type RefreshPillKind = "reconnecting" | "error" | "refreshing";

export interface RefreshPillInput {
  paneId: string | null;
  sseState: SseConnectionState;
  chatError: string | null;
  refreshing: boolean;
}

export interface RefreshPillModel {
  kind: RefreshPillKind;
  isError: boolean;
  statusText: string;
  actionText: string | null;
  ariaLabel: string;
  title: string;
}

const GENERIC_FETCH_ERROR_RE =
  /^(?:failed to fetch|load failed|networkerror\b.*|the network connection was lost\.?)$/i;

/**
 * Formats a raw error string into a concise, single-line status label suitable
 * for the floating Refresh pill without overflowing narrow mobile viewports.
 */
export function formatRefreshErrorLabel(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "Connection error";
  if (GENERIC_FETCH_ERROR_RE.test(collapsed)) return "Connection failed";
  return collapsed;
}

/**
 * Normalizes a fetch rejection / caught exception during manual refresh into a
 * calm user-facing error message.
 */
export function normalizeRefreshFetchError(error: unknown): string {
  if (error instanceof Error) {
    return formatRefreshErrorLabel(error.message);
  }
  if (typeof error === "string") {
    return formatRefreshErrorLabel(error);
  }
  return "Connection failed";
}

/**
 * Computes the floating Refresh pill view model, or `null` when the pane is
 * healthy (`sseState === "open"` or initial `"connecting"` with `chatError === null`).
 */
export function getRefreshPillModel(input: RefreshPillInput): RefreshPillModel | null {
  if (!input.paneId) return null;

  if (input.refreshing) {
    return {
      kind: "refreshing",
      isError: false,
      statusText: "Refreshing…",
      actionText: null,
      ariaLabel: "Refreshing connection",
      title: "Refreshing connection",
    };
  }

  if (input.chatError !== null) {
    const statusText = formatRefreshErrorLabel(input.chatError);
    return {
      kind: "error",
      isError: true,
      statusText,
      actionText: "Refresh",
      ariaLabel: `${statusText}. Refresh`,
      title: `${statusText} — Click to refresh`,
    };
  }

  if (input.sseState === "reconnecting") {
    return {
      kind: "reconnecting",
      isError: false,
      statusText: "Reconnecting",
      actionText: "Refresh",
      ariaLabel: "Reconnecting. Refresh",
      title: "Connection interrupted — Click to refresh",
    };
  }

  return null;
}

export function shouldReloadCommandsOnRefresh(
  commands: readonly SlashCommand[],
  cached: readonly SlashCommand[] | undefined,
): boolean {
  return commands.length === 0 || !cached || cached.length === 0;
}

export function shouldReloadModelsOnRefresh(
  modelsInfo: ModelsResponse,
  cached: ModelsResponse | undefined,
  modelError: string | null,
): boolean {
  return (
    modelError !== null ||
    modelsInfo.models.length === 0 ||
    !cached ||
    cached.models.length === 0
  );
}
