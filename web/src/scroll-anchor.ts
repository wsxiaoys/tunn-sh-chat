/*
 * Sub-pixel end tolerance, user-vs-programmatic scroll discrimination, prepend
 * anchor preservation, and coarse-pointer momentum stop primitives adapted from
 * ovis-sh/ovis (MIT License, Copyright (c) 2026 devswha)
 * Upstream: https://github.com/ovis-sh/ovis
 * Paths:    apps/web/client/chat/scroll.ts, apps/web/client/moves.ts
 * Commit:   2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2
 */

export const STICK_BOTTOM_THRESHOLD_PX = 80;

/** Sub-pixel / DPR rounding tolerance at the very bottom edge (Ovis `AT_END = 4`). */
export const AT_END_TOLERANCE_PX = 4;

/** Rounding tolerance for matching browser-clamped programmatic `scrollTop` writes. */
export const SUBPIXEL_EPSILON_PX = 1.5;

/** Minimum upward scroll delta that distinguishes genuine user scroll-up from browser rounding (Ovis `scroll.ts`). */
export const USER_SCROLL_UP_EPSILON_PX = 2;

export interface ScrollContainerLike {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

export interface TimelineScrollAnchorState {
  stuck: boolean;
  lastClientHeight: number | null;
  lastScrollTop: number | null;
  lastScrollHeight: number | null;
  programmaticScrollTop: number | null;
  jumpingToBottom: boolean;
  wasHidden: boolean;
}

export function createTimelineScrollAnchorState(
  stuck = true,
): TimelineScrollAnchorState {
  return {
    stuck,
    lastClientHeight: null,
    lastScrollTop: null,
    lastScrollHeight: null,
    programmaticScrollTop: null,
    jumpingToBottom: false,
    wasHidden: false,
  };
}

/** Maximum valid `scrollTop` for a normal top-down scroll container (Ovis `lastOf`). */
export function maxScrollTopOf(scrollHeight: number, clientHeight: number): number {
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) return 0;
  return Math.max(0, scrollHeight - Math.max(0, clientHeight));
}

/**
 * Remaining distance below the visible viewport (Ovis `restAt` + `endOf` sub-pixel floor):
 * sub-pixel remainders `< 1px` and negative rubber-band overscroll collapse to `0`.
 */
export function distanceFromBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
): number {
  if (
    !Number.isFinite(scrollHeight) ||
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(clientHeight)
  ) {
    return 0;
  }
  const rest = maxScrollTopOf(scrollHeight, clientHeight) - Math.max(0, scrollTop);
  return rest < 1 ? 0 : rest;
}

export function isNearTimelineBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  thresholdPx: number = STICK_BOTTOM_THRESHOLD_PX,
): boolean {
  if (
    !Number.isFinite(scrollHeight) ||
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(clientHeight)
  ) {
    return true;
  }
  const safeThreshold = Number.isFinite(thresholdPx)
    ? Math.max(1, thresholdPx)
    : STICK_BOTTOM_THRESHOLD_PX;
  const rawRest = Math.max(0, maxScrollTopOf(scrollHeight, clientHeight) - Math.max(0, scrollTop));
  return rawRest < safeThreshold;
}

export function isAtTimelineEnd(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
): boolean {
  return isNearTimelineBottom(scrollHeight, scrollTop, clientHeight, AT_END_TOLERANCE_PX);
}

/** Write `scrollTop` programmatically and record it (Ovis `put` / `byScript`). */
export function putTimelineScrollTop(
  el: ScrollContainerLike,
  state: TimelineScrollAnchorState,
  targetScrollTop: number,
): number {
  const maxScrollTop = maxScrollTopOf(el.scrollHeight, el.clientHeight);
  const clamped = Number.isFinite(targetScrollTop)
    ? Math.max(0, Math.min(maxScrollTop, targetScrollTop))
    : maxScrollTop;
  el.scrollTop = clamped;
  const applied = Number.isFinite(el.scrollTop) ? el.scrollTop : clamped;
  state.programmaticScrollTop = applied;
  state.lastScrollTop = applied;
  if (Number.isFinite(el.scrollHeight)) {
    state.lastScrollHeight = el.scrollHeight;
  }
  if (Number.isFinite(el.clientHeight) && el.clientHeight > 0) {
    state.lastClientHeight = el.clientHeight;
  }
  return applied;
}

