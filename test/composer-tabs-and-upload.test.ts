import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Composer,
  computePopoverMaxHeight,
  MODEL_MENU_MAX_HEIGHT_PX,
  resolveComposerModelLabel,
  SLASH_MENU_MAX_HEIGHT_PX,
} from "../web/src/Composer.tsx";
import { PlusIcon } from "../web/src/Icons.tsx";

function baseComposerProps(
  overrides: Partial<React.ComponentProps<typeof Composer>> = {},
): React.ComponentProps<typeof Composer> {
  return {
    paneId: "t9g",
    draft: "",
    status: "idle" as const,
    runs: {
      model: { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
      context: { used: 42_000, window: 200_000 },
    },
    models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6", efforts: [], usual: "medium" }],
    sending: false,
    actionBusy: false,
    sendError: null,
    onChangeDraft: () => {},
    onSend: () => {},
    onInterrupt: () => {},
    ...overrides,
  };
}

describe("PlusIcon", () => {
  it("renders a crisp 16x16 plus SVG with expected stroke attributes", () => {
    const html = renderToStaticMarkup(React.createElement(PlusIcon, { size: 16 }));
    expect(html).toContain('width="16"');
    expect(html).toContain('height="16"');
    expect(html).toContain('viewBox="0 0 16 16"');
    expect(html).toContain('stroke-width="1.75"');
    expect(html).toContain('stroke-linecap="round"');
    expect(html).toContain('stroke-linejoin="round"');
    expect(html).toContain('d="M8 3.25v9.5M3.25 8h9.5"');
  });
});

describe("Composer [N] Tabs button and PlusIcon", () => {
  it("renders the bottom-left [N] Tabs link in embed mode when tabCount is provided", () => {
    const html = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ embed: true, tabCount: 3 })),
    );

    expect(html).toContain('class="composer-tabs-btn"');
    expect(html).toContain('href="/__tunn_tabs"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-label="Open tabs (3 tabs)"');
    expect(html).toContain('title="Switch tab"');
    expect(html).toContain(">3</a>");

    // Must appear inside .composer-meta-inline strictly before .model-trigger
    const metaIdx = html.indexOf('class="composer-meta-inline"');
    const tabsIdx = html.indexOf('class="composer-tabs-btn"');
    const modelIdx = html.indexOf('class="model-trigger"');
    expect(metaIdx).toBeGreaterThan(-1);
    expect(tabsIdx).toBeGreaterThan(metaIdx);
    expect(modelIdx).toBeGreaterThan(tabsIdx);
  });

  it("uses singular aria-label for 1 tab and renders 0 cleanly", () => {
    const oneHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ embed: true, tabCount: 1 })),
    );
    expect(oneHtml).toContain('aria-label="Open tabs (1 tab)"');
    expect(oneHtml).toContain(">1</a>");

    const zeroHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ embed: true, tabCount: 0 })),
    );
    expect(zeroHtml).toContain('aria-label="Open tabs (0 tabs)"');
    expect(zeroHtml).toContain(">0</a>");
  });

  it("hides the [N] Tabs button in embed mode when tabCount is null or omitted", () => {
    const nullHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ embed: true, tabCount: null })),
    );
    expect(nullHtml).not.toContain("composer-tabs-btn");
    expect(nullHtml).not.toContain("/__tunn_tabs");

    const omittedHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ embed: true })),
    );
    expect(omittedHtml).not.toContain("composer-tabs-btn");
    expect(omittedHtml).not.toContain("/__tunn_tabs");
  });

  it("hides the [N] Tabs button in non-embed mode even when tabCount is provided", () => {
    const desktopHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ embed: false, tabCount: 4 })),
    );
    expect(desktopHtml).not.toContain("composer-tabs-btn");
    expect(desktopHtml).not.toContain("/__tunn_tabs");
  });

  it("renders crisp 16x16 PlusIcon (size 16) inside .attach-btn instead of UploadIcon or PaperclipIcon", () => {
    const html = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ embed: false })),
    );

    const attachMatch = /<button([^>]*)class="attach-btn"([^>]*)>([\s\S]*?)<\/button>/.exec(html);
    expect(attachMatch).not.toBeNull();
    const attachAttrs = `${attachMatch![1]!}${attachMatch![2]!}`;
    const attachInner = attachMatch![3]!;
    expect(attachAttrs).toContain('aria-label="Attach image or file"');
    expect(attachAttrs).toContain('title="Attach image or file"');
    expect(attachInner).toContain('width="16"');
    expect(attachInner).toContain('height="16"');
    expect(attachInner).toContain('viewBox="0 0 16 16"');
    expect(attachInner).toContain('stroke-width="1.75"');
    expect(attachInner).toContain('d="M8 3.25v9.5M3.25 8h9.5"');
    expect(attachInner).not.toContain('viewBox="0 0 24 24"');
    expect(attachInner).not.toContain('M12.25 7.25');
  });

  it("does not masquerade blocked status as working (no Stop button or steer placeholder)", () => {
    const blockedHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ status: "blocked" })),
    );
    expect(blockedHtml).toContain('placeholder="Message agent…"');
    expect(blockedHtml).not.toContain("Type to steer or queue next message");
    expect(blockedHtml).toContain('aria-label="Send message"');
    expect(blockedHtml).not.toContain('aria-label="Stop agent"');

    const workingHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ status: "working" })),
    );
    expect(workingHtml).toContain('placeholder="Type to steer or queue next message…"');
    expect(workingHtml).toContain('aria-label="Stop agent"');
  });
});

