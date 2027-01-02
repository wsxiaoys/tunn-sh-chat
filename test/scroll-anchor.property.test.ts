import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  applyPrependScrollAnchor,
  applyTimelineResizeAnchor,
  AT_END_TOLERANCE_PX,
  beginJumpToBottom,
  capturePrependScrollAnchor,
  computePrependScrollAnchor,
  createTimelineScrollAnchorState,
  distanceFromBottom,
  handleTimelineScroll,
  isAtTimelineEnd,
  isNearTimelineBottom,
  maxScrollTopOf,
  pinTimelineToBottomPending,
  snapTimelineToBottom,
  STICK_BOTTOM_THRESHOLD_PX,
  syncTimelineBottomOnContentChange,
  USER_SCROLL_UP_EPSILON_PX,
  type ScrollContainerLike,
} from "../web/src/scroll-anchor.ts";

const SEED = 670_101;
const NUM_RUNS = 200;

/**
 * Browser-like scroll container with configurable DPR sub-pixel quantization
 * (e.g. 2x / 3x / 1.5x DPR where writing `scrollTop` can round down by up to `1 / dpr`).
 */
class DprScrollContainer implements ScrollContainerLike {
  private _scrollTop: number;
  private _scrollHeight: number;
  private _clientHeight: number;
  readonly dpr: number;

  constructor(opts: {
    scrollHeight: number;
    clientHeight: number;
    scrollTop?: number;
    dpr?: number;
  }) {
    this._scrollHeight = opts.scrollHeight;
    this._clientHeight = opts.clientHeight;
    this.dpr = opts.dpr ?? 1;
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
    this._scrollHeight = Math.max(0, value);
    this._scrollTop = Math.max(0, Math.min(this.maxScrollTop, this._scrollTop));
  }

  get clientHeight(): number {
    return this._clientHeight;
  }

  set clientHeight(value: number) {
    this._clientHeight = Math.max(0, value);
    this._scrollTop = Math.max(0, Math.min(this.maxScrollTop, this._scrollTop));
  }

  get scrollTop(): number {
    return this._scrollTop;
  }

  set scrollTop(value: number) {
    const clamped = Math.max(0, Math.min(this.maxScrollTop, value));
    // Simulate fractional browser scrollTop quantization under high-DPR / zoom
    this._scrollTop = this.dpr > 1 ? Math.floor(clamped * this.dpr) / this.dpr : clamped;
  }

  /** Force an exact unquantized fractional scrollTop (e.g., sub-pixel browser drift). */
  setRawScrollTop(value: number): void {
    this._scrollTop = Math.max(0, Math.min(this.maxScrollTop, value));
  }
}

type ScrollAction =
  | { kind: "growContent"; delta: number; scrollBeforeSync: boolean }
  | { kind: "shrinkContent"; delta: number }
  | { kind: "userScrollUp"; delta: number }
  | { kind: "userScrollDown"; delta: number }
  | { kind: "subpixelJitter"; offset: number }
  | { kind: "resize"; nextHeight: number; scrollFirst: boolean }
  | { kind: "prepend"; delta: number; simultaneousBottomGrowth: number; useAnchorShift: boolean }
  | { kind: "offstageCycle"; revealHeight: number; scrollFirst: boolean }
  | { kind: "jumpToBottom"; frames: number; interruptUpDelta: number | null };

const actionArb: fc.Arbitrary<ScrollAction> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("growContent" as const),
      delta: fc.double({ min: 1, max: 600, noNaN: true }),
      scrollBeforeSync: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("shrinkContent" as const),
      delta: fc.double({ min: 1, max: 400, noNaN: true }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("userScrollUp" as const),
      delta: fc.double({ min: 5, max: 900, noNaN: true }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("userScrollDown" as const),
      delta: fc.double({ min: 5, max: 900, noNaN: true }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("subpixelJitter" as const),
      offset: fc.double({ min: -0.95, max: 0.95, noNaN: true }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("resize" as const),
      nextHeight: fc.integer({ min: 220, max: 1_100 }),
      scrollFirst: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("prepend" as const),
      delta: fc.double({ min: 10, max: 1_200, noNaN: true }),
      simultaneousBottomGrowth: fc.double({ min: 0, max: 300, noNaN: true }),
      useAnchorShift: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("offstageCycle" as const),
      revealHeight: fc.integer({ min: 300, max: 950 }),
      scrollFirst: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("jumpToBottom" as const),
      frames: fc.integer({ min: 1, max: 6 }),
      interruptUpDelta: fc.option(fc.double({ min: 10, max: 300, noNaN: true }), { nil: null }),
    }),
  },
);

