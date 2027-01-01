import { afterEach, describe, expect, it } from "bun:test";
import { copyText } from "../web/src/copy.ts";

const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const origDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
const origWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

function restoreGlobals() {
  if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator);
  else delete (globalThis as Record<string, unknown>).navigator;

  if (origDocument) Object.defineProperty(globalThis, "document", origDocument);
  else delete (globalThis as Record<string, unknown>).document;

  if (origWindow) Object.defineProperty(globalThis, "window", origWindow);
  else delete (globalThis as Record<string, unknown>).window;
}

afterEach(() => {
  restoreGlobals();
});

function installMockDom(opts: {
  execResult: boolean;
  fireCopyEvent?: boolean;
  initialScrollX?: number;
  initialScrollY?: number;
  driftScrollOnFocus?: boolean;
}) {
  const listeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>();
  let copiedViaEvent: string | null = null;
  let appended: unknown[] = [];
  let removed = false;
  let focusRestored: Array<{ preventScroll?: boolean } | undefined> = [];
  let scrollRestored: Array<[number, number]> = [];

  const prevButton = {
    focus(options?: { preventScroll?: boolean }) {
      focusRestored.push(options);
    },
  };

  const mockWindow = {
    scrollX: opts.initialScrollX ?? 0,
    scrollY: opts.initialScrollY ?? 120,
    scrollTo(x: number, y: number) {
      scrollRestored.push([x, y]);
      mockWindow.scrollX = x;
      mockWindow.scrollY = y;
    },
  };

  const mockDocument = {
    activeElement: prevButton,
    body: {
      appendChild(node: unknown) {
        appended.push(node);
        return node;
      },
      removeChild(node: unknown) {
        removed = true;
        return node;
      },
    },
    getSelection() {
      return {
        rangeCount: 0,
        getRangeAt() {
          throw new Error("empty");
        },
        removeAllRanges() {},
        addRange() {},
      };
    },
    createElement(tag: string) {
      const attrs = new Map<string, string>();
      const ta = {
        tagName: tag.toUpperCase(),
        value: "",
        readOnly: false,
        tabIndex: 0,
        style: {} as Record<string, string>,
        parentNode: mockDocument.body,
        setAttribute(k: string, v: string) {
          attrs.set(k, v);
        },
        focus() {
          if (opts.driftScrollOnFocus) {
            mockWindow.scrollY = 0;
          }
        },
        select() {},
        setSelectionRange() {},
        remove() {
          removed = true;
        },
      };
      return ta;
    },
    addEventListener(type: string, fn: (e: unknown) => void, capture = false) {
      const list = listeners.get(type) ?? [];
      list.push({ fn, capture: Boolean(capture) });
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: (e: unknown) => void, capture = false) {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn || entry.capture !== Boolean(capture)),
      );
    },
    execCommand(cmd: string) {
      if (cmd !== "copy") return false;
      if (opts.fireCopyEvent !== false) {
        let prevented = false;
        const event = {
          preventDefault() {
            prevented = true;
          },
          clipboardData: {
            setData(mime: string, data: string) {
              if (mime === "text/plain" && prevented) {
                copiedViaEvent = data;
              }
            },
          },
        };
        for (const entry of listeners.get("copy") ?? []) {
          entry.fn(event);
        }
      }
      return opts.execResult;
    },
  };

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: mockDocument,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: mockWindow,
  });

  return {
    get copiedViaEvent() {
      return copiedViaEvent;
    },
    get appended() {
      return appended;
    },
    get removed() {
      return removed;
    },
    get remainingCopyListeners() {
      return (listeners.get("copy") ?? []).length;
    },
    focusRestored,
    scrollRestored,
  };
}

describe("copyText", () => {
  it("uses navigator.clipboard.writeText when available and returns true", async () => {
    const writes: string[] = [];
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          async writeText(text: string) {
            writes.push(text);
          },
        },
      },
    });

    const ok = await copyText("hello secure clipboard");
    expect(ok).toBe(true);
    expect(writes).toEqual(["hello secure clipboard"]);
  });

  it("falls back to execCommand + capturing copy event when navigator.clipboard is undefined (non-HTTPS)", async () => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {},
    });
    const dom = installMockDom({
      execResult: true,
      initialScrollX: 0,
      initialScrollY: 240,
      driftScrollOnFocus: true,
    });

    const ok = await copyText("non-https copy payload");
    expect(ok).toBe(true);
    expect(dom.copiedViaEvent).toBe("non-https copy payload");
    expect(dom.appended).toHaveLength(1);
    expect(dom.removed).toBe(true);
    expect(dom.remainingCopyListeners).toBe(0);
    expect(dom.focusRestored).toEqual([{ preventScroll: true }]);
    expect(dom.scrollRestored).toEqual([[0, 240]]);
  });

  it("falls back when navigator.clipboard.writeText rejects", async () => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          async writeText() {
            throw new Error("NotAllowedError");
          },
        },
      },
    });
    const dom = installMockDom({ execResult: true });

    const ok = await copyText("fallback after reject");
    expect(ok).toBe(true);
    expect(dom.copiedViaEvent).toBe("fallback after reject");
    expect(dom.removed).toBe(true);
    expect(dom.remainingCopyListeners).toBe(0);
  });

  it("returns false when both navigator.clipboard and execCommand fail", async () => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {},
    });
    const dom = installMockDom({ execResult: false, fireCopyEvent: false });

    const ok = await copyText("blocked copy");
    expect(ok).toBe(false);
    expect(dom.removed).toBe(true);
    expect(dom.remainingCopyListeners).toBe(0);
  });
});
