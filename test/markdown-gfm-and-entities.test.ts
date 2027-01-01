import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { decodeHtmlEntities, Markdown } from "../web/src/Markdown.tsx";

describe("decodeHtmlEntities", () => {
  it("decodes common named, decimal, and hex HTML entities without HTML injection", () => {
    expect(decodeHtmlEntities("A &mdash; B &ndash; C &rarr; D &larr; E &hellip;")).toBe(
      "A — B – C → D ← E …",
    );
    expect(decodeHtmlEntities("Rock &amp; Roll &lt;tag&gt; &quot;quoted&quot; &apos;ok&apos;")).toBe(
      "Rock & Roll <tag> \"quoted\" 'ok'",
    );
    expect(decodeHtmlEntities("&#8212; &#x2014; &#65;")).toBe("— — A");
    expect(decodeHtmlEntities("&unknownEntity; stays literal")).toBe(
      "&unknownEntity; stays literal",
    );
  });
});

describe("Markdown GFM task lists, reference definitions, and HTML entities", () => {
  it("renders tight and loose GFM task checklists inline without raw [x]/[ ] paragraphs", () => {
    const md = [
      "- [x] Done item",
      "- [ ] Todo item",
      "- Normal bullet",
    ].join("\n");
    const html = renderToStaticMarkup(React.createElement(Markdown, { text: md }));

    expect(html).toContain('<li class="md-task-item">');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('class="md-task-checkbox"');
    expect(html).toContain('checked=""');
    expect(html).toContain('disabled=""');
    expect(html).toContain('readOnly=""');
    expect(html).toContain('<div class="md-task-content">Done item</div>');
    expect(html).toContain('<div class="md-task-content">Todo item</div>');
    expect(html).toContain("<li>Normal bullet</li>");
    expect(html).not.toContain("[x]");
    expect(html).not.toContain("[ ]");

    // Loose task list (checkbox inside paragraph tokens)
    const looseMd = "- [x] **Loose** first item\n\n- [ ] Loose second item";
    const looseHtml = renderToStaticMarkup(React.createElement(Markdown, { text: looseMd }));
    expect(looseHtml).toContain('<li class="md-task-item">');
    expect(looseHtml).toContain("<strong>Loose</strong> first item");
    expect(looseHtml).not.toContain("[x]");
    expect(looseHtml).not.toContain("[ ]");
  });

  it("omits reference link definitions (def tokens) while resolving the links", () => {
    const md = [
      "Read the [API docs][1] and [guide][g].",
      "",
      "[1]: https://example.com/api",
      "[g]: https://example.com/guide",
    ].join("\n");
    const html = renderToStaticMarkup(React.createElement(Markdown, { text: md }));

    expect(html).toContain(
      '<a href="https://example.com/api" target="_blank" rel="noopener noreferrer">API docs</a>',
    );
    expect(html).toContain(
      '<a href="https://example.com/guide" target="_blank" rel="noopener noreferrer">guide</a>',
    );
    expect(html).not.toContain("[1]:");
    expect(html).not.toContain("[g]:");
  });

  it("decodes HTML entities in prose safely while keeping inline/fenced code literal", () => {
    const md = [
      "Status &mdash; done &rarr; verified &amp; escaped &lt;script&gt;alert(1)&lt;/script&gt;.",
      "",
      "Inline code keeps `&mdash;` literal.",
      "",
      "```html",
      "<span>&mdash;</span>",
      "```",
    ].join("\n");
    const html = renderToStaticMarkup(React.createElement(Markdown, { text: md }));

    expect(html).toContain("Status — done → verified &amp; escaped &lt;script&gt;alert(1)&lt;/script&gt;.");
    expect(html).not.toContain("<script>");
    // Inline code and fenced code preserve literal "&mdash;" (HTML-escaped as &amp;mdash; by React)
    expect(html).toContain('<code class="inline-code">&amp;mdash;</code>');
    expect(html).toContain("&lt;span&gt;&amp;mdash;&lt;/span&gt;");
  });
});
