import { describe, expect, it } from "bun:test";
import {
  advanceTouchGesture,
  blurFocusedComposerInput,
  COMPOSER_DOCK_SELECTOR,
  QUESTION_DOCK_SELECTOR,
  createTouchGesture,
  INTERACTIVE_TARGET_SELECTOR,
  isEditableElement,
  isFocusedComposerInput,
  isInteractiveTimelineTarget,
  isTouchDrag,
  shouldDismissKeyboardOnTimelineTap,
  shouldDismissKeyboardOnTouchScroll,
  TAP_DRAG_THRESHOLD_PX,
  VERTICAL_SCROLL_DISMISS_THRESHOLD_PX,
  type ClosestCapableElement,
} from "../web/src/keyboard-dismiss.ts";

interface MockNodeOptions {
  tagName?: string;
  classes?: readonly string[];
  attrs?: Record<string, string>;
  type?: string;
  disabled?: boolean;
  isContentEditable?: boolean;
  parent?: MockElement | null;
}

class MockElement implements ClosestCapableElement {
  readonly tagName: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly isContentEditable?: boolean;
  readonly classes: Set<string>;
  readonly attrs: Record<string, string>;
  parent: MockElement | null;
  blurCalls = 0;

  constructor(opts: MockNodeOptions = {}) {
    this.tagName = (opts.tagName ?? "DIV").toUpperCase();
    this.type = opts.type;
    this.disabled = opts.disabled;
    this.isContentEditable = opts.isContentEditable;
    this.classes = new Set(opts.classes ?? []);
    this.attrs = { ...(opts.attrs ?? {}) };
    this.parent = opts.parent ?? null;
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name)
      ? this.attrs[name]!
      : null;
  }

  matchesSingle(simple: string): boolean {
    const token = simple.trim();
    if (!token) return false;
    if (token.startsWith(".")) {
      return this.classes.has(token.slice(1));
    }
    const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(token);
    if (attrMatch) {
      const attrName = attrMatch[1]!;
      const expected = attrMatch[2];
      const actual = this.getAttribute(attrName);
      if (actual === null) return false;
      return expected === undefined ? true : actual === expected;
    }
    return this.tagName === token.toUpperCase();
  }

  closest(selector: string): ClosestCapableElement | null {
    const parts = selector.split(",").map((s) => s.trim());
    let cur: MockElement | null = this;
    while (cur) {
      if (parts.some((p) => cur!.matchesSingle(p))) {
        return cur;
      }
      cur = cur.parent;
    }
    return null;
  }

  contains(other: unknown): boolean {
    let cur = other as MockElement | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parent;
    }
    return false;
  }

  blur(): void {
    this.blurCalls += 1;
  }
}

function createComposerFixture() {
  const dock = new MockElement({ tagName: "div", classes: ["composer-dock"] });
  const textarea = new MockElement({ tagName: "textarea", parent: dock });
  const textInput = new MockElement({ tagName: "input", type: "text", parent: dock });
  const fileInput = new MockElement({ tagName: "input", type: "file", parent: dock });
  const disabledTextarea = new MockElement({
    tagName: "textarea",
    disabled: true,
    parent: dock,
  });
  const editableDiv = new MockElement({
    tagName: "div",
    attrs: { contenteditable: "true" },
    isContentEditable: true,
    parent: dock,
  });
  const sendBtn = new MockElement({ tagName: "button", parent: dock });
  const tabsLink = new MockElement({ tagName: "a", parent: dock });

  const questionDock = new MockElement({ tagName: "div", classes: ["question-dock"] });
  const questionInput = new MockElement({
    tagName: "input",
    type: "text",
    classes: ["question-write-input"],
    parent: questionDock,
  });
  const disabledQuestionInput = new MockElement({
    tagName: "input",
    type: "text",
    classes: ["question-write-input"],
    disabled: true,
    parent: questionDock,
  });
  const questionBtn = new MockElement({ tagName: "button", parent: questionDock });

  const sidebar = new MockElement({ tagName: "aside", classes: ["sidebar"] });
  const externalInput = new MockElement({
    tagName: "input",
    type: "text",
    parent: sidebar,
  });

  const timeline = new MockElement({ tagName: "div", classes: ["timeline"] });
  const msgParagraph = new MockElement({ tagName: "p", parent: timeline });
  const msgSpan = new MockElement({ tagName: "span", parent: msgParagraph });

  return {
    dock,
    textarea,
    textInput,
    fileInput,
    disabledTextarea,
    editableDiv,
    sendBtn,
    tabsLink,
    questionDock,
    questionInput,
    disabledQuestionInput,
    questionBtn,
    externalInput,
    timeline,
    msgParagraph,
    msgSpan,
  };
}