/** Snap the container to the bottom and mark stickiness active. */
export function snapTimelineToBottom(
  el: ScrollContainerLike,
  state: TimelineScrollAnchorState,
): number {
  state.stuck = true;
  state.jumpingToBottom = false;
  state.wasHidden = false;
  const maxScrollTop = maxScrollTopOf(el.scrollHeight, el.clientHeight);
  el.scrollTop = Number.isFinite(el.scrollHeight) ? el.scrollHeight : maxScrollTop;
  const applied = Number.isFinite(el.scrollTop) ? el.scrollTop : maxScrollTop;
  state.programmaticScrollTop = applied;
  state.lastScrollTop = applied;
  if (Number.isFinite(el.scrollHeight)) {
    state.lastScrollHeight = el.scrollHeight;
  }
  if (Number.isFinite(el.clientHeight) && el.clientHeight > 0) {
    state.lastClientHeight = el.clientHeight;
  }
  return applied;
}

/**
 * Mark stickiness pending for an upcoming conversation switch or reset before
 * React has committed the new DOM heights.
 */
export function pinTimelineToBottomPending(state: TimelineScrollAnchorState): void {
  state.stuck = true;
  state.jumpingToBottom = false;
  state.lastScrollTop = null;
  state.lastScrollHeight = null;
  state.programmaticScrollTop = null;
}

/**
 * Prepare scroll state for a smooth user-triggered jump-to-bottom so intermediate
 * downward smooth-scroll frames do not falsely unstick or flash the Jump pill,
 * while an upward user gesture immediately cancels it.
 */
export function beginJumpToBottom(
  el: ScrollContainerLike,
  state: TimelineScrollAnchorState,
): void {
  state.stuck = true;
  state.jumpingToBottom = true;
  state.programmaticScrollTop = null;
  if (Number.isFinite(el.scrollTop)) {
    state.lastScrollTop = Math.max(0, el.scrollTop);
  }
  if (Number.isFinite(el.scrollHeight)) {
    state.lastScrollHeight = el.scrollHeight;
  }
  if (Number.isFinite(el.clientHeight) && el.clientHeight > 0) {
    state.lastClientHeight = el.clientHeight;
  }
}

/**
 * Stop residual touch momentum scrolling on coarse-pointer WebKit/iOS devices
 * before a programmatic scroll adjustment (adapted from Ovis `stopRoll`).
 */
export function stopScrollMomentum(el: { style?: { overflowY?: string } } | null | undefined): void {
  if (!el?.style) return;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  if (!window.matchMedia("(pointer: coarse)").matches) return;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (ua.includes("Chrome/")) return;
  el.style.overflowY = "hidden";
  window.requestAnimationFrame(() => {
    window.requestAnimationFrame(() => {
      if (el.style) el.style.overflowY = "";
    });
  });
}

export interface TimelineResizeAnchorInput {
  prevHeight: number | null;
  nextHeight: number;
  scrollTop: number;
  scrollHeight: number;
  stuck: boolean;
  prevScrollTop?: number | null;
  wasHidden?: boolean;
  thresholdPx?: number;
}

export interface TimelineResizeAnchorOutcome {
  /** Whether a resize between two valid positive heights occurred. */
  readonly resized: boolean;
  /** Whether scrollTop should be written to the container. */
  readonly shouldUpdateScroll: boolean;
  /** When true, caller should snap to bottom (`el.scrollTop = el.scrollHeight`). */
  readonly snapToBottom: boolean;
  /** Computed clamped scrollTop target in `[0, maxScrollTop]`. */
  readonly nextScrollTop: number;
  /** Updated observed clientHeight to store in ref (unchanged if nextHeight <= 0). */
  readonly nextClientHeight: number | null;
  /** Updated stick-to-bottom state. */
  readonly nextStuck: boolean;
  /** Whether the "Jump to bottom" button should be shown. */
  readonly showJump: boolean;
}

