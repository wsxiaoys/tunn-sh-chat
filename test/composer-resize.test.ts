import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { syncViewportHeight, type ViewportStyleTarget } from "../web/src/App.tsx";
import {
  MAX_COMPOSER_HEIGHT_PX,
  MIN_COMPOSER_HEIGHT_PX,
  syncTextareaHeight,
  type TextareaHeightLike,
} from "../web/src/Composer.tsx";

function createFakeTextarea(opts: {
  clientWidth: number;
  scrollHeight: number | (() => number);
  initialHeight?: string;
}) {
  const heightWrites: string[] = [];
  let scrollHeightReads = 0;
  let currentHeight = opts.initialHeight ?? "";

  const ta: TextareaHeightLike = {
    get clientWidth() {
      return opts.clientWidth;
    },
    get scrollHeight() {
      scrollHeightReads += 1;
      return typeof opts.scrollHeight === "function" ? opts.scrollHeight() : opts.scrollHeight;
    },
    style: {
      get height() {
        return currentHeight;
      },
      set height(value: string) {
        currentHeight = value;
        heightWrites.push(value);
      },
    },
  };

  return {
    ta,
    heightWrites,
    getScrollHeightReads: () => scrollHeightReads,
  };
}

function createFakeRootStyle(initial: Record<string, string> = {}) {
  const props = new Map<string, string>(Object.entries(initial));
  const removed: string[] = [];
  const root: ViewportStyleTarget = {
    style: {
      setProperty(property: string, value: string) {
        props.set(property, value);
      },
      removeProperty(property: string) {
        removed.push(property);
        const prev = props.get(property) ?? "";
        props.delete(property);
        return prev;
      },
    },
  };
  return { root, props, removed };
}

