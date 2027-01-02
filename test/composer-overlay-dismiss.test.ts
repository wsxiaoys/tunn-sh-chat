import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  attachCaptureEscapeDismiss,
  attachPageHideDismiss,
  Composer,
  type EscapeKeyEventLike,
  getModelTriggerTitle,
  isModelPickerBlockedStatus,
  type PageHideWindowLike,
  type PageVisibilityDocumentLike,
  shouldAutoCloseModelPicker,
  type WindowKeydownTargetLike,
} from "../web/src/Composer.tsx";

function baseComposerProps(
  overrides: Partial<React.ComponentProps<typeof Composer>> = {},
): React.ComponentProps<typeof Composer> {
  return {
    paneId: "pane-1",
    draft: "",
    status: "idle",
    runs: {
      model: { id: "gemini-4-neon", name: "Gemini Neon" },
      effort: "high",
    },
    models: [
      {
        id: "gemini-4-neon",
        name: "Gemini Neon",
        efforts: ["low", "medium", "high"],
        usual: "high",
      },
      {
        id: "gemini-4-carbon",
        name: "Gemini Carbon",
        efforts: ["low", "medium", "high"],
        usual: "medium",
      },
    ],
    commands: [
      { name: "compact", about: "Compact conversation" },
      { name: "clear", about: "Start a new conversation" },
    ],
    sending: false,
    actionBusy: false,
    sendError: null,
    onChangeDraft: () => {},
    onSend: () => {},
    onInterrupt: () => {},
    ...overrides,
  };
}

class FakeKeyEvent implements EscapeKeyEventLike {
  readonly key: string;
  readonly isComposing: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;

  constructor(
    key: string,
    opts: { isComposing?: boolean; cancelable?: boolean; defaultPrevented?: boolean } = {},
  ) {
    this.key = key;
    this.isComposing = opts.isComposing ?? false;
    this.cancelable = opts.cancelable ?? true;
    this.defaultPrevented = opts.defaultPrevented ?? false;
  }

  preventDefault(): void {
    if (this.cancelable) {
      this.defaultPrevented = true;
    }
  }
}

class FakeWindowKeydownTarget implements WindowKeydownTargetLike<FakeKeyEvent> {
  readonly captureListeners = new Set<(e: FakeKeyEvent) => void>();
  readonly bubbleListeners = new Set<(e: FakeKeyEvent) => void>();

  addEventListener(
    _type: "keydown",
    listener: (e: FakeKeyEvent) => void,
    options?: boolean | AddEventListenerOptions,
  ): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    if (capture) {
      this.captureListeners.add(listener);
    } else {
      this.bubbleListeners.add(listener);
    }
  }

  removeEventListener(
    _type: "keydown",
    listener: (e: FakeKeyEvent) => void,
    options?: boolean | EventListenerOptions,
  ): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    if (capture) {
      this.captureListeners.delete(listener);
    } else {
      this.bubbleListeners.delete(listener);
    }
  }

  dispatchKeyDown(event: FakeKeyEvent): boolean {
    for (const fn of [...this.captureListeners]) {
      fn(event);
    }
    for (const fn of [...this.bubbleListeners]) {
      fn(event);
    }
    return !event.defaultPrevented;
  }
}

class FakeVisibilityDocument implements PageVisibilityDocumentLike {
  visibilityState: "visible" | "hidden" = "visible";
  readonly listeners = new Set<() => void>();

  addEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "visibilitychange", listener: () => void): void {
    this.listeners.delete(listener);
  }

  setVisibility(next: "visible" | "hidden"): void {
    this.visibilityState = next;
    for (const fn of [...this.listeners]) {
      fn();
    }
  }
}

class FakePageHideWindow implements PageHideWindowLike {
  readonly listeners = new Set<() => void>();

  addEventListener(_type: "pagehide", listener: () => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "pagehide", listener: () => void): void {
    this.listeners.delete(listener);
  }

  emitPageHide(): void {
    for (const fn of [...this.listeners]) {
      fn();
    }
  }
}

