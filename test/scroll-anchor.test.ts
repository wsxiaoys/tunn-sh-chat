import { describe, expect, it } from "bun:test";
import { syncViewportHeight, type ViewportStyleTarget } from "../web/src/App.tsx";
import {
  applyTimelineResizeAnchor,
  computeTimelineResizeAnchor,
  createTimelineScrollAnchorState,
  handleTimelineScroll,
  isNearTimelineBottom,
  resetOuterDocumentScroll,
  STICK_BOTTOM_THRESHOLD_PX,
  type ScrollContainerLike,
} from "../web/src/scroll-anchor.ts";

/**
 * Simulates a real browser scroll container whose `scrollTop` clamps to
 * `[0, Math.max(0, scrollHeight - clientHeight)]` both on writes and whenever
 * `clientHeight` or `scrollHeight` changes (just like Chromium/WebKit layout).
 */
class MockTimelineElement implements ScrollContainerLike {
  private _scrollTop: number;
  private _scrollHeight: number;
  private _clientHeight: number;

  constructor(opts: { scrollHeight: number; clientHeight: number; scrollTop?: number }) {
    this._scrollHeight = opts.scrollHeight;
    this._clientHeight = opts.clientHeight;
    this._scrollTop = 0;
    this.scrollTop = opts.scrollTop ?? this.maxScrollTop;
  }

  get maxScrollTop(): number {
    return Math.max(0, this._scrollHeight - this._clientHeight);
  }

  get scrollHeight(): number {
    return this._scrollHeight;
  }

  set scrollHeight(value: number) {
    this._scrollHeight = value;
    this._scrollTop = Math.max(0, Math.min(this.maxScrollTop, this._scrollTop));
  }

  get clientHeight(): number {
    return this._clientHeight;
  }

  set clientHeight(value: number) {
    this._clientHeight = value;
    this._scrollTop = Math.max(0, Math.min(this.maxScrollTop, this._scrollTop));
  }

  get scrollTop(): number {
    return this._scrollTop;
  }

  set scrollTop(value: number) {
    this._scrollTop = Math.max(0, Math.min(this.maxScrollTop, value));
  }
}

function createFakeRoot(opts: { scrollTop?: number; scrollLeft?: number } = {}) {
  const props = new Map<string, string>();
  const root: ViewportStyleTarget = {
    scrollTop: opts.scrollTop ?? 0,
    scrollLeft: opts.scrollLeft ?? 0,
    style: {
      setProperty(property: string, value: string) {
        props.set(property, value);
      },
      removeProperty(property: string) {
        const prev = props.get(property) ?? "";
        props.delete(property);
        return prev;
      },
    },
  };
  return { root, props };
}

