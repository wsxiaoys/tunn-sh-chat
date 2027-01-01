import type { SseConnectionState } from "./refresh-pill.ts";

export const SSE_RECONNECT_GRACE_MS = 2_500;
export const STALE_SSE_MS = 20_000;

export const EVENT_SOURCE_CONNECTING = 0;
export const EVENT_SOURCE_OPEN = 1;
export const EVENT_SOURCE_CLOSED = 2;

export interface SseEventLike {
  data?: unknown;
}

export interface EventSourceLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: SseEventLike) => void): void;
  removeEventListener(type: string, listener: (event: SseEventLike) => void): void;
  close(): void;
}

export interface SseVisibilityTarget {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface SsePageShowEventLike {
  readonly persisted?: boolean;
}

export interface SseWindowTarget {
  addEventListener(type: "pageshow", listener: (event: SsePageShowEventLike) => void): void;
  removeEventListener(type: "pageshow", listener: (event: SsePageShowEventLike) => void): void;
  addEventListener(type: "online", listener: () => void): void;
  removeEventListener(type: "online", listener: () => void): void;
}

export interface SseTimerApi {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SseResumeCheckInput {
  readyState: number;
  sseState: SseConnectionState;
  lastActivityAt: number;
  now: number;
  staleThresholdMs?: number;
  hadTransportError?: boolean;
}

export interface StructuredSseError {
  error: string;
  status?: number;
}

export interface PaneSseControllerOptions {
  url: string;
  onStateChange(state: SseConnectionState): void;
  onChatData(rawData: string): void;
  onWritingData?(rawData: string): void;
  onServerError(error: StructuredSseError): void;
  isActive?: () => boolean;
  createEventSource?: (url: string) => EventSourceLike;
  doc?: SseVisibilityTarget | null;
  win?: SseWindowTarget | null;
  timers?: SseTimerApi;
  now?: () => number;
  graceMs?: number;
  staleThresholdMs?: number;
}

export interface PaneSseController {
  reconnect(options?: { armGraceTimer?: boolean }): void;
  maybeReconnectOnResume(): boolean;
  getState(): SseConnectionState;
  getLastActivityAt(): number;
  dispose(): void;
}

/**
 * Returns true when an EventSource transport error is allowed to arm/surface
 * the reconnect grace timer (suppressed while the document is hidden so a
 * backgrounded or parked WebView never flashes a stale pill on frame 0).
 */
export function shouldArmReconnectGraceTimer(visibilityState: string | undefined): boolean {
  return visibilityState !== "hidden";
}

/**
 * Determines whether the active SSE connection should be immediately recreated
 * on foreground/network resume (`visibilitychange` -> `visible`, `pageshow`
 * with `persisted: true`, or `online`).
 *
 * A healthy `OPEN` stream with recent activity (`<= staleThresholdMs`) is kept
 * untouched to avoid unnecessary churn.
 */
export function shouldReconnectSseOnResume(input: SseResumeCheckInput): boolean {
  const staleThresholdMs = input.staleThresholdMs ?? STALE_SSE_MS;
  if (input.hadTransportError) return true;
  if (input.readyState !== EVENT_SOURCE_OPEN) return true;
  if (input.sseState !== "open") return true;
  return input.now - input.lastActivityAt > staleThresholdMs;
}

/**
 * Parses a structured server-emitted SSE `error` event payload, or returns
 * `null` for browser transport errors that carry no structured JSON payload.
 */
export function parseStructuredSseError(event: SseEventLike): StructuredSseError | null {
  if (typeof event.data !== "string" || !event.data) return null;
  try {
    const parsed = JSON.parse(event.data) as { error?: unknown; status?: unknown };
    if (typeof parsed.error === "string" && parsed.error.length > 0) {
      return typeof parsed.status === "number"
        ? { error: parsed.error, status: parsed.status }
        : { error: parsed.error };
    }
  } catch {
    // ignore malformed or non-JSON error payload
  }
  return null;
}

/**
 * Manages a pane SSE `EventSource` with hidden-tab grace-timer suppression,
 * foreground/bfcache/online fast reconnect, stale-stream detection, and strict
 * cleanup of closed instances and timers.
 */
export function createPaneSseController(options: PaneSseControllerOptions): PaneSseController {
  const graceMs = options.graceMs ?? SSE_RECONNECT_GRACE_MS;
  const staleThresholdMs = options.staleThresholdMs ?? STALE_SSE_MS;
  const now = options.now ?? (() => Date.now());
  const isActive = options.isActive ?? (() => true);
  const createEventSource =
    options.createEventSource ??
    ((url: string) => new EventSource(url) as unknown as EventSourceLike);
  const doc: SseVisibilityTarget | null =
    options.doc !== undefined ? options.doc : typeof document !== "undefined" ? document : null;
  const win: SseWindowTarget | null =
    options.win !== undefined ? options.win : typeof window !== "undefined" ? window : null;
  const timers: SseTimerApi = options.timers ?? {
    setTimeout: (cb, ms) => window.setTimeout(cb, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number),
  };

  let disposed = false;
  let sseState: SseConnectionState = "connecting";
  let lastActivityAt = 0;
  let hadTransportError = false;
  let reconnectTimer: unknown = null;
  let currentEs: EventSourceLike | null = null;
  let cleanupCurrentEs: (() => void) | null = null;

  const isVisible = () => shouldArmReconnectGraceTimer(doc?.visibilityState);

  const setState = (next: SseConnectionState) => {
    sseState = next;
    options.onStateChange(next);
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const armReconnectGraceTimer = () => {
    if (disposed || !isActive() || !isVisible()) return;
    if (reconnectTimer !== null) return;
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      if (disposed || !isActive() || !isVisible()) return;
      setState("reconnecting");
    }, graceMs);
  };