describe("Composer ModelPicker blocked-status guard", () => {
  it("disables .model-trigger with a clear prompt title when status === blocked", () => {
    const blockedHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ status: "blocked" })),
    );
    const triggerMatch = /<button([^>]*)class="model-trigger"([^>]*)>/.exec(blockedHtml);
    expect(triggerMatch).not.toBeNull();
    const attrs = `${triggerMatch![1]!}${triggerMatch![2]!}`;
    expect(attrs).toContain("disabled");
    expect(attrs).toContain(
      'title="Respond to the prompt before switching model or effort"',
    );

    const workingHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ status: "working" })),
    );
    const workingMatch = /<button([^>]*)class="model-trigger"([^>]*)>/.exec(workingHtml);
    expect(workingMatch).not.toBeNull();
    const workingAttrs = `${workingMatch![1]!}${workingMatch![2]!}`;
    expect(workingAttrs).toContain("disabled");
    expect(workingAttrs).toContain('title="Wait for turn to finish to switch model"');

    const idleHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ status: "idle" })),
    );
    const idleMatch = /<button([^>]*)class="model-trigger"([^>]*)>/.exec(idleHtml);
    expect(idleMatch).not.toBeNull();
    const idleAttrs = `${idleMatch![1]!}${idleMatch![2]!}`;
    expect(idleAttrs).not.toContain("disabled");
    expect(idleAttrs).toContain('title="Switch model or effort"');

    const busyHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ status: "idle", modelBusy: true })),
    );
    const busyMatch = /<button([^>]*)class="model-trigger"([^>]*)>/.exec(busyHtml);
    expect(busyMatch).not.toBeNull();
    const busyAttrs = `${busyMatch![1]!}${busyMatch![2]!}`;
    expect(busyAttrs).toContain("disabled");
    expect(busyAttrs).toContain('title="Switch model or effort"');
  });

  it("auto-closes an open ModelPicker when status becomes blocked or working or models disappear", () => {
    expect(isModelPickerBlockedStatus("blocked")).toBe(true);
    expect(isModelPickerBlockedStatus("working")).toBe(true);
    expect(isModelPickerBlockedStatus("idle")).toBe(false);
    expect(isModelPickerBlockedStatus("done")).toBe(false);
    expect(isModelPickerBlockedStatus(null)).toBe(false);

    expect(getModelTriggerTitle("working")).toBe("Wait for turn to finish to switch model");
    expect(getModelTriggerTitle("blocked")).toBe(
      "Respond to the prompt before switching model or effort",
    );
    expect(getModelTriggerTitle("idle")).toBe("Switch model or effort");
    expect(getModelTriggerTitle(null)).toBe("Switch model or effort");

    expect(shouldAutoCloseModelPicker("blocked", true, true)).toBe(true);
    expect(shouldAutoCloseModelPicker("working", true, true)).toBe(true);
    expect(shouldAutoCloseModelPicker("idle", false, true)).toBe(true);
    expect(shouldAutoCloseModelPicker("idle", true, true)).toBe(false);
    expect(shouldAutoCloseModelPicker("blocked", true, false)).toBe(false);
  });
});

describe("Composer window-level capture Escape dismissal", () => {
  it("dismisses an open overlay in capture phase with defaultPrevented === true and stops after detach", () => {
    const win = new FakeWindowKeydownTarget();
    let dismissed = 0;
    let bubbleSawUnprevented = 0;

    // Simulate global bubble-phase Escape handler (e.g. App drawer / SubagentView)
    win.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        bubbleSawUnprevented += 1;
      }
    });

    const detach = attachCaptureEscapeDismiss(win, () => {
      dismissed += 1;
    });
    expect(win.captureListeners.size).toBe(1);

    // Non-Escape key does not dismiss or call preventDefault
    const enterEvent = new FakeKeyEvent("Enter");
    win.dispatchKeyDown(enterEvent);
    expect(dismissed).toBe(0);
    expect(enterEvent.defaultPrevented).toBe(false);

    // Window-level Escape dismisses overlay in capture phase and sets defaultPrevented === true
    const escEvent = new FakeKeyEvent("Escape");
    const dispatchResult = win.dispatchKeyDown(escEvent);
    expect(dismissed).toBe(1);
    expect(escEvent.defaultPrevented).toBe(true);
    expect(dispatchResult).toBe(false);
    expect(bubbleSawUnprevented).toBe(0);

    // Once overlay closes (detached), window Escape leaves defaultPrevented === false
    detach();
    expect(win.captureListeners.size).toBe(0);
    const afterDetachEvent = new FakeKeyEvent("Escape");
    win.dispatchKeyDown(afterDetachEvent);
    expect(dismissed).toBe(1);
    expect(afterDetachEvent.defaultPrevented).toBe(false);
    expect(bubbleSawUnprevented).toBe(1);
  });

  it("ignores Escape when IME composing or already defaultPrevented", () => {
    const win = new FakeWindowKeydownTarget();
    let composing = false;
    let dismissed = 0;

    const detach = attachCaptureEscapeDismiss(
      win,
      () => {
        dismissed += 1;
      },
      () => composing,
    );

    const imeEvent = new FakeKeyEvent("Escape", { isComposing: true });
    win.dispatchKeyDown(imeEvent);
    expect(dismissed).toBe(0);
    expect(imeEvent.defaultPrevented).toBe(false);

    composing = true;
    const refComposingEvent = new FakeKeyEvent("Escape");
    win.dispatchKeyDown(refComposingEvent);
    expect(dismissed).toBe(0);
    expect(refComposingEvent.defaultPrevented).toBe(false);
    composing = false;

    const alreadyHandled = new FakeKeyEvent("Escape", { defaultPrevented: true });
    win.dispatchKeyDown(alreadyHandled);
    expect(dismissed).toBe(0);

    detach();
  });
});

describe("Composer page hide / visibilitychange popover dismissal", () => {
  it("dismisses popovers on visibilitychange -> hidden and on pagehide, ignoring visible", () => {
    const doc = new FakeVisibilityDocument();
    const win = new FakePageHideWindow();
    let dismissCount = 0;

    const detach = attachPageHideDismiss(doc, win, () => {
      dismissCount += 1;
    });
    expect(doc.listeners.size).toBe(1);
    expect(win.listeners.size).toBe(1);

    // Switching to visible does not dismiss
    doc.setVisibility("visible");
    expect(dismissCount).toBe(0);

    // Switching to hidden dismisses
    doc.setVisibility("hidden");
    expect(dismissCount).toBe(1);

    // Firing pagehide dismisses
    win.emitPageHide();
    expect(dismissCount).toBe(2);

    // Cleanup removes both listeners
    detach();
    expect(doc.listeners.size).toBe(0);
    expect(win.listeners.size).toBe(0);

    doc.setVisibility("hidden");
    win.emitPageHide();
    expect(dismissCount).toBe(2);
  });
});
