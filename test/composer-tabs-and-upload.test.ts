import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../web/src/Composer.tsx";
import { UploadIcon } from "../web/src/Icons.tsx";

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

describe("UploadIcon", () => {
  it("renders a crisp 24x24 upload tray SVG with expected stroke attributes", () => {
    const html = renderToStaticMarkup(React.createElement(UploadIcon, { size: 16 }));
    expect(html).toContain('width="16"');
    expect(html).toContain('height="16"');
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('stroke-width="1.9"');
    expect(html).toContain('stroke-linecap="round"');
    expect(html).toContain('stroke-linejoin="round"');
    expect(html).toContain('d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"');
    expect(html).toContain('points="17 8 12 3 7 8"');
    expect(html).toContain('<line x1="12" y1="3" x2="12" y2="15"></line>');
  });
});

describe("Composer [N] Tabs button and UploadIcon", () => {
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

  it("renders crisp 24x24 UploadIcon (size 16) inside .attach-btn instead of PaperclipIcon", () => {
    const html = renderToStaticMarkup(
      React.createElement(Composer, baseComposerProps({ embed: false })),
    );

    const attachMatch = /<button[^>]*class="attach-btn"[^>]*>([\s\S]*?)<\/button>/.exec(html);
    expect(attachMatch).not.toBeNull();
    const attachInner = attachMatch![1]!;
    expect(attachInner).toContain('width="16"');
    expect(attachInner).toContain('height="16"');
    expect(attachInner).toContain('viewBox="0 0 24 24"');
    expect(attachInner).toContain('points="17 8 12 3 7 8"');
    expect(attachInner).not.toContain('viewBox="0 0 16 16"');
  });
});
