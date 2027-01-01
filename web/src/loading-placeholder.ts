import { useEffect, useState } from "react";
import type { ChatResponse } from "../../src/types.ts";

export const LOADING_PLACEHOLDER_DELAY_MS = 250;

export interface LoadingPlaceholderInput {
  paneId: string | null;
  hasChat: boolean;
  chatError: string | null;
  daemonOffline: boolean;
}

export interface LoadingPlaceholderTimerApi {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type EmptyStateKind =
  | "error"
  | "daemon-offline"
  | "no-pane"
  | "loading-hidden"
  | "loading"
  | "no-agent"
  | "cloud"
  | "no-transcript"
  | "empty-conversation";

export function isWaitingForInitialChat(input: LoadingPlaceholderInput): boolean {
  return (
    Boolean(input.paneId) &&
    !input.hasChat &&
    input.chatError === null &&
    !input.daemonOffline
  );
}

export function shouldShowLoadingPlaceholder(
  input: LoadingPlaceholderInput,
  elapsedPaneId: string | null,
): boolean {
  return isWaitingForInitialChat(input) && elapsedPaneId === input.paneId;
}

export function scheduleLoadingPlaceholder(
  input: LoadingPlaceholderInput,
  onShow: (paneId: string) => void,
  delayMs: number = LOADING_PLACEHOLDER_DELAY_MS,
  timers: LoadingPlaceholderTimerApi = {
    setTimeout: (cb, ms) => window.setTimeout(cb, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number),
  },
): () => void {
  if (!isWaitingForInitialChat(input) || !input.paneId) {
    return () => {};
  }
  const targetPaneId = input.paneId;
  let cancelled = false;
  const handle = timers.setTimeout(() => {
    if (!cancelled) {
      onShow(targetPaneId);
    }
  }, delayMs);
  return () => {
    cancelled = true;
    timers.clearTimeout(handle);
  };
}

export function resolveEmptyStateKind(params: {
  paneId: string | null;
  chat: Pick<ChatResponse, "from" | "reason"> | null;
  chatError: string | null;
  daemonOffline: boolean;
  showLoadingPlaceholder: boolean;
}): EmptyStateKind {
  if (params.chatError) return "error";
  if (params.daemonOffline) return "daemon-offline";
  if (!params.paneId) return "no-pane";
  if (!params.chat) {
    return params.showLoadingPlaceholder ? "loading" : "loading-hidden";
  }
  if (params.chat.from === "none") {
    if (params.chat.reason === "no_agent") return "no-agent";
    if (params.chat.reason === "cloud") return "cloud";
    return "no-transcript";
  }
  return "empty-conversation";
}

export function useDelayedLoadingPlaceholder(
  input: LoadingPlaceholderInput,
  delayMs: number = LOADING_PLACEHOLDER_DELAY_MS,
): boolean {
  const { paneId, hasChat, chatError, daemonOffline } = input;
  const waiting = isWaitingForInitialChat({ paneId, hasChat, chatError, daemonOffline });
  const [elapsedPaneId, setElapsedPaneId] = useState<string | null>(null);

  // Synchronously clear any elapsed state from a prior pane or completed load so frame 0 never flashes
  if (elapsedPaneId !== null && (!waiting || elapsedPaneId !== paneId)) {
    setElapsedPaneId(null);
  }

  useEffect(() => {
    if (!waiting || !paneId) {
      setElapsedPaneId(null);
      return;
    }
    setElapsedPaneId(null);
    return scheduleLoadingPlaceholder(
      { paneId, hasChat: false, chatError: null, daemonOffline: false },
      (readyPaneId) => {
        setElapsedPaneId(readyPaneId);
      },
      delayMs,
    );
  }, [paneId, waiting, delayMs]);

  return shouldShowLoadingPlaceholder(input, elapsedPaneId);
}
