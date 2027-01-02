import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import type { ChatRuns, ModelChoiceItem } from "../src/types.ts";
import {
  resolveGlobalEscapeAction,
  shouldRestoreComposerFocusAfterQuestion,
} from "../web/src/App.tsx";
import {
  attachCaptureEscapeDismiss,
  resolveComposerKeyAction,
  shouldPreferPlainTextPaste,
  type EscapeKeyEventLike,
  type PasteDataTransferLike,
  type PasteFileLike,
  type WindowKeydownTargetLike,
} from "../web/src/Composer.tsx";
import {
  shouldShortCircuitEffortSelection,
  shouldShortCircuitModelSelection,
} from "../web/src/model-picker.ts";
import { shouldBlockQuestionWriteEnter } from "../web/src/QuestionBar.tsx";

const ROOT = join(import.meta.dir, "..");
const readSrc = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function makeDataTransfer(
  plain: string,
  types: readonly string[],
): PasteDataTransferLike {
  return {
    types,
    getData(format: string) {
      return format === "text/plain" ? plain : "";
    },
  };
}

function makeFile(name: string, type: string): PasteFileLike {
  return { name, type };
}

class FakeKeyEvent implements EscapeKeyEventLike {
  readonly key: string;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  defaultPrevented: boolean;

  constructor(
    key: string,
    opts: { repeat?: boolean; isComposing?: boolean; defaultPrevented?: boolean } = {},
  ) {
    this.key = key;
    this.repeat = opts.repeat ?? false;
    this.isComposing = opts.isComposing ?? false;
    this.defaultPrevented = opts.defaultPrevented ?? false;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

class FakeWindowKeydownTarget implements WindowKeydownTargetLike<FakeKeyEvent> {
  readonly captureListeners = new Set<(e: FakeKeyEvent) => void>();
  readonly bubbleListeners = new Set<(e: FakeKeyEvent) => void>();

  addEventListener(
    type: "keydown",
    listener: (e: FakeKeyEvent) => void,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (type !== "keydown") return;
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    (capture ? this.captureListeners : this.bubbleListeners).add(listener);
  }

  removeEventListener(
    type: "keydown",
    listener: (e: FakeKeyEvent) => void,
    options?: boolean | EventListenerOptions,
  ): void {
    if (type !== "keydown") return;
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    (capture ? this.captureListeners : this.bubbleListeners).delete(listener);
  }

  dispatchKeyDown(e: FakeKeyEvent): void {
    for (const l of [...this.captureListeners]) l(e);
    for (const l of [...this.bubbleListeners]) l(e);
  }
}

describe("T-678 Deliverable 1: shouldPreferPlainTextPaste", () => {
  it("prefers plain text for Excel/Google Sheets/Numbers/Keynote/Notion rich text + rendered PNG", () => {
    const dtHtml = makeDataTransfer("Metric\tQ1\nRevenue\t1200", [
      "text/plain",
      "text/html",
      "Files",
    ]);
    expect(shouldPreferPlainTextPaste(dtHtml, [makeFile("image.png", "image/png")])).toBe(true);

    const dtRtf = makeDataTransfer("Keynote slide heading", [
      "text/plain",
      "text/rtf",
      "Files",
    ]);
    expect(shouldPreferPlainTextPaste(dtRtf, [makeFile("", "image/png")])).toBe(true);

    // Non-bare URLs (sentence containing a URL, or multi-cell tab/newline text) still prefer text
    const dtSentenceWithUrl = makeDataTransfer(
      "Check https://example.com/chart.png for Q1",
      ["text/plain", "text/html", "Files"],
    );
    expect(
      shouldPreferPlainTextPaste(dtSentenceWithUrl, [makeFile("image.png", "image/png")]),
    ).toBe(true);

    const dtSheetWithUrls = makeDataTransfer(
      "https://example.com/a\t42",
      ["text/plain", "text/html", "Files"],
    );
    expect(
      shouldPreferPlainTextPaste(dtSheetWithUrls, [makeFile("image.png", "image/png")]),
    ).toBe(true);
  });

  it("uploads files on macOS Finder Cmd+C -> Cmd+V (filename in text/plain, no HTML/RTF)", () => {
    const dtFinderSingle = makeDataTransfer("Screenshot 2027-01-02.png", [
      "text/plain",
      "Files",
    ]);
    expect(
      shouldPreferPlainTextPaste(dtFinderSingle, [
        makeFile("Screenshot 2027-01-02.png", "image/png"),
      ]),
    ).toBe(false);

    // Even if HTML/RTF were somehow present, matching single or newline-joined filename(s) must upload
    const dtHtmlFilename = makeDataTransfer("Screenshot 2027-01-02.png", [
      "text/plain",
      "text/html",
      "Files",
    ]);
    expect(
      shouldPreferPlainTextPaste(dtHtmlFilename, [
        makeFile("Screenshot 2027-01-02.png", "image/png"),
      ]),
    ).toBe(false);

    const dtMultiLf = makeDataTransfer("a.png\nb.png", ["text/plain", "text/html", "Files"]);
    expect(
      shouldPreferPlainTextPaste(dtMultiLf, [
        makeFile("a.png", "image/png"),
        makeFile("b.png", "image/png"),
      ]),
    ).toBe(false);

    const dtMultiCrlf = makeDataTransfer("a.png\r\nb.png\r\n", [
      "text/plain",
      "text/rtf",
      "Files",
    ]);
    expect(
      shouldPreferPlainTextPaste(dtMultiCrlf, [
        makeFile("a.png", "image/png"),
        makeFile("b.png", "image/png"),
      ]),
    ).toBe(false);
  });

  it("uploads image on browser Copy Image (bare http/https URL in text/plain + HTML + PNG)", () => {
    const dtHttps = makeDataTransfer("https://cdn.example.com/photos/cat.png?w=800#top", [
      "text/plain",
      "text/html",
      "Files",
    ]);
    expect(shouldPreferPlainTextPaste(dtHttps, [makeFile("cat.png", "image/png")])).toBe(false);

    const dtHttp = makeDataTransfer("  HTTP://EXAMPLE.COM/IMAGE.WEBP  ", [
      "text/plain",
      "text/html",
      "Files",
    ]);
    expect(shouldPreferPlainTextPaste(dtHttp, [makeFile("image.webp", "image/webp")])).toBe(false);
  });

  it("uploads non-image files (PDF, zip, empty MIME, or mixed image + PDF) even with HTML + text", () => {
    const dt = makeDataTransfer("Quarterly financial report summary", [
      "text/plain",
      "text/html",
      "Files",
    ]);
    expect(shouldPreferPlainTextPaste(dt, [makeFile("report.pdf", "application/pdf")])).toBe(false);
    expect(shouldPreferPlainTextPaste(dt, [makeFile("archive.zip", "application/zip")])).toBe(false);
    expect(shouldPreferPlainTextPaste(dt, [makeFile("blob", "")])).toBe(false);
    expect(
      shouldPreferPlainTextPaste(dt, [
        makeFile("preview.png", "image/png"),
        makeFile("report.pdf", "application/pdf"),
      ]),
    ).toBe(false);
  });

  it("returns false for empty/whitespace plain text, empty files, or missing dataTransfer", () => {
    const dtWhitespace = makeDataTransfer("   \n\t  ", ["text/plain", "text/html", "Files"]);
    expect(shouldPreferPlainTextPaste(dtWhitespace, [makeFile("a.png", "image/png")])).toBe(false);

    const dtValid = makeDataTransfer("hello", ["text/plain", "text/html", "Files"]);
    expect(shouldPreferPlainTextPaste(dtValid, [])).toBe(false);
    expect(shouldPreferPlainTextPaste(null, [makeFile("a.png", "image/png")])).toBe(false);
    expect(shouldPreferPlainTextPaste(undefined, [makeFile("a.png", "image/png")])).toBe(false);
  });

  it("satisfies all 4 invariants under fast-check property testing", () => {
    const imageMimeArb = fc.constantFrom(
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "image/svg+xml",
    );
    const nonImageMimeArb = fc.constantFrom(
      "application/pdf",
      "application/zip",
      "application/octet-stream",
      "text/plain",
      "",
    );
    const safeFileNameArb = fc
      .stringMatching(/^[A-Za-z0-9_-]{1,12}\.(png|jpg|webp|pdf)$/)
      .filter((s) => s.length > 0);

    // 1. Without text/html or text/rtf -> ALWAYS false
    fc.assert(
      fc.property(
        fc.string(),
        fc.array(
          fc
            .string()
            .filter((t) => {
              const lower = t.toLowerCase();
              return lower !== "text/html" && lower !== "text/rtf";
            }),
          { maxLength: 6 },
        ),
        fc.array(fc.record({ name: safeFileNameArb, type: imageMimeArb }), {
          minLength: 1,
          maxLength: 4,
        }),
        (plain, types, files) => {
          expect(shouldPreferPlainTextPaste(makeDataTransfer(plain, types), files)).toBe(false);
        },
      ),
      { numRuns: 150 },
    );

    // 2. With any non-image file -> ALWAYS false
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.constantFrom("text/html", "text/rtf"),
        fc.array(fc.record({ name: safeFileNameArb, type: imageMimeArb }), { maxLength: 3 }),
        fc.record({ name: safeFileNameArb, type: nonImageMimeArb }),
        (plain, richType, imgFiles, nonImg) => {
          const dt = makeDataTransfer(plain, ["text/plain", richType, "Files"]);
          expect(shouldPreferPlainTextPaste(dt, [...imgFiles, nonImg])).toBe(false);
        },
      ),
      { numRuns: 150 },
    );

    // 3. Bare http(s) URLs or single/newline-joined filenames -> ALWAYS false
    fc.assert(
      fc.property(
        fc.constantFrom("http://", "https://", "HTTP://", "HTTPS://"),
        fc.stringMatching(/^[a-z0-9.-]{1,16}\/[A-Za-z0-9._~:/?#[\]@!$&()*+,;=-]{1,24}$/),
        fc.constantFrom("text/html", "text/rtf"),
        fc.array(fc.record({ name: safeFileNameArb, type: imageMimeArb }), {
          minLength: 1,
          maxLength: 3,
        }),
        (scheme, rest, richType, files) => {
          const dtUrl = makeDataTransfer(`  ${scheme}${rest}  `, [
            "text/plain",
            richType,
            "Files",
          ]);
          expect(shouldPreferPlainTextPaste(dtUrl, files)).toBe(false);

          const joinedLf = files.map((f) => f.name).join("\n");
          const dtNamesLf = makeDataTransfer(joinedLf, ["text/plain", richType, "Files"]);
          expect(shouldPreferPlainTextPaste(dtNamesLf, files)).toBe(false);

          const joinedCrlf = files.map((f) => f.name).join("\r\n");
          const dtNamesCrlf = makeDataTransfer(joinedCrlf, ["text/plain", richType, "Files"]);
          expect(shouldPreferPlainTextPaste(dtNamesCrlf, files)).toBe(false);
        },
      ),
      { numRuns: 150 },
    );

    // 4. All 4 conditions met -> ALWAYS true
    fc.assert(
      fc.property(
        fc
          .tuple(
            fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,15}$/),
            fc.stringMatching(/^[A-Za-z0-9]{1,15}$/),
          )
          .map(([a, b]) => `${a}\t${b}`),
        fc.constantFrom("text/html", "text/rtf"),
        fc.array(fc.record({ name: safeFileNameArb, type: imageMimeArb }), {
          minLength: 1,
          maxLength: 4,
        }),
        (cellText, richType, files) => {
          const dt = makeDataTransfer(cellText, ["text/plain", richType, "Files"]);
          expect(shouldPreferPlainTextPaste(dt, files)).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("wires shouldPreferPlainTextPaste in Composer.tsx handlePaste before preventDefault/uploadFiles", () => {
    const src = readSrc("web/src/Composer.tsx");
    const pasteBlock =
      src.match(/const handlePaste = [\s\S]*?\n  };/)?.[0] ?? "";
    expect(pasteBlock).toContain("if (shouldPreferPlainTextPaste(dt, files))");
    expect(pasteBlock.indexOf("shouldPreferPlainTextPaste")).toBeLessThan(
      pasteBlock.indexOf("e.preventDefault()"),
    );
    expect(pasteBlock.indexOf("shouldPreferPlainTextPaste")).toBeLessThan(
      pasteBlock.indexOf("uploadFiles(files)"),
    );
  });
});

describe("T-678 Deliverable 2: e.repeat double-fire guard & Alt+Enter non-submit", () => {
  const baseKeyParams = {
    key: "Enter",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    repeat: false,
    isIme: false,
    menuOpen: false,
    modelPickerVisible: false,
    goingPopoverVisible: false,
    pagesPopoverVisible: false,
    showSuggestion: false,
    cleanSuggestion: null,
    hasDraft: true,
  };

  it("submits on plain Enter, prevents default without submitting on repeat Enter, and never submits on Alt+Enter", () => {
    expect(resolveComposerKeyAction(baseKeyParams)).toBe("submit");
    expect(resolveComposerKeyAction({ ...baseKeyParams, repeat: true })).toBe("prevent-only");

    // Alt+Enter (Option+Enter) never submits, whether menu is open or closed, repeat or not
    expect(resolveComposerKeyAction({ ...baseKeyParams, altKey: true })).toBe("noop");
    expect(resolveComposerKeyAction({ ...baseKeyParams, altKey: true, repeat: true })).toBe("noop");
    expect(resolveComposerKeyAction({ ...baseKeyParams, menuOpen: true, altKey: true })).toBe("noop");
    expect(
      resolveComposerKeyAction({ ...baseKeyParams, menuOpen: true, altKey: true, repeat: true }),
    ).toBe("noop");

    // Slash menu Enter: first press selects/submits, repeat prevents default without firing again
    expect(resolveComposerKeyAction({ ...baseKeyParams, menuOpen: true })).toBe("slash-enter");
    expect(resolveComposerKeyAction({ ...baseKeyParams, menuOpen: true, repeat: true })).toBe(
      "prevent-only",
    );

    // Shift+Enter, ArrowUp, ArrowDown remain repeatable
    expect(resolveComposerKeyAction({ ...baseKeyParams, shiftKey: true, repeat: true })).toBe("noop");
    expect(
      resolveComposerKeyAction({ ...baseKeyParams, menuOpen: true, key: "ArrowDown", repeat: true }),
    ).toBe("slash-next");
    expect(
      resolveComposerKeyAction({ ...baseKeyParams, menuOpen: true, key: "ArrowUp", repeat: true }),
    ).toBe("slash-prev");
  });

  it("prevents default without cascading on repeated Escape in Composer, capture dismiss, and App global Escape", () => {
    // Composer handleKeyDown
    expect(
      resolveComposerKeyAction({
        ...baseKeyParams,
        key: "Escape",
        repeat: false,
        modelPickerVisible: true,
      }),
    ).toBe("close-model-picker");
    expect(
      resolveComposerKeyAction({
        ...baseKeyParams,
        key: "Escape",
        repeat: true,
        modelPickerVisible: true,
      }),
    ).toBe("prevent-only");
    expect(
      resolveComposerKeyAction({
        ...baseKeyParams,
        key: "Escape",
        repeat: true,
        menuOpen: true,
      }),
    ).toBe("prevent-only");
    expect(
      resolveComposerKeyAction({
        ...baseKeyParams,
        key: "Escape",
        repeat: true,
      }),
    ).toBe("prevent-only");

    // attachCaptureEscapeDismiss
    const win = new FakeWindowKeydownTarget();
    let dismissed = 0;
    const detach = attachCaptureEscapeDismiss(win, () => {
      dismissed += 1;
    });

    const repeatEsc = new FakeKeyEvent("Escape", { repeat: true });
    win.dispatchKeyDown(repeatEsc);
    expect(repeatEsc.defaultPrevented).toBe(true);
    expect(dismissed).toBe(0);

    const firstEsc = new FakeKeyEvent("Escape", { repeat: false });
    win.dispatchKeyDown(firstEsc);
    expect(firstEsc.defaultPrevented).toBe(true);
    expect(dismissed).toBe(1);
    detach();

    // App global Escape listener
    const repeatGlobalEsc = new FakeKeyEvent("Escape", { repeat: true });
    expect(
      resolveGlobalEscapeAction(repeatGlobalEsc, {
        confirmClosePaneId: "p1",
        closingPaneId: null,
        drawerOpen: true,
      }),
    ).toBe("prevent-only");

    const normalGlobalEsc = new FakeKeyEvent("Escape", { repeat: false });
    expect(
      resolveGlobalEscapeAction(normalGlobalEsc, {
        confirmClosePaneId: "p1",
        closingPaneId: null,
        drawerOpen: true,
      }),
    ).toBe("cancel-confirm-close");
    expect(
      resolveGlobalEscapeAction(normalGlobalEsc, {
        confirmClosePaneId: null,
        closingPaneId: null,
        drawerOpen: true,
      }),
    ).toBe("close-drawer");
  });

  it("keeps Composer selectSlashCommand and App 4s listPanes() interval untouched (explicit non-goals)", () => {
    const composerSrc = readSrc("web/src/Composer.tsx");
    const appSrc = readSrc("web/src/App.tsx");

    expect(composerSrc).toContain(
      'const before = commandQuery && commandQuery.start > 0 ? draft.slice(0, commandQuery.start) : "";',
    );
    expect(composerSrc).toContain("const next = `${before}${prefix}${cmd.name} `;");
    expect(appSrc).toContain("const timer = window.setInterval(triggerLoadPanes, 4_000);");
  });
});

describe("T-678 Deliverable 3: QuestionBar IME Enter guard, visible clock, and desktop focus restore", () => {
  it("blocks Enter during IME composition via composingRef, isComposing, keyCode 229, or Process+Enter without blocking normal Enter or IME typing", () => {
    // Active composition via composingRef
    expect(
      shouldBlockQuestionWriteEnter({ key: "Enter", code: "Enter", isComposing: false, keyCode: 13 }, true),
    ).toBe(true);
    // Native isComposing flag
    expect(
      shouldBlockQuestionWriteEnter({ key: "Enter", code: "Enter", isComposing: true, keyCode: 13 }, false),
    ).toBe(true);
    // Safari post-compositionend Enter with keyCode 229
    expect(
      shouldBlockQuestionWriteEnter({ key: "Enter", code: "Enter", isComposing: false, keyCode: 229 }, false),
    ).toBe(true);
    // Windows/Linux IME Process + Enter/NumpadEnter
    expect(
      shouldBlockQuestionWriteEnter({ key: "Process", code: "Enter", isComposing: true, keyCode: 229 }, false),
    ).toBe(true);
    expect(
      shouldBlockQuestionWriteEnter(
        { key: "Process", code: "NumpadEnter", isComposing: true, keyCode: 229 },
        false,
      ),
    ).toBe(true);

    // Normal Enter outside IME MUST NOT be blocked
    expect(
      shouldBlockQuestionWriteEnter({ key: "Enter", code: "Enter", isComposing: false, keyCode: 13 }, false),
    ).toBe(false);

    // Non-Enter keys during IME MUST NOT be blocked
    expect(
      shouldBlockQuestionWriteEnter({ key: "Process", code: "KeyA", isComposing: true, keyCode: 229 }, true),
    ).toBe(false);
    expect(
      shouldBlockQuestionWriteEnter({ key: "a", code: "KeyA", isComposing: true, keyCode: 229 }, true),
    ).toBe(false);
  });

  it("wires IME handlers on BOTH .question-write-input fields and uses useVisibleClock in QuestionBar.tsx", () => {
    const src = readSrc("web/src/QuestionBar.tsx");

    expect(src).toContain('import { useVisibleClock } from "./visible-clock.ts";');
    expect(src).toContain('useVisibleClock(1_000, typeof question.ends === "number")');
    expect(src).not.toContain("setInterval");

    const writeInputs = [...src.matchAll(/<input[\s\S]*?className="question-write-input"[\s\S]*?\/>/g)];
    expect(writeInputs).toHaveLength(2);
    for (const match of writeInputs) {
      const tag = match[0];
      expect(tag).toContain("onCompositionStart");
      expect(tag).toContain("onCompositionEnd");
      expect(tag).toContain("onKeyDown={handleWriteInputKeyDown}");
    }
  });

  it("restores desktop Composer focus on truthy -> falsy chat?.question on same paneId strictly when all safety guards hold", () => {
    const fakeBody = { tagName: "BODY" };
    const fakeButton = { tagName: "BUTTON" };

    const validBase = {
      prev: { paneId: "p1", hasQuestion: true },
      paneId: "p1",
      hasQuestion: false,
      embed: false,
      isDesktopFinePointer: true,
      newPaneOpen: false,
      hasHelperTask: false,
      activeElement: fakeBody,
      body: fakeBody,
    };

    // Restores when activeElement is body or null
    expect(shouldRestoreComposerFocusAfterQuestion(validBase)).toBe(true);
    expect(shouldRestoreComposerFocusAfterQuestion({ ...validBase, activeElement: null })).toBe(true);

    // Must NOT restore on pane switch or null paneId
    expect(
      shouldRestoreComposerFocusAfterQuestion({
        ...validBase,
        prev: { paneId: "p1", hasQuestion: true },
        paneId: "p2",
      }),
    ).toBe(false);
    expect(shouldRestoreComposerFocusAfterQuestion({ ...validBase, paneId: null })).toBe(false);

    // Must NOT restore unless transitioning truthy -> falsy
    expect(
      shouldRestoreComposerFocusAfterQuestion({
        ...validBase,
        prev: { paneId: "p1", hasQuestion: false },
        hasQuestion: false,
      }),
    ).toBe(false);
    expect(
      shouldRestoreComposerFocusAfterQuestion({
        ...validBase,
        prev: { paneId: "p1", hasQuestion: false },
        hasQuestion: true,
      }),
    ).toBe(false);
    expect(
      shouldRestoreComposerFocusAfterQuestion({
        ...validBase,
        prev: { paneId: "p1", hasQuestion: true },
        hasQuestion: true,
      }),
    ).toBe(false);

    // Must NOT restore in embed mode or non-desktop/coarse pointer
    expect(shouldRestoreComposerFocusAfterQuestion({ ...validBase, embed: true })).toBe(false);
    expect(
      shouldRestoreComposerFocusAfterQuestion({ ...validBase, isDesktopFinePointer: false }),
    ).toBe(false);

    // Must NOT steal focus when NewPaneModal or SubagentView is open
    expect(shouldRestoreComposerFocusAfterQuestion({ ...validBase, newPaneOpen: true })).toBe(false);
    expect(shouldRestoreComposerFocusAfterQuestion({ ...validBase, hasHelperTask: true })).toBe(
      false,
    );

    // Must NOT steal focus when user already focused another control
    expect(
      shouldRestoreComposerFocusAfterQuestion({ ...validBase, activeElement: fakeButton }),
    ).toBe(false);

    // Source wiring check in App.tsx
    const appSrc = readSrc("web/src/App.tsx");
    expect(appSrc).toContain('window.matchMedia?.("(pointer: fine) and (min-width: 769px)")?.matches');
    expect(appSrc).toContain("shouldRestoreComposerFocusAfterQuestion");
    expect(appSrc).toContain("composerFocusRef.current?.()");
  });
});

describe("T-678 Deliverable 4: ModelPicker no-op close short-circuit", () => {
  const models: ModelChoiceItem[] = [
    {
      id: "anthropic/claude-opus-4-6",
      name: "Claude Opus 4.6",
      efforts: ["low", "medium", "high"],
      usual: "high",
    },
    {
      id: "gpt-5.4",
      name: "GPT-5.4",
      efforts: ["minimal", "low", "medium", "high", "xhigh"],
      usual: "medium",
    },
  ];

  it("short-circuits active model selection only when !modelError and active model matches", () => {
    const runs: ChatRuns = {
      model: { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
      effort: "high",
    };

    // Active model resolved via provider suffix -> short-circuit
    expect(
      shouldShortCircuitModelSelection({
        models,
        runs,
        modelError: null,
        modelId: "anthropic/claude-opus-4-6",
      }),
    ).toBe(true);

    // Different model -> must POST
    expect(
      shouldShortCircuitModelSelection({
        models,
        runs,
        modelError: null,
        modelId: "gpt-5.4",
      }),
    ).toBe(false);

    // Pending modelError -> must NOT short-circuit (allow retry)
    expect(
      shouldShortCircuitModelSelection({
        models,
        runs,
        modelError: "Switch failed",
        modelId: "anthropic/claude-opus-4-6",
      }),
    ).toBe(false);

    // Missing runs -> must NOT short-circuit
    expect(
      shouldShortCircuitModelSelection({
        models,
        runs: undefined,
        modelError: null,
        modelId: "anthropic/claude-opus-4-6",
      }),
    ).toBe(false);
  });

  it("short-circuits effort ONLY when !modelError and runs?.effort is explicitly present/non-empty and matches (never when defaulted from usual)", () => {
    const runsWithExplicitEffort: ChatRuns = {
      model: { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
      effort: "high",
    };

    // Explicit matching effort (case-insensitive & trimmed) -> short-circuit
    expect(
      shouldShortCircuitEffortSelection({
        runs: runsWithExplicitEffort,
        modelError: null,
        effort: "high",
      }),
    ).toBe(true);
    expect(
      shouldShortCircuitEffortSelection({
        runs: { ...runsWithExplicitEffort, effort: " HIGH " },
        modelError: null,
        effort: "high",
      }),
    ).toBe(true);

    // Different effort -> must POST
    expect(
      shouldShortCircuitEffortSelection({
        runs: runsWithExplicitEffort,
        modelError: null,
        effort: "medium",
      }),
    ).toBe(false);

    // Pending modelError -> must NOT short-circuit
    expect(
      shouldShortCircuitEffortSelection({
        runs: runsWithExplicitEffort,
        modelError: "Failed to set effort",
        effort: "high",
      }),
    ).toBe(false);

    // CRITICAL ANTI-TRAP: runs?.effort missing / empty / whitespace (defaulted from activeModel.usual = "high") -> MUST POST!
    expect(
      shouldShortCircuitEffortSelection({
        runs: { model: { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" } },
        modelError: null,
        effort: "high",
      }),
    ).toBe(false);
    expect(
      shouldShortCircuitEffortSelection({
        runs: { model: { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" }, effort: "" },
        modelError: null,
        effort: "high",
      }),
    ).toBe(false);
    expect(
      shouldShortCircuitEffortSelection({
        runs: { model: { id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" }, effort: "   " },
        modelError: null,
        effort: "high",
      }),
    ).toBe(false);
    expect(
      shouldShortCircuitEffortSelection({
        runs: undefined,
        modelError: null,
        effort: "high",
      }),
    ).toBe(false);
  });

  it("wires ModelPicker short-circuits into Composer.tsx handleChooseModel and handleChooseEffort", () => {
    const src = readSrc("web/src/Composer.tsx");
    const chooseModelBlock =
      src.match(/const handleChooseModel = [\s\S]*?\n  };/)?.[0] ?? "";
    const chooseEffortBlock =
      src.match(/const handleChooseEffort = [\s\S]*?\n  };/)?.[0] ?? "";

    expect(chooseModelBlock).toContain("shouldShortCircuitModelSelection");
    expect(chooseModelBlock.indexOf("shouldShortCircuitModelSelection")).toBeLessThan(
      chooseModelBlock.indexOf("onSelectModel(modelId)"),
    );
    expect(chooseEffortBlock).toContain("shouldShortCircuitEffortSelection");
    expect(chooseEffortBlock.indexOf("shouldShortCircuitEffortSelection")).toBeLessThan(
      chooseEffortBlock.indexOf("onSelectEffort(effort)"),
    );
  });
});
