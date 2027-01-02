// Adapted from ovis-sh/ovis (apps/web/client/chat/left-open.test.ts @ 2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2), MIT License

import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../web/src/Markdown.tsx";
import { Grows, hashOf, keepLast, requestFor } from "../web/src/ovis/left-open.ts";

describe("left-open utilities (ported from ovis)", () => {
  it("keeps the last ones, and those that somebody came to again", () => {
    const all = new Map<string, boolean>();
    for (let i = 0; i < 300; i += 1) keepLast(all, `${i}`, true);
    keepLast(all, "0", false);
    for (let i = 300; i < 320; i += 1) keepLast(all, `${i}`, true);
    expect([all.size, all.get("0"), all.has("1"), all.has("20"), all.has("21")]).toEqual([300, false, false, false, true]);
  });

  it("knows a long text again by a few signs, and another one as another, also of the same length", () => {
    const baseLines = Array.from({ length: 5_000 }, (_, i) => `const line_${i} = 7;`);
    const baseFile = baseLines.join("\n");
    const file = (changed = -1): string => {
      if (changed < 0) return baseFile;
      const lines = baseLines.slice();
      lines[changed] = `const line_${changed} = 8;`;
      return lines.join("\n");
    };
    const names = new Set<string>([hashOf(file(-1)), hashOf(baseFile)]);
    for (let i = 0; i < 5_000; i += 50) {
      names.add(hashOf(file(i)));
    }
    expect(names.size).toBe(101);
    expect(hashOf(file(3)).length).toBeLessThan(30);
  });

  it("sends one draft by one request, and what differs from it in a letter, a comment or a file by another", () => {
    const mark = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const file = (name: string, lastModified = 1): File => new File(["abc"], name, { lastModified });
    const all = [
      requestFor(mark, "Only once", []),
      requestFor(mark, "Only twic", []),
      requestFor(mark, "> a comment\n\nOnly once", []),
      requestFor(mark, "Only once", [file("a.png")]),
      requestFor(mark, "Only once", [file("b.png")]),
      requestFor(mark, "Only once", [file("a.png", 2)]),
      requestFor("1f8fad5b-d9cb-469f-a165-70867728950e", "Only once", []),
      requestFor("k3j9x", "Only once", []),
    ];
    expect(new Set(all).size).toBe(all.length);
    expect(requestFor(mark, "Only once", [file("a.png")])).toBe(all[3]!);
    for (const one of all) expect(one).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  });
});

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