export function computeTimelineResizeAnchor({
  prevHeight,
  nextHeight,
  scrollTop,
  scrollHeight,
  stuck,
  prevScrollTop = null,
  wasHidden = false,
  thresholdPx = STICK_BOTTOM_THRESHOLD_PX,
}: TimelineResizeAnchorInput): TimelineResizeAnchorOutcome {
  const safeScrollHeight = Number.isFinite(scrollHeight) ? Math.max(0, scrollHeight) : 0;
  const safeScrollTop = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;

  // Ignore collapsed/offstage 0px measurements so hiding the WebView never corrupts scroll state.
  if (!Number.isFinite(nextHeight) || nextHeight <= 0) {
    return {
      resized: false,
      shouldUpdateScroll: false,
      snapToBottom: false,
      nextScrollTop: safeScrollTop,
      nextClientHeight: prevHeight,
      nextStuck: stuck,
      showJump: !stuck,
    };
  }

  const maxScrollTop = maxScrollTopOf(safeScrollHeight, nextHeight);

  // First valid positive height observation (mount or initial Offstage reveal): record baseline.
  if (prevHeight === null || !Number.isFinite(prevHeight) || prevHeight <= 0) {
    if (stuck) {
      return {
        resized: false,
        shouldUpdateScroll: true,
        snapToBottom: true,
        nextScrollTop: maxScrollTop,
        nextClientHeight: nextHeight,
        nextStuck: true,
        showJump: false,
      };
    }
    if (wasHidden && prevScrollTop !== null && Number.isFinite(prevScrollTop)) {
      const restored = Math.max(0, Math.min(maxScrollTop, prevScrollTop));
      const near = isNearTimelineBottom(safeScrollHeight, restored, nextHeight, thresholdPx);
      return {
        resized: true,
        shouldUpdateScroll: true,
        snapToBottom: false,
        nextScrollTop: restored,
        nextClientHeight: nextHeight,
        nextStuck: near,
        showJump: !near,
      };
    }
    return {
      resized: false,
      shouldUpdateScroll: false,
      snapToBottom: false,
      nextScrollTop: Math.min(safeScrollTop, maxScrollTop),
      nextClientHeight: nextHeight,
      nextStuck: false,
      showJump: true,
    };
  }

  // Offstage hide -> reveal (0 -> H): restore bottom-snap or pre-hide scrollTop even when H === prevHeight.
  if (wasHidden) {
    if (stuck) {
      return {
        resized: true,
        shouldUpdateScroll: true,
        snapToBottom: true,
        nextScrollTop: maxScrollTop,
        nextClientHeight: nextHeight,
        nextStuck: true,
        showJump: false,
      };
    }
    const delta = prevHeight - nextHeight;
    const baseScrollTop =
      prevScrollTop !== null && Number.isFinite(prevScrollTop)
        ? prevScrollTop
        : safeScrollTop;
    const nextScrollTop = Math.max(0, Math.min(maxScrollTop, baseScrollTop + delta));
    const near = isNearTimelineBottom(safeScrollHeight, nextScrollTop, nextHeight, thresholdPx);
    return {
      resized: true,
      shouldUpdateScroll: true,
      snapToBottom: false,
      nextScrollTop,
      nextClientHeight: nextHeight,
      nextStuck: near,
      showJump: !near,
    };
  }

  // Height unchanged: no resize anchoring needed.
  if (nextHeight === prevHeight) {
    return {
      resized: false,
      shouldUpdateScroll: false,
      snapToBottom: false,
      nextScrollTop: safeScrollTop,
      nextClientHeight: nextHeight,
      nextStuck: stuck,
      showJump: !stuck,
    };
  }

  // Pinned at bottom: snap immediately to bottom and stay pinned.
  if (stuck) {
    return {
      resized: true,
      shouldUpdateScroll: true,
      snapToBottom: true,
      nextScrollTop: maxScrollTop,
      nextClientHeight: nextHeight,
      nextStuck: true,
      showJump: false,
    };
  }

  // Scrolled up: shift scrollTop symmetrically by delta = prevHeight - nextHeight.
  // When the viewport grows back (delta < 0), browsers can clamp el.scrollTop down to
  // the new maxScrollTop before ResizeObserver/scroll fires. Recover the pre-clamp
  // scrollTop (capped at the previous maxScrollTop) so keyboard open+close leaves 0px offset.
  const delta = prevHeight - nextHeight;
  let baseScrollTop = safeScrollTop;
  if (
    delta < 0 &&
    prevScrollTop !== null &&
    Number.isFinite(prevScrollTop) &&
    safeScrollTop >= maxScrollTop - 1 &&
    prevScrollTop > safeScrollTop
  ) {
    const prevMaxScrollTop = maxScrollTopOf(safeScrollHeight, prevHeight);
    baseScrollTop = Math.min(prevScrollTop, prevMaxScrollTop);
  }

  const nextScrollTop = Math.max(0, Math.min(maxScrollTop, baseScrollTop + delta));
  const near = isNearTimelineBottom(safeScrollHeight, nextScrollTop, nextHeight, thresholdPx);

  return {
    resized: true,
    shouldUpdateScroll: true,
    snapToBottom: false,
    nextScrollTop,
    nextClientHeight: nextHeight,
    nextStuck: near,
    showJump: !near,
  };
}

