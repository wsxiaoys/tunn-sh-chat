export const STICK_BOTTOM_THRESHOLD_PX = 80;

export interface ScrollContainerLike {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

export interface TimelineScrollAnchorState {
  stuck: boolean;
  lastClientHeight: number | null;
  lastScrollTop: number | null;
  wasHidden: boolean;
}

export function createTimelineScrollAnchorState(
  stuck = true,
): TimelineScrollAnchorState {
  return {
    stuck,
    lastClientHeight: null,
    lastScrollTop: null,
    wasHidden: false,
  };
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
  return scrollHeight - scrollTop - clientHeight < thresholdPx;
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

  const maxScrollTop = Math.max(0, safeScrollHeight - nextHeight);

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
    const prevMaxScrollTop = Math.max(0, safeScrollHeight - prevHeight);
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

  if (outcome.shouldUpdateScroll) {
    el.scrollTop = outcome.snapToBottom ? el.scrollHeight : outcome.nextScrollTop;
    state.lastScrollTop = outcome.nextScrollTop;
  } else if (outcome.nextClientHeight !== null) {
    const maxScrollTop = Math.max(0, el.scrollHeight - outcome.nextClientHeight);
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

  state.lastClientHeight = el.clientHeight;
  const near = isNearTimelineBottom(
    el.scrollHeight,
    el.scrollTop,
    el.clientHeight,
    thresholdPx,
  );
  state.stuck = near;
  if (Number.isFinite(el.scrollTop)) {
    const maxScrollTop = Number.isFinite(el.scrollHeight)
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : Number.POSITIVE_INFINITY;
    state.lastScrollTop = Math.max(0, Math.min(maxScrollTop, el.scrollTop));
  }
  return {
    handledResize: false,
    stuck: near,
    showJump: !near,
    clearNewOutput: near,
  };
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
