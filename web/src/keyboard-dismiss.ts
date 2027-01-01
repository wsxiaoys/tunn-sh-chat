export const COMPOSER_DOCK_SELECTOR = ".composer-dock";
export const QUESTION_DOCK_SELECTOR = ".question-dock";

export const INTERACTIVE_TARGET_SELECTOR =
  'a, button, summary, input, textarea, select, label, [role="button"], [role="link"], [contenteditable="true"]';

/**
 * Minimum vertical touch displacement (px) on `.timeline` required before
 * a scroll gesture dismisses a focused composer input.
 */
export const VERTICAL_SCROLL_DISMISS_THRESHOLD_PX = 12;

/**
 * Touch or pointer displacement threshold (px) above which a gesture is
 * treated as a drag/scroll rather than a clean tap.
 */
export const TAP_DRAG_THRESHOLD_PX = 10;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export interface ClosestCapableElement {
  readonly tagName?: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly isContentEditable?: boolean;
  closest(selector: string): ClosestCapableElement | null;
  contains?(other: unknown): boolean;
  getAttribute?(name: string): string | null;
  blur?(): void;
}

export interface EventTargetLike {
  readonly closest?: (selector: string) => ClosestCapableElement | null;
  readonly parentElement?: ClosestCapableElement | null;
  readonly tagName?: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly isContentEditable?: boolean;
  readonly getAttribute?: (name: string) => string | null;
  readonly blur?: () => void;
}

export function resolveElementFromTarget(
  target: EventTargetLike | EventTarget | null | undefined,
): ClosestCapableElement | null {
  if (!target || typeof target !== "object") return null;
  const candidate = target as EventTargetLike;
  if (typeof candidate.closest === "function") {
    return candidate as ClosestCapableElement;
  }
  const parent = candidate.parentElement;
  if (parent && typeof parent.closest === "function") {
    return parent;
  }
  return null;
}

export function isEditableElement(
  el: ClosestCapableElement | null | undefined,
): boolean {
  if (!el || el.disabled === true) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const rawType = (el.type ?? el.getAttribute?.("type") ?? "text")
      .trim()
      .toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(rawType);
  }
  if (el.isContentEditable === true) return true;
  const ce = el.getAttribute?.("contenteditable");
  if (ce !== null && ce !== undefined) {
    const normalized = ce.trim().toLowerCase();
    return (
      normalized === "" ||
      normalized === "true" ||
      normalized === "plaintext-only"
    );
  }
  return false;
}

export function isFocusedComposerInput(
  activeElement: EventTargetLike | Element | null | undefined,
): activeElement is ClosestCapableElement {
  const el = resolveElementFromTarget(activeElement);
  if (!el) return false;
  if (!isEditableElement(el)) return false;
  return (
    el.closest(COMPOSER_DOCK_SELECTOR) !== null ||
    el.closest(QUESTION_DOCK_SELECTOR) !== null
  );
}

export function isInteractiveTimelineTarget(
  target: EventTargetLike | EventTarget | null | undefined,
  boundary?: ClosestCapableElement | null,
): boolean {
  const el = resolveElementFromTarget(target);
  if (!el) return false;

  const interactive = el.closest(INTERACTIVE_TARGET_SELECTOR);
  if (interactive) {
    if (!boundary) return true;
    if (
      interactive !== boundary &&
      (typeof boundary.contains !== "function" || boundary.contains(interactive))
    ) {
      return true;
    }
  }
  if (el.isContentEditable === true) {
    return !boundary || el !== boundary;
  }
  return false;
}

export interface TimelineTapDismissInput {
  activeElement: EventTargetLike | Element | null | undefined;
  target: EventTargetLike | EventTarget | null | undefined;
  selectionText?: string | null;
  didDrag?: boolean;
  boundary?: ClosestCapableElement | null;
}

export function shouldDismissKeyboardOnTimelineTap({
  activeElement,
  target,
  selectionText,
  didDrag = false,
  boundary,
}: TimelineTapDismissInput): boolean {
  if (didDrag) return false;
  if (!isFocusedComposerInput(activeElement)) return false;
  if (typeof selectionText === "string" && selectionText.trim().length > 0) {
    return false;
  }
  if (!resolveElementFromTarget(target)) return false;
  if (isInteractiveTimelineTarget(target, boundary)) return false;
  return true;
}

export function isTouchDrag(
  dx: number,
  dy: number,
  thresholdPx: number = TAP_DRAG_THRESHOLD_PX,
): boolean {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  return Math.hypot(dx, dy) >= thresholdPx;
}

export function shouldDismissKeyboardOnTouchScroll(
  dx: number,
  dy: number,
  thresholdPx: number = VERTICAL_SCROLL_DISMISS_THRESHOLD_PX,
): boolean {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  return absY >= thresholdPx && absY > absX;
}

export function blurFocusedComposerInput(
  activeElement: EventTargetLike | Element | null | undefined,
): boolean {
  if (!isFocusedComposerInput(activeElement)) return false;
  if (typeof activeElement.blur !== "function") return false;
  activeElement.blur();
  return true;
}

export interface TouchGestureState {
  readonly touchId: number;
  readonly startX: number;
  readonly startY: number;
  readonly moved: boolean;
  readonly blurred: boolean;
  readonly multiTouch: boolean;
}

export function createTouchGesture(
  touchId: number,
  clientX: number,
  clientY: number,
): TouchGestureState {
  return {
    touchId,
    startX: clientX,
    startY: clientY,
    moved: false,
    blurred: false,
    multiTouch: false,
  };
}

export function advanceTouchGesture(
  gesture: TouchGestureState,
  clientX: number,
  clientY: number,
): { gesture: TouchGestureState; shouldBlurForScroll: boolean } {
  if (gesture.multiTouch) {
    return {
      gesture: gesture.moved ? gesture : { ...gesture, moved: true },
      shouldBlurForScroll: false,
    };
  }
  const dx = clientX - gesture.startX;
  const dy = clientY - gesture.startY;
  const moved = gesture.moved || isTouchDrag(dx, dy);
  const shouldBlurForScroll =
    !gesture.blurred && shouldDismissKeyboardOnTouchScroll(dx, dy);
  return {
    gesture: {
      ...gesture,
      moved,
      blurred: gesture.blurred || shouldBlurForScroll,
    },
    shouldBlurForScroll,
  };
}