describe("computeTimelineResizeAnchor & applyTimelineResizeAnchor", () => {
  it("keeps bottom-pinned timeline snapped to bottom when viewport shrinks and grows", () => {
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 1300 });
    const state = createTimelineScrollAnchorState(true);

    // Mount baseline
    applyTimelineResizeAnchor(el, state);
    expect(state.lastClientHeight).toBe(700);
    expect(state.stuck).toBe(true);
    expect(el.scrollTop).toBe(1300);

    // Keyboard opens: clientHeight drops from 700 -> 380
    el.clientHeight = 380;
    const shrink = applyTimelineResizeAnchor(el, state);
    expect(shrink.resized).toBe(true);
    expect(shrink.snapToBottom).toBe(true);
    expect(shrink.nextStuck).toBe(true);
    expect(shrink.showJump).toBe(false);
    expect(el.scrollTop).toBe(1620); // 2000 - 380
    expect(state.stuck).toBe(true);
    expect(state.lastClientHeight).toBe(380);

    // Keyboard closes: clientHeight returns 380 -> 700
    el.clientHeight = 700;
    const grow = applyTimelineResizeAnchor(el, state);
    expect(grow.resized).toBe(true);
    expect(grow.nextStuck).toBe(true);
    expect(grow.showJump).toBe(false);
    expect(el.scrollTop).toBe(1300);
  });

  it("pushes a short previously non-scrollable timeline to bottom when keyboard makes it scrollable", () => {
    const el = new MockTimelineElement({ scrollHeight: 520, clientHeight: 700, scrollTop: 0 });
    const state = createTimelineScrollAnchorState(true);
    applyTimelineResizeAnchor(el, state);
    expect(el.scrollTop).toBe(0);

    // Keyboard opens: 700 -> 360, now 520 > 360 so maxScrollTop = 160
    el.clientHeight = 360;
    const outcome = applyTimelineResizeAnchor(el, state);
    expect(outcome.resized).toBe(true);
    expect(outcome.nextStuck).toBe(true);
    expect(outcome.showJump).toBe(false);
    expect(el.scrollTop).toBe(160);
  });

  it("shifts scrolled-up timeline symmetrically on shrink and grow with zero offset", () => {
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 850 });
    const state = createTimelineScrollAnchorState(false);
    applyTimelineResizeAnchor(el, state);
    const initialBottomVisibleY = el.scrollTop + el.clientHeight; // 1550

    // Multi-step keyboard open: 700 -> 560 -> 380
    for (const nextH of [560, 380]) {
      el.clientHeight = nextH;
      const out = applyTimelineResizeAnchor(el, state);
      expect(out.resized).toBe(true);
      expect(out.nextStuck).toBe(false);
      expect(out.showJump).toBe(true);
      expect(el.scrollTop + el.clientHeight).toBe(initialBottomVisibleY);
    }
    expect(el.scrollTop).toBe(1170); // 850 + 320

    // Multi-step keyboard close: 380 -> 520 -> 700
    for (const nextH of [520, 700]) {
      el.clientHeight = nextH;
      const out = applyTimelineResizeAnchor(el, state);
      expect(out.resized).toBe(true);
      expect(out.nextStuck).toBe(false);
      expect(out.showJump).toBe(true);
      expect(el.scrollTop + el.clientHeight).toBe(initialBottomVisibleY);
    }
    expect(el.scrollTop).toBe(850); // Exact 0px offset!
  });

  it("leaves zero offset when scrolled near bottom and browser clamps scrollTop during keyboard close", () => {
    // User scrolled up 150px from bottom (>= 80px threshold, so stuck=false)
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 1150 });
    const state = createTimelineScrollAnchorState(false);
    applyTimelineResizeAnchor(el, state);

    // Keyboard opens: 700 -> 380 (delta = +320), scrollTop becomes 1470 (> closed maxScrollTop 1300)
    el.clientHeight = 380;
    applyTimelineResizeAnchor(el, state);
    expect(el.scrollTop).toBe(1470);
    expect(state.lastScrollTop).toBe(1470);

    // Keyboard closes: 380 -> 700. Browser layout IMMEDIATELY clamps el.scrollTop from 1470 -> 1300!
    el.clientHeight = 700;
    expect(el.scrollTop).toBe(1300); // Browser pre-clamped!

    // Resize anchor recovers pre-clamp scrollTop (1470) and shifts by -320 -> exact 1150!
    const grow = applyTimelineResizeAnchor(el, state);
    expect(grow.resized).toBe(true);
    expect(el.scrollTop).toBe(1150);
    expect(grow.nextStuck).toBe(false);
    expect(grow.showJump).toBe(true);
  });

  it("clamps scrolled-up anchor to [0, maxScrollTop] and restores stuck when full content fits", () => {
    const el = new MockTimelineElement({ scrollHeight: 650, clientHeight: 350, scrollTop: 50 });
    const state = createTimelineScrollAnchorState(false);
    applyTimelineResizeAnchor(el, state);

    // Viewport grows to 700: entire timeline fits (maxScrollTop = 0, distance < 80)
    el.clientHeight = 700;
    const grow = applyTimelineResizeAnchor(el, state);
    expect(grow.resized).toBe(true);
    expect(el.scrollTop).toBe(0);
    expect(grow.nextStuck).toBe(true);
    expect(grow.showJump).toBe(false);
  });

  it("ignores collapsed 0px Offstage heights without corrupting baseline and snaps on reveal", () => {
    const state = createTimelineScrollAnchorState(true);
    const hidden = computeTimelineResizeAnchor({
      prevHeight: null,
      nextHeight: 0,
      scrollTop: 0,
      scrollHeight: 1200,
      stuck: true,
    });
    expect(hidden.resized).toBe(false);
    expect(hidden.nextClientHeight).toBe(null);

    // Reveal from 0 -> 700 snaps to bottom
    const el = new MockTimelineElement({ scrollHeight: 1200, clientHeight: 700, scrollTop: 0 });
    const revealed = applyTimelineResizeAnchor(el, state);
    expect(revealed.snapToBottom).toBe(true);
    expect(el.scrollTop).toBe(500);
    expect(state.lastClientHeight).toBe(700);

    // Temporarily hidden (700 -> 0) preserves lastClientHeight = 700
    el.clientHeight = 0;
    const collapsed = applyTimelineResizeAnchor(el, state);
    expect(collapsed.resized).toBe(false);
    expect(state.lastClientHeight).toBe(700);
  });
});