describe("scroll-anchor property invariants", () => {
  it("never falsely unsticks at bottom under arbitrary sub-pixel DPR rounding", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 200, max: 1_400 }),
        fc.double({ min: 0, max: 20_000, noNaN: true }),
        fc.constantFrom(1, 1.25, 1.5, 2, 3),
        fc.double({ min: 0, max: 0.999, noNaN: true }),
        (clientHeight, extraHeight, dpr, subpixelShortfall) => {
          const scrollHeight = clientHeight + extraHeight;
          const maxTop = maxScrollTopOf(scrollHeight, clientHeight);
          const quantizedTop = Math.max(0, Math.floor((maxTop - subpixelShortfall) * dpr) / dpr);

          // Within < 1px (or DPR step) of bottom, both near-bottom and at-end hold
          if (maxTop - quantizedTop < 1) {
            expect(distanceFromBottom(scrollHeight, quantizedTop, clientHeight)).toBe(0);
          }
          expect(isNearTimelineBottom(scrollHeight, quantizedTop, clientHeight)).toBe(true);
          expect(isAtTimelineEnd(scrollHeight, quantizedTop, clientHeight)).toBe(true);

          // Negative overscroll past bottom or top never produces NaN or negative distance
          expect(distanceFromBottom(scrollHeight, maxTop + 25, clientHeight)).toBe(0);
          expect(isAtTimelineEnd(scrollHeight, maxTop + 25, clientHeight)).toBe(true);
          expect(distanceFromBottom(scrollHeight, -15, clientHeight)).toBeGreaterThanOrEqual(0);
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it("preserves exact visual offset on prepend across arbitrary heights, scroll positions, and simultaneous bottom growth", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 240, max: 1_200 }),
        fc.integer({ min: 300, max: 8_000 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 1, max: 4_000, noNaN: true }),
        fc.double({ min: 0, max: 1_000, noNaN: true }),
        fc.boolean(),
        (clientHeight, initialScrollHeight, scrollFrac, prependDelta, bottomGrowth, useAnchorShift) => {
          const initialMax = maxScrollTopOf(initialScrollHeight, clientHeight);
          const prevScrollTop = initialMax * scrollFrac;
          const el = new DprScrollContainer({
            scrollHeight: initialScrollHeight,
            clientHeight,
            scrollTop: prevScrollTop,
            dpr: 1,
          });
          const state = createTimelineScrollAnchorState(false);
          applyTimelineResizeAnchor(el, state);

          const anchor = capturePrependScrollAnchor(el)!;
          expect(anchor).not.toBeNull();

          // Apply prepend (plus optional simultaneous bottom growth when anchorShiftPx is measured)
          const addedBottom = useAnchorShift ? bottomGrowth : 0;
          el.scrollHeight = initialScrollHeight + prependDelta + addedBottom;
          const nextMax = maxScrollTopOf(el.scrollHeight, el.clientHeight);

          const outcome = applyPrependScrollAnchor(el, anchor, state, {
            anchorShiftPx: useAnchorShift ? prependDelta : null,
          });

          expect(outcome.applied).toBe(true);
          const expectedTop = Math.min(nextMax, anchor.prevScrollTop + prependDelta);
          expect(Math.abs(el.scrollTop - expectedTop)).toBeLessThan(1e-6);
          expect(el.scrollTop).toBeGreaterThanOrEqual(0);
          expect(el.scrollTop).toBeLessThanOrEqual(nextMax);

          // When scrollable, prepending older history must never force stuck=true
          if (nextMax > 0) {
            expect(state.stuck).toBe(false);
            expect(outcome.nextStuck).toBe(false);
          }

          // Subsequent content growth must NOT jump the user to bottom after prepend
          if (nextMax > 0) {
            const topAfterPrepend = el.scrollTop;
            el.scrollHeight += 350;
            syncTimelineBottomOnContentChange(el, state);
            expect(state.stuck).toBe(false);
            expect(Math.abs(el.scrollTop - topAfterPrepend)).toBeLessThan(1e-6);
          }
        },
      ),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("satisfies stickiness, non-snapback, sub-pixel, resize, and prepend invariants over arbitrary event sequences", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 320, max: 1_000 }),
        fc.integer({ min: 400, max: 4_000 }),
        fc.constantFrom(1, 1.5, 2, 3),
        fc.array(actionArb, { minLength: 1, maxLength: 35 }),
        (initClientH, initScrollH, dpr, actions) => {
          const el = new DprScrollContainer({
            scrollHeight: initScrollH,
            clientHeight: initClientH,
            dpr,
          });
          const state = createTimelineScrollAnchorState(true);
          applyTimelineResizeAnchor(el, state);

          for (const act of actions) {
            switch (act.kind) {
              case "growContent": {
                const wasStuck = state.stuck;
                const prevTop = el.scrollTop;
                el.scrollHeight += act.delta;

                if (act.scrollBeforeSync) {
                  // Browser fires scroll event before layout sync
                  const scrollRes = handleTimelineScroll(el, state);
                  if (wasStuck) {
                    // Must NEVER falsely unstick when content merely grew below bottom
                    expect(scrollRes.stuck).toBe(true);
                    expect(scrollRes.showJump).toBe(false);
                    expect(state.stuck).toBe(true);
                  }
                }

                const syncRes = syncTimelineBottomOnContentChange(el, state);
                if (wasStuck) {
                  expect(syncRes.stuck).toBe(true);
                  expect(syncRes.showJump).toBe(false);
                  expect(isAtTimelineEnd(el.scrollHeight, el.scrollTop, el.clientHeight)).toBe(true);
                } else {
                  // Scrolled-up user must NEVER be snapped to bottom when content grows
                  expect(syncRes.stuck).toBe(false);
                  expect(state.stuck).toBe(false);
                  expect(Math.abs(el.scrollTop - prevTop)).toBeLessThanOrEqual(1);
                }
                break;
              }

              case "shrinkContent": {
                const wasStuck = state.stuck;
                el.scrollHeight = Math.max(100, el.scrollHeight - act.delta);
                const syncRes = syncTimelineBottomOnContentChange(el, state);
                if (wasStuck) {
                  expect(syncRes.stuck).toBe(true);
                  expect(isAtTimelineEnd(el.scrollHeight, el.scrollTop, el.clientHeight)).toBe(true);
                }
                break;
              }

              case "userScrollUp": {
                const wasStuck = state.stuck;
                const target = Math.max(0, el.scrollTop - act.delta);
                el.scrollTop = target;
                const res = handleTimelineScroll(el, state);
                const expectedNear = isNearTimelineBottom(
                  el.scrollHeight,
                  el.scrollTop,
                  el.clientHeight,
                );
                // Scrolling up must never re-stick an unstuck container (unless non-scrollable)
                if (!wasStuck && el.maxScrollTop > 0) {
                  expect(res.stuck).toBe(false);
                } else {
                  expect(res.stuck).toBe(expectedNear);
                }
                expect(res.showJump).toBe(el.maxScrollTop > 0 && !expectedNear);
                expect(state.stuck).toBe(res.stuck);
                break;
              }

              case "userScrollDown": {
                const wasStuck = state.stuck;
                const prevTop = el.scrollTop;
                const target = Math.min(el.maxScrollTop, el.scrollTop + act.delta);
                el.scrollTop = target;
                const res = handleTimelineScroll(el, state);
                const expectedNear = isNearTimelineBottom(
                  el.scrollHeight,
                  el.scrollTop,
                  el.clientHeight,
                );
                if (wasStuck || el.maxScrollTop <= 0 || el.scrollTop > prevTop + 1.5) {
                  expect(res.stuck).toBe(expectedNear);
                }
                expect(res.showJump).toBe(el.maxScrollTop > 0 && !expectedNear);
                expect(state.stuck).toBe(res.stuck);
                break;
              }

              case "subpixelJitter": {
                if (state.stuck && el.maxScrollTop > 0) {
                  el.setRawScrollTop(el.maxScrollTop + act.offset);
                  const res = handleTimelineScroll(el, state);
                  // Sub-pixel jitter (< 1px) at bottom must NEVER falsely unstick
                  expect(res.stuck).toBe(true);
                  expect(res.showJump).toBe(false);
                }
                break;
              }

              case "resize": {
                const wasStuck = state.stuck;
                el.clientHeight = act.nextHeight;
                if (act.scrollFirst) {
                  const res = handleTimelineScroll(el, state);
                  expect(res.handledResize).toBe(true);
                  if (wasStuck) {
                    expect(res.stuck).toBe(true);
                    expect(res.showJump).toBe(false);
                    expect(isAtTimelineEnd(el.scrollHeight, el.scrollTop, el.clientHeight)).toBe(true);
                  }
                  // Subsequent ResizeObserver is a clean no-op
                  const ro = applyTimelineResizeAnchor(el, state);
                  expect(ro.resized).toBe(false);
                } else {
                  const ro = applyTimelineResizeAnchor(el, state);
                  if (wasStuck) {
                    expect(ro.nextStuck).toBe(true);
                    expect(ro.showJump).toBe(false);
                    expect(isAtTimelineEnd(el.scrollHeight, el.scrollTop, el.clientHeight)).toBe(true);
                  }
                }
                break;
              }

              case "prepend": {
                const anchor = capturePrependScrollAnchor(el);
                if (!anchor) break;
                const bottomExtra = act.useAnchorShift ? act.simultaneousBottomGrowth : 0;
                el.scrollHeight += act.delta + bottomExtra;
                const outcome = applyPrependScrollAnchor(el, anchor, state, {
                  anchorShiftPx: act.useAnchorShift ? act.delta : null,
                });
                expect(outcome.applied).toBe(true);
                const expectedTop = Math.min(el.maxScrollTop, anchor.prevScrollTop + act.delta);
                expect(Math.abs(el.scrollTop - expectedTop)).toBeLessThanOrEqual(1 / dpr + 1e-6);
                if (el.maxScrollTop > 0) {
                  expect(state.stuck).toBe(false);
                }
                break;
              }

              case "offstageCycle": {
                const savedStuck = state.stuck;
                const savedClientH = state.lastClientHeight;
                el.clientHeight = 0;
                el.scrollTop = 0;
                applyTimelineResizeAnchor(el, state);
                expect(state.wasHidden).toBe(true);
                expect(state.stuck).toBe(savedStuck);
                expect(state.lastClientHeight).toBe(savedClientH);

                el.clientHeight = act.revealHeight;
                el.scrollTop = 0;
                if (act.scrollFirst) {
                  const res = handleTimelineScroll(el, state);
                  expect(res.handledResize).toBe(true);
                  if (savedStuck) {
                    expect(res.stuck).toBe(true);
                    expect(isAtTimelineEnd(el.scrollHeight, el.scrollTop, el.clientHeight)).toBe(true);
                  }
                } else {
                  const res = applyTimelineResizeAnchor(el, state);
                  expect(res.resized).toBe(true);
                  if (savedStuck) {
                    expect(res.nextStuck).toBe(true);
                    expect(isAtTimelineEnd(el.scrollHeight, el.scrollTop, el.clientHeight)).toBe(true);
                  }
                }
                expect(state.wasHidden).toBe(false);
                break;
              }

              case "jumpToBottom": {
                if (el.maxScrollTop <= STICK_BOTTOM_THRESHOLD_PX) break;
                // Scroll away from bottom first if needed
                if (state.stuck) {
                  el.scrollTop = 0;
                  handleTimelineScroll(el, state);
                }
                beginJumpToBottom(el, state);
                const startTop = el.scrollTop;
                const remaining = el.maxScrollTop - startTop;
                for (let f = 1; f <= act.frames; f++) {
                  el.scrollTop = startTop + (remaining * f) / (act.frames + 1);
                  const stepRes = handleTimelineScroll(el, state);
                  // Smooth downward glide must NEVER flash showJump=true
                  expect(stepRes.stuck).toBe(true);
                  expect(stepRes.showJump).toBe(false);
                }
                if (act.interruptUpDelta !== null && act.interruptUpDelta > USER_SCROLL_UP_EPSILON_PX + 1) {
                  const beforeInterrupt = el.scrollTop;
                  const interruptedTop = Math.max(0, beforeInterrupt - act.interruptUpDelta);
                  if (beforeInterrupt - interruptedTop > USER_SCROLL_UP_EPSILON_PX + 1) {
                    el.scrollTop = interruptedTop;
                    const upRes = handleTimelineScroll(el, state);
                    expect(state.jumpingToBottom).toBe(false);
                    const near = isNearTimelineBottom(
                      el.scrollHeight,
                      el.scrollTop,
                      el.clientHeight,
                    );
                    expect(upRes.stuck).toBe(near);
                    expect(upRes.showJump).toBe(!near);
                  }
                } else {
                  el.scrollTop = el.maxScrollTop;
                  const endRes = handleTimelineScroll(el, state);
                  expect(endRes.stuck).toBe(true);
                  expect(endRes.showJump).toBe(false);
                  expect(state.jumpingToBottom).toBe(false);
                }
                break;
              }
            }

            // Global bounds invariant after every single action
            expect(Number.isFinite(el.scrollTop)).toBe(true);
            expect(el.scrollTop).toBeGreaterThanOrEqual(0);
            expect(el.scrollTop).toBeLessThanOrEqual(el.maxScrollTop + 1e-6);
          }
        },
      ),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );
  });

  it("handles same-frame user scroll-up race, pending conversation reset, and non-finite inputs cleanly", () => {
    // Race: user scrolls up in the same frame content grows, BEFORE onScroll fires
    const el = new DprScrollContainer({ scrollHeight: 2000, clientHeight: 700, scrollTop: 1300 });
    const state = createTimelineScrollAnchorState(true);
    applyTimelineResizeAnchor(el, state);

    el.scrollHeight = 2200;
    el.scrollTop = 900; // user scrolled up 400px before onScroll fired
    const res = syncTimelineBottomOnContentChange(el, state);
    expect(res.stuck).toBe(false);
    expect(res.showJump).toBe(true);
    expect(el.scrollTop).toBe(900); // did NOT snap back to bottom!

    // Pending conversation switch snaps unconditionally on next layout sync
    pinTimelineToBottomPending(state);
    el.scrollHeight = 1800;
    el.scrollTop = 200;
    const resetRes = syncTimelineBottomOnContentChange(el, state);
    expect(resetRes.stuck).toBe(true);
    expect(resetRes.showJump).toBe(false);
    expect(el.scrollTop).toBe(1100);

    // snapTimelineToBottom and computePrependScrollAnchor handle edge/non-finite cases cleanly
    snapTimelineToBottom(el, state);
    expect(el.scrollTop).toBe(1100);
    expect(state.stuck).toBe(true);

    const degenerate = computePrependScrollAnchor(
      { prevScrollHeight: 1000, prevScrollTop: 100, prevClientHeight: 500 },
      { scrollHeight: 1000, clientHeight: 0, scrollTop: 100 },
    );
    expect(degenerate.applied).toBe(false);
    expect(AT_END_TOLERANCE_PX).toBe(4);
    expect(STICK_BOTTOM_THRESHOLD_PX).toBe(80);
  });
});