  const closeCurrentEs = () => {
    if (!currentEs) return;
    const es = currentEs;
    const cleanup = cleanupCurrentEs;
    currentEs = null;
    cleanupCurrentEs = null;
    cleanup?.();
    es.close();
  };

  const markHealthyActivity = () => {
    lastActivityAt = now();
    hadTransportError = false;
    clearReconnectTimer();
    setState("open");
  };

  const openConnection = (opts?: { armGraceTimer?: boolean }) => {
    if (disposed || !isActive()) return;
    closeCurrentEs();
    clearReconnectTimer();
    hadTransportError = false;
    setState("connecting");

    const es = createEventSource(options.url);
    currentEs = es;

    const isCurrent = () => !disposed && currentEs === es && isActive();

    const onOpen = () => {
      if (!isCurrent()) return;
      markHealthyActivity();
    };

    const onPing = () => {
      if (!isCurrent()) return;
      markHealthyActivity();
    };

    const onChat = (evt: SseEventLike) => {
      if (!isCurrent()) return;
      markHealthyActivity();
      if (typeof evt.data === "string") {
        options.onChatData(evt.data);
      }
    };

    const onWriting = (evt: SseEventLike) => {
      if (!isCurrent()) return;
      markHealthyActivity();
      if (typeof evt.data === "string") {
        options.onWritingData?.(evt.data);
      }
    };

    const onError = (evt: SseEventLike) => {
      if (!isCurrent()) return;
      const structured = parseStructuredSseError(evt);
      if (structured) {
        markHealthyActivity();
        options.onServerError(structured);
        return;
      }
      hadTransportError = true;
      armReconnectGraceTimer();
    };

    es.addEventListener("open", onOpen);
    es.addEventListener("ping", onPing);
    es.addEventListener("chat", onChat);
    es.addEventListener("writing", onWriting);
    es.addEventListener("error", onError);

    cleanupCurrentEs = () => {
      es.removeEventListener("open", onOpen);
      es.removeEventListener("ping", onPing);
      es.removeEventListener("chat", onChat);
      es.removeEventListener("writing", onWriting);
      es.removeEventListener("error", onError);
    };

    if (opts?.armGraceTimer) {
      armReconnectGraceTimer();
    }
  };

  const maybeReconnectOnResume = (): boolean => {
    if (disposed || !isActive()) return false;
    const readyState = currentEs ? currentEs.readyState : EVENT_SOURCE_CLOSED;
    const shouldReconnect = shouldReconnectSseOnResume({
      readyState,
      sseState,
      lastActivityAt,
      now: now(),
      staleThresholdMs,
      hadTransportError,
    });
    if (!shouldReconnect) return false;
    openConnection({ armGraceTimer: true });
    return true;
  };

  const onVisibilityChange = () => {
    if (disposed || !isActive()) return;
    if (!isVisible()) {
      clearReconnectTimer();
      return;
    }
    maybeReconnectOnResume();
  };

  const onPageShow = (event: SsePageShowEventLike) => {
    if (disposed || !isActive()) return;
    if (!event.persisted) return;
    maybeReconnectOnResume();
  };

  const onOnline = () => {
    if (disposed || !isActive()) return;
    maybeReconnectOnResume();
  };

  doc?.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener("pageshow", onPageShow);
  win?.addEventListener("online", onOnline);

  openConnection({ armGraceTimer: false });

  return {
    reconnect(opts) {
      openConnection(opts);
    },
    maybeReconnectOnResume,
    getState() {
      return sseState;
    },
    getLastActivityAt() {
      return lastActivityAt;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearReconnectTimer();
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("pageshow", onPageShow);
      win?.removeEventListener("online", onOnline);
      closeCurrentEs();
    },
  };
}