describe("handleTimelineScroll resize-before-scroll race guard", () => {
  it("keeps bottom-pinned timeline stuck when scroll fires before ResizeObserver on shrink", () => {
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 1300 });
    const state = createTimelineScrollAnchorState(true);
    applyTimelineResizeAnchor(el, state);

    // Viewport shrinks 700 -> 380, leaving stale scrollTop=1300 (distance=320 >= 80!)
    el.clientHeight = 380;
    expect(isNearTimelineBottom(el.scrollHeight, el.scrollTop, el.clientHeight)).toBe(false);

    // Browser fires scroll event BEFORE ResizeObserver
    const scrollRes = handleTimelineScroll(el, state);
    expect(scrollRes.handledResize).toBe(true);
    expect(scrollRes.stuck).toBe(true);
    expect(scrollRes.showJump).toBe(false);
    expect(scrollRes.clearNewOutput).toBe(true);
    expect(el.scrollTop).toBe(1620); // Snapped to bottom!
    expect(state.stuck).toBe(true);
    expect(state.lastClientHeight).toBe(380);

    // Subsequent ResizeObserver callback is a clean no-op
    const roRes = applyTimelineResizeAnchor(el, state);
    expect(roRes.resized).toBe(false);
    expect(el.scrollTop).toBe(1620);

    // Subsequent programmatic scroll event confirms stuck=true
    const followUp = handleTimelineScroll(el, state);
    expect(followUp.handledResize).toBe(false);
    expect(followUp.stuck).toBe(true);
    expect(followUp.showJump).toBe(false);
  });

  it("anchors scrolled-up timeline when scroll fires before ResizeObserver on shrink and grow", () => {
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 900 });
    const state = createTimelineScrollAnchorState(false);
    applyTimelineResizeAnchor(el, state);

    // Shrink 700 -> 400 with scroll firing first
    el.clientHeight = 400;
    const shrinkScroll = handleTimelineScroll(el, state);
    expect(shrinkScroll.handledResize).toBe(true);
    expect(el.scrollTop).toBe(1200);
    expect(shrinkScroll.stuck).toBe(false);
    expect(shrinkScroll.showJump).toBe(true);

    // ResizeObserver arrives later -> no-op
    expect(applyTimelineResizeAnchor(el, state).resized).toBe(false);

    // Grow 400 -> 700 with scroll firing first
    el.clientHeight = 700;
    const growScroll = handleTimelineScroll(el, state);
    expect(growScroll.handledResize).toBe(true);
    expect(el.scrollTop).toBe(900); // Exact 0px offset!
    expect(growScroll.stuck).toBe(false);
    expect(growScroll.showJump).toBe(true);
  });

  it("guards handleTimelineScroll when clientHeight <= 0 or NaN without mutating state", () => {
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 1300 });
    const state = createTimelineScrollAnchorState(true);
    applyTimelineResizeAnchor(el, state);

    const snapshot = { ...state };
    el.clientHeight = 0;
    el.scrollTop = 0;
    const zeroRes = handleTimelineScroll(el, state);
    expect(zeroRes).toEqual({
      handledResize: false,
      stuck: true,
      showJump: false,
      clearNewOutput: false,
    });
    expect(state).toEqual(snapshot);

    const nanEl: ScrollContainerLike = { scrollTop: 0, scrollHeight: 2000, clientHeight: Number.NaN };
    const nanRes = handleTimelineScroll(nanEl, state);
    expect(nanRes.handledResize).toBe(false);
    expect(state).toEqual(snapshot);
  });

  it("restores bottom-snap across Offstage H -> 0 -> H reveal even when H === prevHeight", () => {
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 1300 });
    const state = createTimelineScrollAnchorState(true);
    applyTimelineResizeAnchor(el, state);

    // Offstage(offstage: true): clientHeight collapses to 0 and WebView clamps scrollTop to 0
    el.clientHeight = 0;
    el.scrollTop = 0;
    handleTimelineScroll(el, state);
    applyTimelineResizeAnchor(el, state);
    expect(state.wasHidden).toBe(true);
    expect(state.stuck).toBe(true);
    expect(state.lastClientHeight).toBe(700);
    expect(state.lastScrollTop).toBe(1300);

    // Offstage(offstage: false): clientHeight reveals back to exact same H = 700 with scrollTop still 0
    el.clientHeight = 700;
    el.scrollTop = 0;
    const reveal = applyTimelineResizeAnchor(el, state);
    expect(reveal.resized).toBe(true);
    expect(reveal.snapToBottom).toBe(true);
    expect(reveal.nextStuck).toBe(true);
    expect(reveal.showJump).toBe(false);
    expect(el.scrollTop).toBe(1300);
    expect(state.wasHidden).toBe(false);
    expect(state.stuck).toBe(true);
  });

  it("restores non-zero scrolled-up lastScrollTop across Offstage H -> 0 -> H reveal (both ResizeObserver and scroll-first)", () => {
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 850 });
    const state = createTimelineScrollAnchorState(false);
    applyTimelineResizeAnchor(el, state);

    // Hide: H -> 0 with browser resetting scrollTop to 0
    el.clientHeight = 0;
    el.scrollTop = 0;
    applyTimelineResizeAnchor(el, state);
    handleTimelineScroll(el, state);
    expect(state.wasHidden).toBe(true);
    expect(state.stuck).toBe(false);
    expect(state.lastScrollTop).toBe(850);

    // Reveal: 0 -> 700 with scrollTop still 0 (ResizeObserver fires first)
    el.clientHeight = 700;
    el.scrollTop = 0;
    const reveal = applyTimelineResizeAnchor(el, state);
    expect(reveal.resized).toBe(true);
    expect(reveal.snapToBottom).toBe(false);
    expect(reveal.nextStuck).toBe(false);
    expect(reveal.showJump).toBe(true);
    expect(el.scrollTop).toBe(850);
    expect(state.wasHidden).toBe(false);

    // Second hide -> reveal where scroll event fires BEFORE ResizeObserver
    el.clientHeight = 0;
    el.scrollTop = 0;
    applyTimelineResizeAnchor(el, state);
    expect(state.wasHidden).toBe(true);

    el.clientHeight = 700;
    el.scrollTop = 0;
    const scrollReveal = handleTimelineScroll(el, state);
    expect(scrollReveal.handledResize).toBe(true);
    expect(scrollReveal.stuck).toBe(false);
    expect(scrollReveal.showJump).toBe(true);
    expect(el.scrollTop).toBe(850);
    expect(state.wasHidden).toBe(false);
  });

  it("tracks normal user scrolling accurately when clientHeight is unchanged", () => {
    expect(STICK_BOTTOM_THRESHOLD_PX).toBe(80);
    const el = new MockTimelineElement({ scrollHeight: 2000, clientHeight: 700, scrollTop: 1300 });
    const state = createTimelineScrollAnchorState(true);
    applyTimelineResizeAnchor(el, state);

    // User scrolls up 200px (distance = 200 >= 80)
    el.scrollTop = 1100;
    const up = handleTimelineScroll(el, state);
    expect(up.handledResize).toBe(false);
    expect(up.stuck).toBe(false);
    expect(up.showJump).toBe(true);
    expect(up.clearNewOutput).toBe(false);
    expect(state.lastScrollTop).toBe(1100);

    // User scrolls back within 79px of bottom (distance = 79 < 80)
    el.scrollTop = 1221;
    const down = handleTimelineScroll(el, state);
    expect(down.handledResize).toBe(false);
    expect(down.stuck).toBe(true);
    expect(down.showJump).toBe(false);
    expect(down.clearNewOutput).toBe(true);
  });
});