export function applyTimelineResizeAnchor(
  el: ScrollContainerLike,
  state: TimelineScrollAnchorState,
  thresholdPx: number = STICK_BOTTOM_THRESHOLD_PX,
): TimelineResizeAnchorOutcome {
  const isHidden = !Number.isFinite(el.clientHeight) || el.clientHeight <= 0;
  const outcome = computeTimelineResizeAnchor({
    prevHeight: state.lastClientHeight,
    nextHeight: el.clientHeight,
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    stuck: state.stuck,
    prevScrollTop: state.lastScrollTop,
    wasHidden: state.wasHidden,
    thresholdPx,
  });

  if (isHidden) {
    state.wasHidden = true;
    return outcome;
  }

  state.wasHidden = false;
  state.lastClientHeight = outcome.nextClientHeight;
  state.stuck = outcome.nextStuck;
  if (outcome.nextStuck) {
    state.jumpingToBottom = false;
  }
  if (Number.isFinite(el.scrollHeight)) {
    state.lastScrollHeight = el.scrollHeight;
  }

  if (outcome.shouldUpdateScroll) {
    el.scrollTop = outcome.snapToBottom ? el.scrollHeight : outcome.nextScrollTop;
    const applied = Number.isFinite(el.scrollTop) ? el.scrollTop : outcome.nextScrollTop;
    state.programmaticScrollTop = applied;
    state.lastScrollTop = outcome.nextScrollTop;
  } else if (outcome.nextClientHeight !== null) {
    const maxScrollTop = maxScrollTopOf(el.scrollHeight, outcome.nextClientHeight);
    state.lastScrollTop = Math.max(0, Math.min(maxScrollTop, el.scrollTop));
  }

  return outcome;
}

export interface TimelineScrollHandleResult {
  readonly handledResize: boolean;
  readonly stuck: boolean;
  readonly showJump: boolean;
  readonly clearNewOutput: boolean;
}