describe("syncTextareaHeight", () => {
  it("clears inline height on empty draft without measuring scrollHeight (even when offstage or narrow)", () => {
    for (const width of [0, 1, 10, 368]) {
      const { ta, heightWrites, getScrollHeightReads } = createFakeTextarea({
        clientWidth: width,
        scrollHeight: 320,
        initialHeight: "192px",
      });

      syncTextareaHeight(ta, "");

      expect(ta.style.height).toBe("");
      expect(heightWrites).toEqual([""]);
      expect(getScrollHeightReads()).toBe(0);
    }
  });

  it("clears inline height for non-empty draft when clientWidth <= 0 instead of freezing 192px", () => {
    for (const width of [0, -4]) {
      const { ta, heightWrites, getScrollHeightReads } = createFakeTextarea({
        clientWidth: width,
        scrollHeight: 400,
        initialHeight: "192px",
      });

      syncTextareaHeight(ta, "Hello world from offstage pre-load");

      expect(ta.style.height).toBe("");
      expect(heightWrites).toEqual([""]);
      expect(getScrollHeightReads()).toBe(0);
    }
  });

  it("floors short single-line drafts at MIN_COMPOSER_HEIGHT_PX and avoids height jumps across empty <-> 1-line", () => {
    expect(MIN_COMPOSER_HEIGHT_PX).toBeGreaterThanOrEqual(48);
    expect(MIN_COMPOSER_HEIGHT_PX).toBeLessThanOrEqual(56);

    // Even if a browser/engine reports raw single-line scrollHeight below the floor (e.g. 33px or 35px),
    // syncTextareaHeight clamps up to MIN_COMPOSER_HEIGHT_PX so it matches CSS min-height seamlessly.
    for (const [draft, rawScrollHeight] of [
      ["H", 33],
      ["Hello", 35],
      ["/", MIN_COMPOSER_HEIGHT_PX],
    ] as const) {
      const { ta, heightWrites } = createFakeTextarea({
        clientWidth: 360,
        scrollHeight: rawScrollHeight,
      });

      syncTextareaHeight(ta, draft);
      expect(heightWrites).toEqual(["auto", `${MIN_COMPOSER_HEIGHT_PX}px`]);
      expect(ta.style.height).toBe(`${MIN_COMPOSER_HEIGHT_PX}px`);

      // Clearing back to empty drops inline height so CSS min-height keeps the exact same resting height.
      syncTextareaHeight(ta, "");
      expect(ta.style.height).toBe("");
    }
  });

  it("resets height to auto before measuring scrollHeight and applies natural height when between min and max", () => {
    const observedHeightsDuringMeasure: string[] = [];
    const { ta, heightWrites, getScrollHeightReads } = createFakeTextarea({
      clientWidth: 360,
      initialHeight: "140px",
      scrollHeight() {
        observedHeightsDuringMeasure.push(ta.style.height);
        return ta.style.height === "auto" ? 64 : 140;
      },
    });

    syncTextareaHeight(ta, "Line 1\nLine 2");

    expect(observedHeightsDuringMeasure).toEqual(["auto"]);
    expect(heightWrites).toEqual(["auto", "64px"]);
    expect(ta.style.height).toBe("64px");
    expect(getScrollHeightReads()).toBe(1);
  });

  it("clamps tall multi-line drafts to MAX_COMPOSER_HEIGHT_PX (192px)", () => {
    expect(MAX_COMPOSER_HEIGHT_PX).toBe(192);
    const { ta, heightWrites } = createFakeTextarea({
      clientWidth: 360,
      scrollHeight: 410,
    });

    syncTextareaHeight(ta, "a\nb\nc\nd\ne\nf\ng\nh\ni\nj");

    expect(heightWrites).toEqual(["auto", "192px"]);
    expect(ta.style.height).toBe("192px");
  });

  it("treats newline/whitespace drafts as non-empty and clears cleanly when scrollHeight <= 0", () => {
    const growing = createFakeTextarea({ clientWidth: 360, scrollHeight: 58 });
    syncTextareaHeight(growing.ta, "\n");
    expect(growing.ta.style.height).toBe("58px");

    const detached = createFakeTextarea({
      clientWidth: 360,
      scrollHeight: 0,
      initialHeight: "48px",
    });
    syncTextareaHeight(detached.ta, "non-empty");
    expect(detached.ta.style.height).toBe("");
  });

  it("keeps CSS .composer-card textarea min-height/max-height aligned with JS height constants and 16px mobile font-size", () => {
    const css = readFileSync(join(import.meta.dir, "../web/src/styles.css"), "utf8");
    const textareaBlock = css.match(/\.composer-card textarea\s*\{[^}]+\}/)?.[0] ?? "";
    expect(textareaBlock).toContain(`min-height: ${MIN_COMPOSER_HEIGHT_PX}px;`);
    expect(textareaBlock).toContain(`max-height: ${MAX_COMPOSER_HEIGHT_PX}px;`);
    expect(css).toMatch(/@media\s*\(max-width:\s*768px\)[\s\S]*?\.composer-card textarea[\s\S]*?font-size:\s*16px;/);
    expect(css).toMatch(/@media\s*\(pointer:\s*coarse\)[\s\S]*?\.composer-card textarea[\s\S]*?font-size:\s*16px;/);
  });
});

describe("syncViewportHeight", () => {
  it("uses visualViewport height and clamps negative offsetTop to 0", () => {
    const { root, props } = createFakeRootStyle();
    syncViewportHeight(root, {
      innerHeight: 844,
      visualViewport: { height: 459.6, offsetTop: -4 },
    });

    expect(props.get("--app-height")).toBe("460px");
    expect(props.get("--app-top")).toBe("0px");
  });

  it("falls back to window.innerHeight when visualViewport is missing or reports 0 height", () => {
    const a = createFakeRootStyle();
    syncViewportHeight(a.root, {
      innerHeight: 844,
      visualViewport: { height: 0, offsetTop: 0 },
    });
    expect(a.props.get("--app-height")).toBe("844px");
    expect(a.props.get("--app-top")).toBe("0px");

    const b = createFakeRootStyle();
    syncViewportHeight(b.root, {
      innerHeight: 800,
      visualViewport: null,
    });
    expect(b.props.get("--app-height")).toBe("800px");
    expect(b.props.get("--app-top")).toBe("0px");
  });

  it("removes stale --app-height when both visualViewport.height and window.innerHeight are 0", () => {
    const { root, props, removed } = createFakeRootStyle({
      "--app-height": "10px",
      "--app-top": "12px",
    });

    syncViewportHeight(root, {
      innerHeight: 0,
      visualViewport: { height: 0, offsetTop: 0 },
    });

    expect(props.has("--app-height")).toBe(false);
    expect(removed).toContain("--app-height");
    expect(props.get("--app-top")).toBe("0px");
  });
});
