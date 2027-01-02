import {
  isCompactingActive,
  mergeChatDelta,
  prependOlderPage,
  shouldShowStreamingText,
} from "../../src/chat-merge.ts";
import type { ChatEntry, ChatResponse, ChatRuns, WritingEvent } from "../../src/types.ts";
import { BoundedLruCache, MAX_PANE_CACHE_SIZE } from "./pane-cache.ts";
import { normalizeRefreshFetchError, type SseConnectionState } from "./refresh-pill.ts";
import {
  createPaneSseController,
  type EventSourceLike,
  type PaneSseController,
  type SseTimerApi,
  type SseVisibilityTarget,
  type SseWindowTarget,
} from "./sse-lifecycle.ts";

export const REFRESH_TIMEOUT_MS = 10_000;

export interface ChatFetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

export type ChatFetchFn = (
  input: string,
  init?: RequestInit,
) => Promise<ChatFetchResponseLike>;

export type ChatSnapshotSource = "initial" | "refresh" | "sse" | "manual";

export interface ChatSnapshotEvent {
  readonly paneId: string;
  readonly previous: ChatResponse | null;
  readonly chat: ChatResponse;
  readonly incomingFresh: boolean;
  readonly conversationChanged: boolean;
  readonly freshEmpty: boolean;
  readonly source: ChatSnapshotSource;
}

export interface ChatReaderSnapshot {
  readonly paneId: string | null;
  readonly chat: ChatResponse | null;
  readonly chatLoading: boolean;
  readonly chatError: string | null;
  readonly loadingEarlier: boolean;
  readonly loadEarlierError: string | null;
  readonly refreshing: boolean;
  readonly sseState: SseConnectionState;
  readonly writing: WritingEvent | null;
  readonly streamingText: string | null;
  readonly compacting: boolean;
  readonly generation: number;
}

export interface ChatReaderOptions {
  fetch?: ChatFetchFn;
  createEventSource?: (url: string) => EventSourceLike;
  doc?: SseVisibilityTarget | null;
  win?: SseWindowTarget | null;
  timers?: SseTimerApi;
  now?: () => number;
  maxCacheSize?: number;
  refreshTimeoutMs?: number;
  sseGraceMs?: number;
  sseStaleThresholdMs?: number;
  fetchOnSelect?: boolean;
  shouldIgnoreError?: (info: { paneId: string; status?: number }) => boolean;
  onSnapshotApplied?: (event: ChatSnapshotEvent) => void;
  onPaneNotFound?: (paneId: string) => void;
}

export interface ChatReader {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ChatReaderSnapshot;
  selectPane(paneId: string | null): void;
  loadEarlier(): void;
  refresh(): void;
  applySnapshot(paneId: string, incoming: ChatResponse): void;
  patchPaneRuns(paneId: string, runs: ChatRuns): void;
  invalidatePane(paneId: string): boolean;
  peekCachedChat(paneId: string): ChatResponse | undefined;
  getCacheSize(): number;
  getCacheKeys(): string[];
  hasInFlightFetch(): boolean;
  hasInFlightLoadEarlier(): boolean;
  dispose(): void;
}