export function handleTimelineScroll(
  el: ScrollContainerLike,
  state: TimelineScrollAnchorState,
  thresholdPx: number = STICK_BOTTOM_THRESHOLD_PX,
): TimelineScrollHandleResult {
  // Ignore scroll events fired while collapsed/offstage (clientHeight <= 0)
  // without mutating state so Flutter Offstage hiding never resets stickiness or scrollTop.
  if (!Number.isFinite(el.clientHeight) || el.clientHeight <= 0) {
    return {
      handledResize: false,
      stuck: state.stuck,
      showJump: !state.stuck,
      clearNewOutput: false,
    };
  }

  // Check Offstage reveal or clientHeight change BEFORE recomputing stickiness so a browser
  // firing `scroll` ahead of `ResizeObserver` never falsely unsticks or flashes "Jump to bottom".
  if (
    state.wasHidden ||
    (state.lastClientHeight !== null && el.clientHeight !== state.lastClientHeight)
  ) {
    const outcome = applyTimelineResizeAnchor(el, state, thresholdPx);
    return {
      handledResize: true,
      stuck: outcome.nextStuck,
      showJump: outcome.showJump,
      clearNewOutput: outcome.nextStuck,
    };
  }

  const safeScrollTop = Number.isFinite(el.scrollTop) ? Math.max(0, el.scrollTop) : 0;
  const maxScrollTop = maxScrollTopOf(el.scrollHeight, el.clientHeight);
  const clampedScrollTop = Math.min(maxScrollTop, safeScrollTop);

  // Smooth jump-to-bottom in progress: stay stuck while gliding downward,
  // but immediately cancel and unstick if the user scrolls upward.
  if (state.jumpingToBottom) {
    const interruptedUp =
      state.lastScrollTop !== null &&
      clampedScrollTop < state.lastScrollTop - USER_SCROLL_UP_EPSILON_PX;
    if (!interruptedUp) {
      const reached = isNearTimelineBottom(
        el.scrollHeight,
        clampedScrollTop,
        el.clientHeight,
        thresholdPx,
      );
      if (reached) {
        state.jumpingToBottom = false;
      }
      state.stuck = true;
      state.lastClientHeight = el.clientHeight;
      state.lastScrollHeight = el.scrollHeight;
      state.lastScrollTop = clampedScrollTop;
      return {
        handledResize: false,
        stuck: true,
        showJump: false,
        clearNewOutput: true,
      };
    }
    state.jumpingToBottom = false;
  }

  // Clear one-shot programmatic scroll echo marker (Ovis `byScript`).
  const isProgrammaticEcho =
    state.programmaticScrollTop !== null &&
    Math.abs(clampedScrollTop - state.programmaticScrollTop) <= SUBPIXEL_EPSILON_PX;
  state.programmaticScrollTop = null;

  // Content grew while pinned at bottom (Ovis `scroll.ts` end-follow guard):
  // if the user did not scroll upward, re-snap to bottom instead of falsely unsticking
  // when a scroll event arrives before ResizeObserver / React useLayoutEffect.
  if (
    state.stuck &&
    state.lastScrollHeight !== null &&
    Number.isFinite(el.scrollHeight) &&
    el.scrollHeight > state.lastScrollHeight + 1
  ) {
    const prevMax = maxScrollTopOf(state.lastScrollHeight, el.clientHeight);
    const prevTop = state.lastScrollTop ?? prevMax;
    const userScrolledUp =
      !isProgrammaticEcho &&
      clampedScrollTop < Math.min(prevTop, maxScrollTop) - USER_SCROLL_UP_EPSILON_PX;
    if (!userScrolledUp) {
      snapTimelineToBottom(el, state);
      return {
        handledResize: false,
        stuck: true,
        showJump: false,
        clearNewOutput: true,
      };
    }
  }

  const prevTop = state.lastScrollTop;
  state.lastClientHeight = el.clientHeight;
  if (Number.isFinite(el.scrollHeight)) {
    state.lastScrollHeight = el.scrollHeight;
  }
  const near = isNearTimelineBottom(
    el.scrollHeight,
    clampedScrollTop,
    el.clientHeight,
    thresholdPx,
  );
  // While unstuck (e.g. after scrolling up or prepending older history), do not re-stick
  // on programmatic echoes, content-growth ticks, or upward scrolls; only re-stick when
  // the user scrolls downward into the bottom threshold (or content is non-scrollable).
  let nextStuck: boolean;
  if (state.stuck) {
    nextStuck = near;
  } else if (maxScrollTop <= 0) {
    nextStuck = true;
  } else if (isProgrammaticEcho) {
    nextStuck = false;
  } else {
    const scrolledDown = prevTop === null || clampedScrollTop > prevTop + SUBPIXEL_EPSILON_PX;
    nextStuck = near && scrolledDown;
  }
  state.stuck = nextStuck;
  if (Number.isFinite(el.scrollTop)) {
    state.lastScrollTop = clampedScrollTop;
  }
  return {
    handledResize: false,
    stuck: nextStuck,
    showJump: maxScrollTop > 0 && !near,
    clearNewOutput: nextStuck,
  };
}

/**
 * Synchronize scroll position after content height changes (streaming tokens,
 * loaded images, markdown growth, or DOM commits) without jumping back to bottom
 * if the user scrolled up in the same frame before `onScroll` fired.
 */
