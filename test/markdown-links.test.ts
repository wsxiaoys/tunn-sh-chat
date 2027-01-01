import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatEntry } from "../src/types.ts";
import { Markdown, resolveMarkdownHref } from "../web/src/Markdown.tsx";
import { NoteRow } from "../web/src/NoteRow.tsx";
import { TimelineList } from "../web/src/Timeline.tsx";

describe("resolveMarkdownHref", () => {
  it("preserves http://, https://, and mailto: unchanged in both embed and non-embed modes", () => {
    const allowed = [
      "https://example.com",
      "https://example.com/docs?q=1#section",
      "http://localhost:3000/foo",
      "HTTP://LOCALHOST:8080/bar",
      "mailto:a@b.com",
      "Mailto:dev@example.org?subject=Hello",
    ];

    for (const href of allowed) {
      expect(resolveMarkdownHref(href, false)).toBe(href);
      expect(resolveMarkdownHref(href, true)).toBe(href);
    }
  });

  it("maps valid file:// URIs to /__tunn_file?uri=... only in embed mode", () => {
    const validFiles = [
      "file:///home/dev/app.dart#L10-L20",
      "file://~/notes.md:12:4",
      "file:///C:/foo/bar.ts:42",
      "file:///home/dev/fct/repos/tunn.sh/flutter/lib/features/terminal/presentation/terminal_page.dart#L100-L120",
      "file://localhost/home/dev/app.dart",
      "FILE:///home/dev/UPPER.md",
      "file:///path/with%20spaces/file.ts#L5",
      "file:///a",
    ];

    for (const href of validFiles) {
      expect(resolveMarkdownHref(href, true)).toBe(`/__tunn_file?uri=${encodeURIComponent(href)}`);
      expect(resolveMarkdownHref(href, false)).toBeUndefined();
    }
  });

  it("rejects empty file:// paths, control characters, and unsafe schemes in all modes", () => {
    const rejected = [
      "",
      "file://",
      "file:///",
      "file:////",
      "file:///   ",
      "file://   ",
      "file:/// /",
      "file:///#L10",
      "file://#L10",
      "file:///?foo=bar",
      "file:/home/dev/app.dart",
      "file:///home/dev/a\nb.ts",
      "file:///home/dev/a\rb.ts",
      "file:///home/dev/a\tb.ts",
      "file:///home/dev/a\u0000b.ts",
      "file:///home/dev/a\u001bb.ts",
      "file:///home/dev/a\u007fb.ts",
      "https://example.com/\nfoo",
      "mailto:a@b.com\r\nbcc:x@y.com",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "blob:https://example.com/123",
      "ftp://example.com/file.txt",
      "/relative/path",
      "//evil.example/foo",
      "/__tunn_file?uri=file:///etc/passwd",
    ];

    for (const href of rejected) {
      expect(resolveMarkdownHref(href, false)).toBeUndefined();
      expect(resolveMarkdownHref(href, true)).toBeUndefined();
    }
  });
});

describe("Markdown embed file:// rendering", () => {
  const sampleFileUri = "file:///home/dev/app.dart#L10-L20";
  const expectedEmbedHref = `/__tunn_file?uri=${encodeURIComponent(sampleFileUri)}`;
  const md = [
    `Inspect [app.dart](${sampleFileUri}), [notes](file://~/notes.md:12:4), and [docs](https://example.com).`,
    "",
    `- List item [\`code.ts\`](file:///C:/foo/bar.ts:42)`,
    "",
    `> [!NOTE]`,
    `> Alert link [alert.dart](${sampleFileUri})`,
    "",
    `| File | Status |`,
    `| --- | --- |`,
    `| [table.dart](${sampleFileUri}) | ok |`,
    "",
    `Blocked: [xss](javascript:alert(1)), [data](data:text/html,hi), [empty](file:///).`,
  ].join("\n");

  it("renders file:// links as /__tunn_file target=_blank anchors when embed=true", () => {
    const html = renderToStaticMarkup(React.createElement(Markdown, { text: md, embed: true }));
    expect(html).toContain(
      `<a href="${expectedEmbedHref}" target="_blank" rel="noopener noreferrer">app.dart</a>`,
    );
    expect(html).toContain(
      `<a href="/__tunn_file?uri=${encodeURIComponent("file://~/notes.md:12:4")}" target="_blank" rel="noopener noreferrer">notes</a>`,
    );
    expect(html).toContain(
      `<a href="/__tunn_file?uri=${encodeURIComponent("file:///C:/foo/bar.ts:42")}" target="_blank" rel="noopener noreferrer"><code class="inline-code">code.ts</code></a>`,
    );
    expect(html).toContain(
      `<a href="${expectedEmbedHref}" target="_blank" rel="noopener noreferrer">alert.dart</a>`,
    );
    expect(html).toContain(
      `<a href="${expectedEmbedHref}" target="_blank" rel="noopener noreferrer">table.dart</a>`,
    );
    expect(html).toContain(
      `<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>`,
    );
    expect(html).toContain("<span>xss</span>");
    expect(html).toContain("<span>data</span>");
    expect(html).toContain("<span>empty</span>");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
  });

  it("renders file:// links as non-clickable spans when embed=false or omitted", () => {
    for (const props of [{ text: md, embed: false }, { text: md }]) {
      const html = renderToStaticMarkup(React.createElement(Markdown, props));
      expect(html).not.toContain("/__tunn_file");
      expect(html).toContain("<span>app.dart</span>");
      expect(html).toContain("<span>notes</span>");
      expect(html).toContain('<span><code class="inline-code">code.ts</code></span>');
      expect(html).toContain("<span>alert.dart</span>");
      expect(html).toContain("<span>table.dart</span>");
      expect(html).toContain(
        `<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>`,
      );
      expect(html).toContain("<span>xss</span>");
      expect(html).toContain("<span>empty</span>");
    }
  });

  it("threads embed through TimelineList and NoteRow", () => {
    const entries: ChatEntry[] = [
      {
        id: "t1",
        type: "text",
        at: 1_798_790_400_000,
        text: `Updated [app.dart](${sampleFileUri}).`,
      },
      {
        id: "n1",
        type: "note",
        at: 1_798_790_401_000,
        text: `Note referencing [notes.md](file://~/notes.md:12:4).`,
      },
    ];

    const embedHtml = renderToStaticMarkup(
      React.createElement(TimelineList, { entries, status: "idle", embed: true }),
    );
    expect(embedHtml).toContain(
      `<a href="${expectedEmbedHref}" target="_blank" rel="noopener noreferrer">app.dart</a>`,
    );
    expect(embedHtml).toContain(
      `<a href="/__tunn_file?uri=${encodeURIComponent("file://~/notes.md:12:4")}" target="_blank" rel="noopener noreferrer">notes.md</a>`,
    );

    const desktopHtml = renderToStaticMarkup(
      React.createElement(TimelineList, { entries, status: "idle", embed: false }),
    );
    expect(desktopHtml).not.toContain("/__tunn_file");
    expect(desktopHtml).toContain("<span>app.dart</span>");
    expect(desktopHtml).toContain("<span>notes.md</span>");

    const noteEmbedHtml = renderToStaticMarkup(
      React.createElement(NoteRow, {
        entry: entries[1] as Extract<ChatEntry, { type: "note" }>,
        embed: true,
      }),
    );
    expect(noteEmbedHtml).toContain(
      `/__tunn_file?uri=${encodeURIComponent("file://~/notes.md:12:4")}`,
    );
  });
});