describe("isFocusedComposerInput and isEditableElement", () => {
  it("identifies editable inputs inside .composer-dock and .question-dock", () => {
    const f = createComposerFixture();
    expect(COMPOSER_DOCK_SELECTOR).toBe(".composer-dock");
    expect(QUESTION_DOCK_SELECTOR).toBe(".question-dock");
    expect(isFocusedComposerInput(f.textarea)).toBe(true);
    expect(isFocusedComposerInput(f.textInput)).toBe(true);
    expect(isFocusedComposerInput(f.editableDiv)).toBe(true);
    expect(isFocusedComposerInput(f.questionInput)).toBe(true);
  });

  it("rejects non-editable elements, file inputs, disabled inputs, and inputs outside composer/question docks", () => {
    const f = createComposerFixture();
    expect(isFocusedComposerInput(f.fileInput)).toBe(false);
    expect(isEditableElement(f.fileInput)).toBe(false);
    expect(isFocusedComposerInput(f.disabledTextarea)).toBe(false);
    expect(isFocusedComposerInput(f.disabledQuestionInput)).toBe(false);
    expect(isFocusedComposerInput(f.sendBtn)).toBe(false);
    expect(isFocusedComposerInput(f.questionBtn)).toBe(false);
    expect(isFocusedComposerInput(f.tabsLink)).toBe(false);
    expect(isFocusedComposerInput(f.externalInput)).toBe(false);
    expect(isFocusedComposerInput(f.timeline)).toBe(false);
    expect(isFocusedComposerInput(null)).toBe(false);
    expect(isFocusedComposerInput(undefined)).toBe(false);
  });
});