export function syncTimelineBottomOnContentChange(
  el: ScrollContainerLike,
  state: TimelineScrollAnchorState,
  thresholdPx: number = STICK_BOTTOM_THRESHOLD_PX,
): TimelineScrollHandleResult {
  if (!Number.isFinite(el.clientHeight) || el.clientHeight <= 0) {
    return {
      handledResize: false,
      stuck: state.stuck,
      showJump: !state.stuck,
      clearNewOutput: false,
    };
  }

  if (
    state.wasHidden ||
    (state.lastClientHeight !== null && el.clientHeight !== state.lastClientHeight)
  ) {
    const outcome = applyTimelineResizeAnchor(el, state, thresholdPx);
    if (!outcome.nextStuck) {
      return {
        handledResize: outcome.resized,
        stuck: false,
        showJump: outcome.showJump,
        clearNewOutput: false,
      };
    }
  }

  const maxScrollTop = maxScrollTopOf(el.scrollHeight, el.clientHeight);
  const safeScrollTop = Number.isFinite(el.scrollTop)
    ? Math.max(0, Math.min(maxScrollTop, el.scrollTop))
    : 0;

  if (!state.stuck) {
    state.lastClientHeight = el.clientHeight;
    if (Number.isFinite(el.scrollHeight)) {
      state.lastScrollHeight = el.scrollHeight;
    }
    const near = isNearTimelineBottom(
      el.scrollHeight,
      safeScrollTop,
      el.clientHeight,
      thresholdPx,
    );
    return {
      handledResize: false,
      stuck: false,
      showJump: !near,
      clearNewOutput: false,
    };
  }

  // Respect a user upward scroll that occurred in the same frame before `onScroll` ran.
  if (
    state.lastScrollTop !== null &&
    !state.jumpingToBottom &&
    safeScrollTop < Math.min(state.lastScrollTop, maxScrollTop) - USER_SCROLL_UP_EPSILON_PX &&
    !isNearTimelineBottom(el.scrollHeight, safeScrollTop, el.clientHeight, thresholdPx)
  ) {
    state.stuck = false;
    state.lastClientHeight = el.clientHeight;
    if (Number.isFinite(el.scrollHeight)) {
      state.lastScrollHeight = el.scrollHeight;
    }
    state.lastScrollTop = safeScrollTop;
    return {
      handledResize: false,
      stuck: false,
      showJump: true,
      clearNewOutput: false,
    };
  }

  snapTimelineToBottom(el, state);
  return {
    handledResize: false,
    stuck: true,
    showJump: false,
    clearNewOutput: true,
  };
}

export interface PrependScrollAnchor {
  readonly prevScrollHeight: number;
  readonly prevScrollTop: number;
  readonly prevClientHeight: number;
}

export interface PrependScrollAnchorNext {
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly scrollTop: number;
  /** Optional viewport-relative shift (`nextRect.top - prevRect.top`) of an anchored DOM block. */
  readonly anchorShiftPx?: number | null;
}

export interface PrependScrollAnchorOutcome {
  readonly applied: boolean;
  readonly delta: number;
  readonly nextScrollTop: number;
  readonly nextStuck: boolean;
  readonly showJump: boolean;
}

export function capturePrependScrollAnchor(
  el: ScrollContainerLike | null | undefined,
): PrependScrollAnchor | null {
  if (!el || !Number.isFinite(el.clientHeight) || el.clientHeight <= 0) {
    return null;
  }
  const prevScrollHeight = Number.isFinite(el.scrollHeight) ? Math.max(0, el.scrollHeight) : 0;
  const maxScrollTop = maxScrollTopOf(prevScrollHeight, el.clientHeight);
  const prevScrollTop = Number.isFinite(el.scrollTop)
    ? Math.max(0, Math.min(maxScrollTop, el.scrollTop))
    : 0;
  return {
    prevScrollHeight,
    prevScrollTop,
    prevClientHeight: el.clientHeight,
  };
}

