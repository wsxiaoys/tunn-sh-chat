export const EXT_NAME = "chat" as const;
export const EXT_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_EXT_INITIAL_BACKOFF_MS = 200;
export const DEFAULT_EXT_MAX_BACKOFF_MS = 5_000;
export const DEFAULT_EXT_RESET_BACKOFF_AFTER_MS = 1_000;

export interface ExtRegistrationOptions {
  sockPath: string;
  port: number;
  name?: string;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  resetBackoffAfterMs?: number;
  onConnected?: () => void;
  onDisconnected?: (error?: unknown) => void;
}

export interface ExtRegistrationHandle {
  stop(): void;
  readonly done: Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function registerOnce(
  sockPath: string,
  payload: string,
  signal: AbortSignal,
  onConnected?: () => void,
): Promise<{ connectedAt: number | null }> {
  const response = await fetch("http://localhost/v1/ext", {
    method: "POST",
    unix: sockPath,
    headers: { "content-type": "application/json" },
    body: payload,
    signal,
  } as RequestInit & { unix: string });

  if (signal.aborted) {
    await response.body?.cancel().catch(() => {});
    return { connectedAt: null };
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`POST /v1/ext failed with HTTP ${response.status}`);
  }

  const connectedAt = Date.now();
  try {
    onConnected?.();
  } catch {
    // ignore callback error
  }

  if (!response.body) {
    return { connectedAt };
  }

  const reader = response.body.getReader();
  try {
    while (!signal.aborted) {
      const { done } = await reader.read();
      if (done) break;
    }
  } finally {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }

  return { connectedAt };
}

/**
 * Registers this server with tunn.sh daemon.sock via a plain held HTTP POST /v1/ext
 * SSE stream (no yamux upgrade). Reconnects with exponential backoff if the daemon
 * is unavailable or restarts, and closes the stream immediately on stop().
 */
export function startExtRegistration(options: ExtRegistrationOptions): ExtRegistrationHandle {
  const name = options.name ?? EXT_NAME;
  const initialBackoffMs = Math.max(1, options.initialBackoffMs ?? DEFAULT_EXT_INITIAL_BACKOFF_MS);
  const maxBackoffMs = Math.max(
    initialBackoffMs,
    options.maxBackoffMs ?? DEFAULT_EXT_MAX_BACKOFF_MS,
  );
  const resetBackoffAfterMs = Math.max(
    0,
    options.resetBackoffAfterMs ?? DEFAULT_EXT_RESET_BACKOFF_AFTER_MS,
  );
  const payload = JSON.stringify({
    name,
    protocol: EXT_PROTOCOL_VERSION,
    meta: { port: options.port },
  });

  const controller = new AbortController();
  const { signal } = controller;

  const done = (async () => {
    let backoffMs = initialBackoffMs;
    while (!signal.aborted) {
      let connectedAt: number | null = null;
      let err: unknown;
      try {
        const res = await registerOnce(options.sockPath, payload, signal, options.onConnected);
        connectedAt = res.connectedAt;
      } catch (caught) {
        err = caught;
      }

      if (signal.aborted) {
        break;
      }

      try {
        options.onDisconnected?.(err);
      } catch {
        // ignore callback error
      }

      if (connectedAt !== null && Date.now() - connectedAt >= resetBackoffAfterMs) {
        backoffMs = initialBackoffMs;
      }

      await abortableSleep(backoffMs, signal);
      backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
    }
  })();

  return {
    stop() {
      controller.abort();
    },
    done,
  };
}