describe("shouldDismissKeyboardOnTimelineTap", () => {
  it("returns true for plain message tap, empty timeline tap, and text-node tap when composer is focused", () => {
    const f = createComposerFixture();

    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: f.textarea,
        target: f.msgParagraph,
        selectionText: "",
        boundary: f.timeline,
      }),
    ).toBe(true);

    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: f.textarea,
        target: f.timeline,
        selectionText: "   \n\t ",
        boundary: f.timeline,
      }),
    ).toBe(true);

    // Text node target (no .closest(), delegates to .parentElement)
    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: f.textarea,
        target: { parentElement: f.msgSpan },
        selectionText: "",
        boundary: f.timeline,
      }),
    ).toBe(true);

    // .question-write-input inside .question-dock also dismisses on timeline tap
    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: f.questionInput,
        target: f.msgParagraph,
        selectionText: "",
        boundary: f.timeline,
      }),
    ).toBe(true);
  });

  it("returns false for non-dock focus, active text selection, drag gestures, or null target", () => {
    const f = createComposerFixture();

    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: f.externalInput,
        target: f.msgParagraph,
        selectionText: "",
      }),
    ).toBe(false);

    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: null,
        target: f.msgParagraph,
        selectionText: "",
      }),
    ).toBe(false);

    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: f.textarea,
        target: f.msgParagraph,
        selectionText: "selected snippet",
      }),
    ).toBe(false);

    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: f.textarea,
        target: f.msgParagraph,
        selectionText: "",
        didDrag: true,
      }),
    ).toBe(false);

    expect(
      shouldDismissKeyboardOnTimelineTap({
        activeElement: f.textarea,
        target: null,
        selectionText: "",
      }),
    ).toBe(false);
  });

  it("returns false for all interactive controls and their nested children inside .timeline", () => {
    const f = createComposerFixture();
    expect(INTERACTIVE_TARGET_SELECTOR).toContain("summary");
    expect(INTERACTIVE_TARGET_SELECTOR).toContain('[role="button"]');
    expect(INTERACTIVE_TARGET_SELECTOR).toContain('[role="link"]');
    expect(INTERACTIVE_TARGET_SELECTOR).toContain('[contenteditable="true"]');

    const interactiveCases: Array<[string, MockElement]> = [
      ["anchor link", new MockElement({ tagName: "a", parent: f.msgParagraph })],
      ["button", new MockElement({ tagName: "button", parent: f.timeline })],
      ["summary", new MockElement({ tagName: "summary", parent: f.timeline })],
      ["input", new MockElement({ tagName: "input", parent: f.timeline })],
      ["textarea", new MockElement({ tagName: "textarea", parent: f.timeline })],
      ["select", new MockElement({ tagName: "select", parent: f.timeline })],
      ["label", new MockElement({ tagName: "label", parent: f.timeline })],
      [
        "role=button",
        new MockElement({
          tagName: "div",
          attrs: { role: "button" },
          parent: f.timeline,
        }),
      ],
      [
        "role=link",
        new MockElement({
          tagName: "span",
          attrs: { role: "link" },
          parent: f.timeline,
        }),
      ],
      [
        "contenteditable=true",
        new MockElement({
          tagName: "div",
          attrs: { contenteditable: "true" },
          isContentEditable: true,
          parent: f.timeline,
        }),
      ],
    ];

    for (const [, interactiveEl] of interactiveCases) {
      const nestedIcon = new MockElement({ tagName: "svg", parent: interactiveEl });
      const nestedTextNode = { parentElement: nestedIcon };

      expect(isInteractiveTimelineTarget(interactiveEl, f.timeline)).toBe(true);
      expect(isInteractiveTimelineTarget(nestedIcon, f.timeline)).toBe(true);
      expect(isInteractiveTimelineTarget(nestedTextNode, f.timeline)).toBe(true);

      expect(
        shouldDismissKeyboardOnTimelineTap({
          activeElement: f.textarea,
          target: interactiveEl,
          selectionText: "",
          boundary: f.timeline,
        }),
      ).toBe(false);
      expect(
        shouldDismissKeyboardOnTimelineTap({
          activeElement: f.textarea,
          target: nestedIcon,
          selectionText: "",
          boundary: f.timeline,
        }),
      ).toBe(false);
      expect(
        shouldDismissKeyboardOnTimelineTap({
          activeElement: f.textarea,
          target: nestedTextNode,
          selectionText: "",
          boundary: f.timeline,
        }),
      ).toBe(false);
    }
  });
});