export function computePrependScrollAnchor(
  anchor: PrependScrollAnchor,
  next: PrependScrollAnchorNext,
  thresholdPx: number = STICK_BOTTOM_THRESHOLD_PX,
): PrependScrollAnchorOutcome {
  const safeScrollTop = Number.isFinite(next.scrollTop) ? Math.max(0, next.scrollTop) : 0;
  if (!Number.isFinite(next.clientHeight) || next.clientHeight <= 0 || !Number.isFinite(next.scrollHeight)) {
    return {
      applied: false,
      delta: 0,
      nextScrollTop: safeScrollTop,
      nextStuck: false,
      showJump: true,
    };
  }

  const maxScrollTop = maxScrollTopOf(next.scrollHeight, next.clientHeight);
  const hasAnchorShift =
    next.anchorShiftPx !== undefined &&
    next.anchorShiftPx !== null &&
    Number.isFinite(next.anchorShiftPx) &&
    next.anchorShiftPx > 0;
  const delta = hasAnchorShift
    ? next.anchorShiftPx!
    : next.scrollHeight - anchor.prevScrollHeight;

  if (!Number.isFinite(delta) || delta <= 0) {
    const clamped = Math.max(0, Math.min(maxScrollTop, safeScrollTop));
    const near = isNearTimelineBottom(next.scrollHeight, clamped, next.clientHeight, thresholdPx);
    return {
      applied: false,
      delta: 0,
      nextScrollTop: clamped,
      nextStuck: maxScrollTop <= 0 ? true : near,
      showJump: maxScrollTop > 0 && !near,
    };
  }

  const baseScrollTop = hasAnchorShift ? safeScrollTop : Math.max(0, anchor.prevScrollTop);
  const nextScrollTop = Math.max(0, Math.min(maxScrollTop, baseScrollTop + delta));
  const near = isNearTimelineBottom(next.scrollHeight, nextScrollTop, next.clientHeight, thresholdPx);
  const nextStuck = maxScrollTop <= 0;

  return {
    applied: true,
    delta,
    nextScrollTop,
    nextStuck,
    showJump: maxScrollTop > 0 && !near,
  };
}

export function applyPrependScrollAnchor(
  el: ScrollContainerLike,
  anchor: PrependScrollAnchor,
  state?: TimelineScrollAnchorState | null,
  options?: { anchorShiftPx?: number | null; thresholdPx?: number },
): PrependScrollAnchorOutcome {
  const outcome = computePrependScrollAnchor(
    anchor,
    {
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollTop: el.scrollTop,
      anchorShiftPx: options?.anchorShiftPx,
    },
    options?.thresholdPx ?? STICK_BOTTOM_THRESHOLD_PX,
  );

  if (outcome.applied) {
    if (state) {
      state.stuck = outcome.nextStuck;
      state.jumpingToBottom = false;
      putTimelineScrollTop(el, state, outcome.nextScrollTop);
    } else {
      el.scrollTop = outcome.nextScrollTop;
    }
  } else if (state && Number.isFinite(el.clientHeight) && el.clientHeight > 0) {
    state.lastClientHeight = el.clientHeight;
    if (Number.isFinite(el.scrollHeight)) {
      state.lastScrollHeight = el.scrollHeight;
    }
  }

  return outcome;
}

export interface ViewportScrollTarget {
  scrollTop?: number;
  scrollLeft?: number;
}

export interface ViewportScrollWindow {
  readonly scrollX?: number;
  readonly scrollY?: number;
  scrollTo?: (x: number, y: number) => void;
}

/**
 * Reset outer document scroll drift (e.g. iOS WKWebView focus-scroll on textarea)
 * so the fixed `.shell` is never offset vertically or horizontally.
 */
export function resetOuterDocumentScroll(
  root: ViewportScrollTarget | null | undefined,
  win: ViewportScrollWindow,
  body?: ViewportScrollTarget | null,
): boolean {
  const drifted =
    (win.scrollY ?? 0) !== 0 ||
    (win.scrollX ?? 0) !== 0 ||
    (root?.scrollTop ?? 0) !== 0 ||
    (root?.scrollLeft ?? 0) !== 0 ||
    (body?.scrollTop ?? 0) !== 0 ||
    (body?.scrollLeft ?? 0) !== 0;
  if (!drifted) return false;
  win.scrollTo?.(0, 0);
  if (root && typeof root.scrollTop === "number" && root.scrollTop !== 0) {
    root.scrollTop = 0;
  }
  if (root && typeof root.scrollLeft === "number" && root.scrollLeft !== 0) {
    root.scrollLeft = 0;
  }
  if (body && typeof body.scrollTop === "number" && body.scrollTop !== 0) {
    body.scrollTop = 0;
  }
  if (body && typeof body.scrollLeft === "number" && body.scrollLeft !== 0) {
    body.scrollLeft = 0;
  }
  return true;
}