describe("Composer queue strip", () => {
  it("renders a compact single-line count label when queuedCount > 0 and queue text is empty", () => {
    const oneHtml = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ status: "working", queue: [], queuedCount: 1 })),
    );
    expect(oneHtml).toContain('class="queue-strip queue-strip-compact"');
    expect(oneHtml).toContain(">1 message queued</span>");
    expect(oneHtml).not.toContain(">Queued</span>");
    expect(oneHtml).not.toContain("queue-strip-items");

    const manyHtml = renderToStaticMarkup(
      React.createElement(
        Composer,
        baseComposerProps({
          status: "working",
          queue: [],
          queuedCount: 3,
          queueClears: true,
          canReadNow: true,
          onReadNow: () => {},
        }),
      ),
    );
    expect(manyHtml).toContain('class="queue-strip queue-strip-compact"');
    expect(manyHtml).toContain(">3 messages queued</span>");
    expect(manyHtml).toContain("starts new conversation");
    expect(manyHtml).toContain("Read now");
    expect(manyHtml).not.toContain("queue-strip-items");
  });

  it("keeps rendering queued message items cleanly when queue text is available", () => {
    const singleHtml = renderToStaticMarkup(
      React.createElement(
        Composer,
        baseComposerProps({
          status: "working",
          queue: ["Also check mobile layout"],
          queuedCount: 1,
        }),
      ),
    );
    expect(singleHtml).toContain('class="queue-strip"');
    expect(singleHtml).not.toContain("queue-strip-compact");
    expect(singleHtml).toContain(">Queued</span>");
    expect(singleHtml).toContain('class="queue-strip-items"');
    expect(singleHtml).toContain("Also check mobile layout");

    const multiHtml = renderToStaticMarkup(
      React.createElement(
        Composer,
        baseComposerProps({
          status: "working",
          queue: ["First follow-up", "Second follow-up"],
          queuedCount: 2,
        }),
      ),
    );
    expect(multiHtml).toContain(">Queued (2)</span>");
    expect(multiHtml).toContain("First follow-up");
    expect(multiHtml).toContain("Second follow-up");
  });
});

describe("Composer model display name and dynamic popover height", () => {
  it("resolves friendly display name from models instead of raw slug gemini-4-carbon", () => {
    const models = [
      { id: "gemini-4-carbon", name: "Gemini Carbon", efforts: ["low", "medium", "high"], usual: "medium" },
      { id: "gemini-pro-orchestrator-neon", name: "Gemini Neon", efforts: ["low", "medium", "high"], usual: "high" },
    ];
    const runs = {
      model: { id: "gemini-4-carbon", name: "gemini-4-carbon" },
      effort: "medium",
    };

    expect(resolveComposerModelLabel(models, runs)).toBe("Gemini Carbon");
    expect(resolveComposerModelLabel([], runs)).toBe("gemini-4-carbon");
    expect(resolveComposerModelLabel(models, undefined)).toBeNull();

    const html = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ models, runs })),
    );
    expect(html).toContain(">Gemini Carbon · medium</span>");
    expect(html).not.toContain("gemini-4-carbon");
  });

  it("computes dynamic popover maxHeight from available space above .composer-shell", () => {
    expect(computePopoverMaxHeight(600, MODEL_MENU_MAX_HEIGHT_PX)).toBe(360);
    expect(computePopoverMaxHeight(600, SLASH_MENU_MAX_HEIGHT_PX)).toBe(240);
    expect(computePopoverMaxHeight(220, MODEL_MENU_MAX_HEIGHT_PX)).toBe(208);
    expect(computePopoverMaxHeight(180, SLASH_MENU_MAX_HEIGHT_PX)).toBe(168);
    // Keep top clearance >= 4px even when spaceAbove is tight (popover bottom is shellTop - 6)
    expect(computePopoverMaxHeight(120, MODEL_MENU_MAX_HEIGHT_PX)).toBe(110);
    expect(computePopoverMaxHeight(0)).toBeUndefined();
  });
});
