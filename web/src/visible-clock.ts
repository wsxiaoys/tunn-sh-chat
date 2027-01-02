import { useEffect, useState } from "react";

export interface VisibilityDocumentLike {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface VisibleClockEnv {
  doc?: VisibilityDocumentLike | null;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (id: ReturnType<typeof setInterval>) => void;
}

export function isDocumentHidden(
  doc?: Pick<VisibilityDocumentLike, "visibilityState"> | null,
): boolean {
  return doc?.visibilityState === "hidden";
}

/**
 * Subscribe to a visibility-aware periodic clock.
 *
 * - Runs an interval every `intervalMs` only while `document.visibilityState !== "hidden"`.
 * - Pauses the interval whenever the document becomes `"hidden"`.
 * - Immediately emits `now()` and resumes the interval when returning to `"visible"`.
 */
export function subscribeVisibleClock(
  intervalMs: number,
  onTick: (nowMs: number) => void,
  env: VisibleClockEnv = {},
): () => void {
  const doc =
    env.doc !== undefined ? env.doc : typeof document !== "undefined" ? document : null;
  const now = env.now ?? (() => Date.now());
  const setTimer = env.setInterval ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearTimer = env.clearInterval ?? ((id) => globalThis.clearInterval(id));

  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const stop = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const start = () => {
    if (
      disposed ||
      timer !== null ||
      !Number.isFinite(intervalMs) ||
      intervalMs <= 0 ||
      isDocumentHidden(doc)
    ) {
      return;
    }
    timer = setTimer(() => {
      if (disposed || isDocumentHidden(doc)) {
        stop();
        return;
      }
      onTick(now());
    }, intervalMs);
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (isDocumentHidden(doc)) {
      stop();
    } else {
      onTick(now());
      start();
    }
  };

  start();
  doc?.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    disposed = true;
    stop();
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

/**
 * Pure React hook returning `Date.now()` updated every `intervalMs` only while
 * `enabled` is true and `document.visibilityState !== "hidden"`.
 * Immediately refreshes on `visibilitychange` back to `"visible"`.
 */
export function useVisibleClock(intervalMs: number, enabled = true): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    if (!isDocumentHidden(typeof document !== "undefined" ? document : null)) {
      setNowMs(Date.now());
    }
    return subscribeVisibleClock(intervalMs, setNowMs);
  }, [intervalMs, enabled]);

  return nowMs;
}
