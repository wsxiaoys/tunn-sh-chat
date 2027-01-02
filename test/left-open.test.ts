// Adapted from ovis-sh/ovis (apps/web/client/chat/left-open.test.ts @ 2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2), MIT License

import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../web/src/Markdown.tsx";
import { Grows } from "../web/src/ovis/left-open.ts";

describe("Grows streaming context with Markdown unclosed blocks", () => {
  it("keeps streaming unclosed nested fences inside a single code block without jumping out", () => {
    const partial = [
      "Send this prompt:",
      "",
      "```text",
      "Run checks:",
      "",
      "```bash",
      "bun test",
      "```",
      "",
      "Still streaming more instructions...",
    ].join("\n");

    const streamingHtml = renderToStaticMarkup(
      React.createElement(
        Grows.Provider,
        { value: true },
        React.createElement(Markdown, { text: partial }),
      ),
    );
    expect(streamingHtml).toContain("<p>Send this prompt:</p>");
    expect((streamingHtml.match(/class="code-block"/g) ?? []).length).toBe(1);
    expect(streamingHtml).toContain("Still streaming more instructions...");
    expect(streamingHtml).not.toContain("<p>Still streaming more instructions...</p>");
  });

  it("renders streaming unclosed code fences and incomplete inline syntax cleanly", () => {
    const partialFence = "Intro\n\n```ts title=\"src/demo.ts\"\nexport const ok = true;\n// still typing";
    const fenceHtml = renderToStaticMarkup(
      React.createElement(Markdown, { text: partialFence, streaming: true }),
    );
    expect(fenceHtml).toContain("<span>ts · src/demo.ts</span>");
    expect(fenceHtml).toContain("export const ok = true;");
    expect(fenceHtml).toContain("// still typing");

    const partialInline = "Working on **bold not closed yet and `inline code";
    const inlineHtml = renderToStaticMarkup(
      React.createElement(Markdown, { text: partialInline, streaming: true }),
    );
    expect(inlineHtml).toContain("Working on **bold not closed yet and `inline code");
  });
});