describe("shouldDismissKeyboardOnTouchScroll and isTouchDrag", () => {
  it("triggers on vertical touch scroll >= 12px when vertical movement dominates horizontal", () => {
    expect(VERTICAL_SCROLL_DISMISS_THRESHOLD_PX).toBe(12);
    expect(shouldDismissKeyboardOnTouchScroll(0, 12)).toBe(true);
    expect(shouldDismissKeyboardOnTouchScroll(0, -12)).toBe(true);
    expect(shouldDismissKeyboardOnTouchScroll(4, -24)).toBe(true);
    expect(shouldDismissKeyboardOnTouchScroll(-11, 12)).toBe(true);
  });

  it("ignores tiny touch jitter, horizontal swipes, equal 45-degree diagonals, and non-finite values", () => {
    expect(shouldDismissKeyboardOnTouchScroll(0, 0)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(2, -5)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(0, 11.9)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(-40, 0)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(60, 15)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(-30, -18)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(12, 12)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(-20, 20)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(Number.NaN, 20)).toBe(false);
    expect(shouldDismissKeyboardOnTouchScroll(0, Number.POSITIVE_INFINITY)).toBe(false);
  });

  it("distinguishes tap jitter from drag movement", () => {
    expect(TAP_DRAG_THRESHOLD_PX).toBe(10);
    expect(isTouchDrag(0, 0)).toBe(false);
    expect(isTouchDrag(3, 4)).toBe(false);
    expect(isTouchDrag(10, 0)).toBe(true);
    expect(isTouchDrag(-18, 2)).toBe(true);
    expect(isTouchDrag(0, -12)).toBe(true);
    expect(isTouchDrag(Number.NaN, 15)).toBe(false);
  });
});

describe("touch gesture progression and blurFocusedComposerInput", () => {
  it("blurs at most once during a continuous vertical scroll gesture", () => {
    let g = createTouchGesture(1, 180, 400);

    // Small initial jitter does not move or blur
    let step = advanceTouchGesture(g, 182, 396);
    g = step.gesture;
    expect(g.moved).toBe(false);
    expect(g.blurred).toBe(false);
    expect(step.shouldBlurForScroll).toBe(false);

    // Crossing vertical scroll threshold blurs once
    step = advanceTouchGesture(g, 183, 384);
    g = step.gesture;
    expect(g.moved).toBe(true);
    expect(g.blurred).toBe(true);
    expect(step.shouldBlurForScroll).toBe(true);

    // Continued vertical scrolling in same gesture does not blur again
    step = advanceTouchGesture(g, 184, 320);
    g = step.gesture;
    expect(g.moved).toBe(true);
    expect(g.blurred).toBe(true);
    expect(step.shouldBlurForScroll).toBe(false);
  });

  it("marks horizontal code-block swipe as drag without triggering scroll blur", () => {
    let g = createTouchGesture(2, 220, 360);

    let step = advanceTouchGesture(g, 170, 365);
    g = step.gesture;
    expect(g.moved).toBe(true);
    expect(g.blurred).toBe(false);
    expect(step.shouldBlurForScroll).toBe(false);

    // Even if finger returns near start before lifting, moved stays latched true
    step = advanceTouchGesture(g, 218, 361);
    g = step.gesture;
    expect(g.moved).toBe(true);
    expect(g.blurred).toBe(false);
    expect(step.shouldBlurForScroll).toBe(false);
  });

  it("ignores multi-touch gestures", () => {
    const g = { ...createTouchGesture(1, 100, 300), multiTouch: true };
    const step = advanceTouchGesture(g, 100, 200);
    expect(step.gesture.moved).toBe(true);
    expect(step.gesture.blurred).toBe(false);
    expect(step.shouldBlurForScroll).toBe(false);
  });

  it("blurFocusedComposerInput blurs focused composer and .question-dock editable inputs", () => {
    const f = createComposerFixture();
    expect(blurFocusedComposerInput(f.textarea)).toBe(true);
    expect(f.textarea.blurCalls).toBe(1);

    expect(blurFocusedComposerInput(f.questionInput)).toBe(true);
    expect(f.questionInput.blurCalls).toBe(1);

    expect(blurFocusedComposerInput(f.externalInput)).toBe(false);
    expect(f.externalInput.blurCalls).toBe(0);

    expect(blurFocusedComposerInput(f.sendBtn)).toBe(false);
    expect(f.sendBtn.blurCalls).toBe(0);

    expect(blurFocusedComposerInput(f.questionBtn)).toBe(false);
    expect(f.questionBtn.blurCalls).toBe(0);

    expect(blurFocusedComposerInput(null)).toBe(false);
  });
});