describe("resetOuterDocumentScroll & syncViewportHeight", () => {
  it("calls window.scrollTo(0, 0) and zeroes document scroll drift when window or root scrolled", () => {
    const calls: Array<[number, number]> = [];
    const { root, props } = createFakeRoot({ scrollTop: 48, scrollLeft: 12 });
    const body = { scrollTop: 24, scrollLeft: 0 };
    const win = {
      innerHeight: 844,
      scrollX: 12,
      scrollY: 164,
      visualViewport: { height: 460, offsetTop: 0 },
      scrollTo(x: number, y: number) {
        calls.push([x, y]);
        this.scrollX = x;
        this.scrollY = y;
      },
    };

    syncViewportHeight(root, win, body);

    expect(calls).toEqual([[0, 0]]);
    expect(win.scrollX).toBe(0);
    expect(win.scrollY).toBe(0);
    expect(root.scrollTop).toBe(0);
    expect(root.scrollLeft).toBe(0);
    expect(body.scrollTop).toBe(0);
    expect(props.get("--app-height")).toBe("460px");
    expect(props.get("--app-top")).toBe("0px");
  });

  it("resets when only documentElement.scrollTop is non-zero", () => {
    const calls: Array<[number, number]> = [];
    const root = { scrollTop: 32, scrollLeft: 0 };
    const win = {
      scrollX: 0,
      scrollY: 0,
      scrollTo(x: number, y: number) {
        calls.push([x, y]);
      },
    };

    expect(resetOuterDocumentScroll(root, win)).toBe(true);
    expect(calls).toEqual([[0, 0]]);
    expect(root.scrollTop).toBe(0);
  });

  it("is a no-op when outer document scroll is already at (0, 0)", () => {
    const calls: Array<[number, number]> = [];
    const root = { scrollTop: 0, scrollLeft: 0 };
    const body = { scrollTop: 0, scrollLeft: 0 };
    const win = {
      scrollX: 0,
      scrollY: 0,
      scrollTo(x: number, y: number) {
        calls.push([x, y]);
      },
    };

    expect(resetOuterDocumentScroll(root, win, body)).toBe(false);
    expect(calls).toEqual([]);
  });
});