function defaultTimers(): SseTimerApi {
  return {
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function defaultFetch(input: string, init?: RequestInit): Promise<ChatFetchResponseLike> {
  return globalThis.fetch(input, init);
}

/**
 * Ensures `chat.entries` contains no duplicate entry IDs (keeping the latest
 * entry in place on collision). Returns `chat` untouched when already unique.
 */
export function normalizeUniqueChatEntries(chat: ChatResponse): ChatResponse {
  const entries = chat.entries;
  if (entries.length <= 1) return chat;
  const seen = new Set<string>();
  let hasDup = false;
  for (let i = 0; i < entries.length; i++) {
    const id = entries[i]!.id;
    if (seen.has(id)) {
      hasDup = true;
      break;
    }
    seen.add(id);
  }
  if (!hasDup) return chat;

  const deduped: ChatEntry[] = [];
  const indexById = new Map<string, number>();
  for (const entry of entries) {
    const existingIdx = indexById.get(entry.id);
    if (existingIdx !== undefined) {
      deduped[existingIdx] = entry;
    } else {
      indexById.set(entry.id, deduped.length);
      deduped.push(entry);
    }
  }
  return { ...chat, entries: deduped };
}

function snapshotsEqual(a: ChatReaderSnapshot, b: ChatReaderSnapshot): boolean {
  return (
    a.paneId === b.paneId &&
    a.chat === b.chat &&
    a.chatLoading === b.chatLoading &&
    a.chatError === b.chatError &&
    a.loadingEarlier === b.loadingEarlier &&
    a.loadEarlierError === b.loadEarlierError &&
    a.refreshing === b.refreshing &&
    a.sseState === b.sseState &&
    a.writing === b.writing &&
    a.streamingText === b.streamingText &&
    a.compacting === b.compacting &&
    a.generation === b.generation
  );
}

function buildSnapshot(state: {
  paneId: string | null;
  chat: ChatResponse | null;
  chatError: string | null;
  loadingEarlier: boolean;
  loadEarlierError: string | null;
  refreshing: boolean;
  sseState: SseConnectionState;
  writing: WritingEvent | null;
  generation: number;
}): ChatReaderSnapshot {
  const activeChat =
    state.paneId !== null && state.chat !== null && state.chat.pane.id === state.paneId
      ? state.chat
      : null;
  return {
    paneId: state.paneId,
    chat: activeChat,
    chatLoading: state.paneId !== null && activeChat === null && state.chatError === null,
    chatError: state.chatError,
    loadingEarlier: state.loadingEarlier,
    loadEarlierError: state.loadEarlierError,
    refreshing: state.refreshing,
    sseState: state.sseState,
    writing: state.writing,
    streamingText: shouldShowStreamingText(state.writing, activeChat),
    compacting: isCompactingActive(state.writing, activeChat),
    generation: state.generation,
  };
}

/**
 * React-independent external store owning pane conversation fetching, SSE
 * streaming, `before` backward pagination, manual refresh, bounded LRU pane
 * caching, and strict abort/generation gating.
 *
 * Compatible with React 19 `useSyncExternalStore(reader.subscribe, reader.getSnapshot)`.
 */
export function createChatReader(options: ChatReaderOptions = {}): ChatReader {
  const fetchFn = options.fetch ?? defaultFetch;
  const timers = options.timers ?? defaultTimers();
  const refreshTimeoutMs = options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS;
  const fetchOnSelect = options.fetchOnSelect ?? true;
  const chatCache = new BoundedLruCache<string, ChatResponse>(
    options.maxCacheSize ?? MAX_PANE_CACHE_SIZE,
  );

  let disposed = false;
  let paneId: string | null = null;
  let chat: ChatResponse | null = null;
  let chatError: string | null = null;
  let loadingEarlier = false;
  let loadEarlierError: string | null = null;
  let refreshing = false;
  let sseState: SseConnectionState = "connecting";
  let writing: WritingEvent | null = null;

  let generation = 0;
  let conversationEpoch = 0;
  let receivedFreshChatInGen = false;
  let receivedSseChatInGen = false;

  let sseController: PaneSseController | null = null;
  let fetchController: AbortController | null = null;
  let fetchKind: "initial" | "refresh" | null = null;
  let refreshTimeoutHandle: unknown = null;
  let loadEarlierController: AbortController | null = null;

  const listeners = new Set<() => void>();

  let currentSnapshot: ChatReaderSnapshot = buildSnapshot({
    paneId,
    chat,
    chatError,
    loadingEarlier,
    loadEarlierError,
    refreshing,
    sseState,
    writing,
    generation,
  });

  const emitIfChanged = () => {
    const next = buildSnapshot({
      paneId,
      chat,
      chatError,
      loadingEarlier,
      loadEarlierError,
      refreshing,
      sseState,
      writing,
      generation,
    });
    if (snapshotsEqual(currentSnapshot, next)) return;
    currentSnapshot = next;
    if (disposed) return;
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const clearRefreshTimeout = () => {
    if (refreshTimeoutHandle !== null) {
      timers.clearTimeout(refreshTimeoutHandle);
      refreshTimeoutHandle = null;
    }
  };

  const abortFetch = () => {
    clearRefreshTimeout();
    if (fetchController) {
      const ctrl = fetchController;
      fetchController = null;
      fetchKind = null;
      ctrl.abort();
    }
  };

  const abortLoadEarlier = () => {
    if (loadEarlierController) {
      const ctrl = loadEarlierController;
      loadEarlierController = null;
      ctrl.abort();
    }
    loadingEarlier = false;
  };

  const disposeSse = () => {
    if (sseController) {
      const ctrl = sseController;
      sseController = null;
      ctrl.dispose();
    }
  };

  const applyIncomingSnapshot = (
    targetPaneId: string,
    rawIncoming: ChatResponse,
    source: ChatSnapshotSource,
  ): void => {
    if (disposed) return;
    if (!rawIncoming || !rawIncoming.pane?.id || rawIncoming.pane.id !== targetPaneId) {
      return;
    }

    const incoming = normalizeUniqueChatEntries(rawIncoming);
    const existing = chatCache.peek(targetPaneId) ?? null;
    const merged = normalizeUniqueChatEntries(mergeChatDelta(existing, incoming));
    if (merged.pane.id !== targetPaneId) return;

    const conversationChanged =
      existing !== null && existing.conversation !== merged.conversation;
    const freshEmpty = Boolean(incoming.fresh) && merged.entries.length === 0;

    chatCache.set(targetPaneId, merged);

    if (targetPaneId !== paneId) {
      return;
    }

    receivedFreshChatInGen = true;
    if (source === "sse") {
      receivedSseChatInGen = true;
      if (fetchKind === "initial") {
        abortFetch();
      }
    }

    if (conversationChanged || freshEmpty) {
      conversationEpoch += 1;
      abortLoadEarlier();
      loadEarlierError = null;
      writing = null;
      if (source === "sse" || source === "manual") {
        abortFetch();
      }
    }

    chat = merged;
    chatError = null;
    refreshing = false;
    emitIfChanged();

    options.onSnapshotApplied?.({
      paneId: targetPaneId,
      previous: existing,
      chat: merged,
      incomingFresh: Boolean(incoming.fresh),
      conversationChanged,
      freshEmpty,
      source,
    });
  };

  const startChatFetch = (
    targetPaneId: string,
    myGen: number,
    kind: "initial" | "refresh",
  ): void => {
    abortFetch();
    const controller = new AbortController();
    fetchController = controller;
    fetchKind = kind;

    let timedOut = false;
    if (kind === "refresh") {
      refreshTimeoutHandle = timers.setTimeout(() => {
        if (
          disposed ||
          paneId !== targetPaneId ||
          generation !== myGen ||
          fetchController !== controller
        ) {
          return;
        }
        timedOut = true;
        refreshTimeoutHandle = null;
        fetchController = null;
        fetchKind = null;
        controller.abort();
        if (!receivedFreshChatInGen) {
          chatError = "Request timed out";
        }
        refreshing = false;
        emitIfChanged();
      }, refreshTimeoutMs);
    }

    const isStillCurrent = () =>
      !disposed &&
      paneId === targetPaneId &&
      generation === myGen &&
      fetchController === controller;

    void (async () => {
      try {
        const res = await fetchFn(
          `/api/panes/${encodeURIComponent(targetPaneId)}/chat`,
          { signal: controller.signal, cache: "no-store" },
        );
        if (!isStillCurrent() || controller.signal.aborted) {
          return;
        }
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          if (!isStillCurrent() || controller.signal.aborted) {
            return;
          }
          clearRefreshTimeout();
          fetchController = null;
          fetchKind = null;

          if (options.shouldIgnoreError?.({ paneId: targetPaneId, status: res.status })) {
            if (kind === "refresh") {
              refreshing = false;
              emitIfChanged();
            }
            return;
          }

          if (!receivedFreshChatInGen) {
            if (res.status === 404) {
              chatCache.delete(targetPaneId);
              chat = null;
              writing = null;
              abortLoadEarlier();
              loadEarlierError = null;
              options.onPaneNotFound?.(targetPaneId);
            }
            chatError = err.error ?? `Failed to load pane (${res.status})`;
          }
          if (kind === "refresh") {
            refreshing = false;
          }
          emitIfChanged();
          return;
        }

        const data = (await res.json()) as ChatResponse;
        if (!isStillCurrent() || controller.signal.aborted) {
          return;
        }
        clearRefreshTimeout();
        fetchController = null;
        fetchKind = null;

        if (kind === "initial" && receivedSseChatInGen) {
          return;
        }
        if (!data || !data.pane?.id || data.pane.id !== targetPaneId) {
          if (kind === "refresh") {
            refreshing = false;
            emitIfChanged();
          }
          return;
        }
        applyIncomingSnapshot(targetPaneId, data, kind);
      } catch (error) {
        if (!isStillCurrent()) return;
        clearRefreshTimeout();
        fetchController = null;
        fetchKind = null;
        if (controller.signal.aborted && !timedOut) {
          if (kind === "refresh") {
            refreshing = false;
            emitIfChanged();
          }
          return;
        }
        if (!receivedFreshChatInGen) {
          chatError = timedOut ? "Request timed out" : normalizeRefreshFetchError(error);
        }
        if (kind === "refresh") {
          refreshing = false;
        }
        emitIfChanged();
      } finally {
        if (fetchController === controller) {
          clearRefreshTimeout();
          fetchController = null;
          fetchKind = null;
        }
      }
    })();
  };

  const attachSse = (targetPaneId: string, myGen: number): void => {
    disposeSse();
    const isCurrentGen = () => !disposed && paneId === targetPaneId && generation === myGen;
    const sseUrl = `/api/panes/${encodeURIComponent(targetPaneId)}/events`;
    sseController = createPaneSseController({
      url: sseUrl,
      isActive: isCurrentGen,
      createEventSource: options.createEventSource,
      doc: options.doc,
      win: options.win,
      timers,
      now: options.now,
      graceMs: options.sseGraceMs,
      staleThresholdMs: options.sseStaleThresholdMs,
      onStateChange: (nextState) => {
        if (!isCurrentGen()) return;
        sseState = nextState;
        emitIfChanged();
      },
      onChatData: (rawData) => {
        if (!isCurrentGen()) return;
        try {
          const data = JSON.parse(rawData) as ChatResponse;
          if (!isCurrentGen()) return;
          applyIncomingSnapshot(targetPaneId, data, "sse");
        } catch {
          // ignore malformed SSE chat payload
        }
      },
      onWritingData: (rawData) => {
        if (!isCurrentGen()) return;
        try {
          const evt = JSON.parse(rawData) as WritingEvent;
          if (!isCurrentGen()) return;
          if (typeof evt.text !== "string") return;
          writing = evt;
          emitIfChanged();
        } catch {
          // ignore malformed SSE writing payload
        }
      },
      onServerError: (parsed) => {
        if (!isCurrentGen()) return;
        if (options.shouldIgnoreError?.({ paneId: targetPaneId, status: parsed.status })) {
          return;
        }
        if (parsed.status === 404) {
          chatCache.delete(targetPaneId);
          chat = null;
          writing = null;
          abortLoadEarlier();
          loadEarlierError = null;
          options.onPaneNotFound?.(targetPaneId);
        }
        chatError = parsed.error;
        refreshing = false;
        emitIfChanged();
      },
    });
  };

  const subscribe = (listener: () => void): (() => void) => {
    if (disposed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = (): ChatReaderSnapshot => currentSnapshot;

  return {
    subscribe,
    getSnapshot,

    selectPane(nextPaneId: string | null): void {
      if (disposed) return;
      const normalized = nextPaneId ? nextPaneId : null;
      if (normalized === paneId) return;

      generation += 1;
      conversationEpoch += 1;
      const myGen = generation;

      abortFetch();
      abortLoadEarlier();
      disposeSse();

      receivedFreshChatInGen = false;
      receivedSseChatInGen = false;

      paneId = normalized;
      chatError = null;
      writing = null;
      loadingEarlier = false;
      loadEarlierError = null;
      refreshing = false;
      sseState = "connecting";

      if (normalized === null) {
        chat = null;
        emitIfChanged();
        return;
      }

      const cached = chatCache.get(normalized) ?? null;
      chat = cached && cached.pane.id === normalized ? cached : null;
      emitIfChanged();

      attachSse(normalized, myGen);
      if (fetchOnSelect && !disposed && paneId === normalized && generation === myGen && !receivedSseChatInGen) {
        startChatFetch(normalized, myGen, "initial");
      }
    },

    loadEarlier(): void {
      if (disposed) return;
      const targetPaneId = paneId;
      const activeChat = chat;
      if (
        !targetPaneId ||
        !activeChat ||
        activeChat.pane.id !== targetPaneId ||
        !activeChat.before ||
        loadingEarlier
      ) {
        return;
      }

      const beforeCursor = activeChat.before;
      const targetConversation = activeChat.conversation;
      const myGen = generation;
      const myEpoch = conversationEpoch;

      // Cancel any lingering initial/background fetch so it cannot clobber the prepended page
      if (fetchKind === "initial" || (receivedFreshChatInGen && fetchController !== null)) {
        abortFetch();
      }
      abortLoadEarlier();

      const controller = new AbortController();
      loadEarlierController = controller;
      loadingEarlier = true;
      loadEarlierError = null;
      emitIfChanged();

      const isStillCurrent = () =>
        !disposed &&
        paneId === targetPaneId &&
        generation === myGen &&
        conversationEpoch === myEpoch &&
        !controller.signal.aborted &&
        loadEarlierController === controller;

      void (async () => {
        try {
          const params = new URLSearchParams({ before: beforeCursor });
          if (targetConversation) params.set("conversation", targetConversation);
          const res = await fetchFn(
            `/api/panes/${encodeURIComponent(targetPaneId)}/chat?${params.toString()}`,
            { signal: controller.signal, cache: "no-store" },
          );
          if (!isStillCurrent()) return;
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            if (!isStillCurrent()) return;
            loadEarlierError =
              err.error ?? `Failed to load earlier messages (${res.status})`;
            return;
          }
          const rawOlder = (await res.json()) as ChatResponse;
          if (!isStillCurrent()) return;
          if (!rawOlder || !rawOlder.pane?.id || rawOlder.pane.id !== targetPaneId) {
            return;
          }
          const older = normalizeUniqueChatEntries(rawOlder);
          const existing =
            chat && chat.pane.id === targetPaneId
              ? chat
              : (chatCache.peek(targetPaneId) ?? null);
          if (
            !existing ||
            existing.pane.id !== targetPaneId ||
            existing.conversation !== targetConversation ||
            older.conversation !== targetConversation
          ) {
            return;
          }
          const combined = normalizeUniqueChatEntries(prependOlderPage(existing, older));
          chatCache.set(targetPaneId, combined);
          chat = combined;
          loadEarlierError = null;
        } catch (error) {
          if (!isStillCurrent()) return;
          loadEarlierError =
            error instanceof Error ? error.message : "Failed to load earlier messages";
        } finally {
          if (loadEarlierController === controller) {
            loadEarlierController = null;
            loadingEarlier = false;
            emitIfChanged();
          }
        }
      })();
    },

    refresh(): void {
      if (disposed || !paneId || refreshing) return;
      const targetPaneId = paneId;

      generation += 1;
      conversationEpoch += 1;
      const myGen = generation;

      abortFetch();
      abortLoadEarlier();
      disposeSse();

      receivedFreshChatInGen = false;
      receivedSseChatInGen = false;

      loadingEarlier = false;
      loadEarlierError = null;
      refreshing = true;
      sseState = "connecting";
      emitIfChanged();

      attachSse(targetPaneId, myGen);
      if (!disposed && paneId === targetPaneId && generation === myGen) {
        startChatFetch(targetPaneId, myGen, "refresh");
      }
    },

    applySnapshot(targetPaneId: string, incoming: ChatResponse): void {
      if (disposed || !targetPaneId) return;
      applyIncomingSnapshot(targetPaneId, incoming, "manual");
    },

    patchPaneRuns(targetPaneId: string, runs: ChatRuns): void {
      if (disposed || !targetPaneId) return;
      const cached = chatCache.peek(targetPaneId);
      if (cached && cached.pane.id === targetPaneId) {
        const updated: ChatResponse = {
          ...cached,
          runs: { ...cached.runs, ...runs },
        };
        chatCache.set(targetPaneId, updated);
        if (paneId === targetPaneId && chat && chat.pane.id === targetPaneId) {
          chat = updated;
          emitIfChanged();
        }
        return;
      }
      if (paneId === targetPaneId && chat && chat.pane.id === targetPaneId) {
        const updated: ChatResponse = {
          ...chat,
          runs: { ...chat.runs, ...runs },
        };
        chatCache.set(targetPaneId, updated);
        chat = updated;
        emitIfChanged();
      }
    },

    invalidatePane(targetPaneId: string): boolean {
      const existed = chatCache.delete(targetPaneId);
      if (disposed || targetPaneId !== paneId) {
        return existed;
      }
      conversationEpoch += 1;
      abortFetch();
      abortLoadEarlier();
      chat = null;
      chatError = null;
      writing = null;
      loadingEarlier = false;
      loadEarlierError = null;
      refreshing = false;
      emitIfChanged();
      return existed;
    },

    peekCachedChat(targetPaneId: string): ChatResponse | undefined {
      return chatCache.peek(targetPaneId);
    },

    getCacheSize(): number {
      return chatCache.size;
    },

    getCacheKeys(): string[] {
      return [...chatCache.keys()];
    },

    hasInFlightFetch(): boolean {
      return fetchController !== null;
    },

    hasInFlightLoadEarlier(): boolean {
      return loadEarlierController !== null;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      generation += 1;
      conversationEpoch += 1;
      abortFetch();
      abortLoadEarlier();
      disposeSse();
      paneId = null;
      chat = null;
      chatError = null;
      writing = null;
      loadingEarlier = false;
      loadEarlierError = null;
      refreshing = false;
      sseState = "connecting";
      chatCache.clear();
      currentSnapshot = buildSnapshot({
        paneId,
        chat,
        chatError,
        loadingEarlier,
        loadEarlierError,
        refreshing,
        sseState,
        writing,
        generation,
      });
      listeners.clear();
    },
  };
}
