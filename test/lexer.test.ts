// Adapted from ovis-sh/ovis (apps/web/client/chat/lexer.test.ts @ 2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2), MIT License

import { describe, expect, it } from "bun:test";
import type { Token, Tokens } from "marked";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../web/src/Markdown.tsx";
import { partsOf, reader, tokensOf, wordsOf } from "../web/src/ovis/lexer.ts";

/** Each part by what stands in it, a part of HTML in brackets; those of blank lines alone are left out. */
const said = (text: string, size: number): string[] => {
  const tokens = reader.lexer(text);
  return partsOf(tokens, size)
    .map(({ from, to, html }) => {
      const raw = tokens.slice(from, to).map(({ raw }) => raw.trim()).filter(Boolean).join(" ");
      return html ? `[${raw}]` : raw;
    })
    .filter(Boolean);
};

describe("ovis lexer core behaviors", () => {
  it("draws a long text in parts, of which none ends within a tag that is closed further on", () => {
    // a blank line is a block too
    expect(said("a\n\nb\n\nc\n\nd", 4)).toEqual(["a b", "c d"]);
    expect(said('a\n\n<div align="center">\n\nb\n\n<p>\n\nc\n\n</p>\n\n</div>\n\nd', 2)).toEqual([
      "a",
      '[<div align="center"> b <p> c </p> </div>]',
      "d",
    ]);
    // what needs no end, or has none, takes nothing along
    expect(said("<!-- <div> -->\n\na\n\n<br>\n\nb\n\n<div>\n\nc\n\n<b>d</b>", 2)).toEqual([
      "[<!-- <div> -->]",
      "a",
      "[<br>]",
      "b",
      "[<div>]",
      "c",
      "<b>d</b>",
    ]);
    expect(said("</div>\n\na\n\n<div>\n\nb\n\n</div>", 2)).toEqual(["[</div>]", "a", "[<div> b </div>]"]);
    // an answer in a chat is one
    expect(said("a\n\n<div>\n\nb", Infinity)).toEqual(["[a <div> b]"]);
  });

  it("looks for the ends of a hundred thousand tags at once, and not anew for each", () => {
    const tokens = Array.from({ length: 200_000 }, (_, i) =>
      i % 2 ? { type: "paragraph", raw: "a" } : { type: "html", raw: "<div>" },
    );
    let looks = 0;
    const seen = new Proxy(tokens, {
      get: (all, at) => {
        if (typeof at === "string" && /^\d+$/.test(at)) looks += 1;
        return Reflect.get(all, at) as unknown;
      },
    });
    expect(partsOf(seen as never, 100)).toHaveLength(200_000);
    expect(looks).toBeLessThan(2_000_000);
  });

  it("leaves quotes and lists that stand too deep in each other as they were written, and reads what is around them", () => {
    const depth = (tokens: readonly Token[]): number => {
      let most = 0;
      const left = tokens.map((token): [Token, number] => [token, 0]);
      for (let next = left.pop(); next; next = left.pop()) {
        const [token, at] = next;
        const { type, tokens = [], items = [] } = token as Token & { tokens?: Token[]; items?: Token[] };
        const now = at + Number(type === "blockquote" || type === "list");
        most = Math.max(most, now);
        left.push(...[...tokens, ...items].map((one): [Token, number] => [one, now]));
      }
      return most;
    };
    for (const sign of [">", "- ", "1. ", "> - "]) {
      const text = `# Deep\n\n${sign.repeat(20_000)}at the bottom\n\nafter it`, tokens = tokensOf(text);
      expect([sign, depth(tokens), tokens.map(({ raw }) => raw).join(""), tokens.filter(({ type }) => type !== "space").map(({ type }) => type)]).toEqual([
        sign,
        0,
        text,
        ["heading", "unread", "paragraph"],
      ]);
      // the next text begins at the top again
      expect(depth(tokensOf(`${sign.repeat(20)}x`))).toBe(sign === "> - " ? 40 : 20);
      const most = sign.repeat(sign === "> - " ? 100 : 200);
      expect([depth(tokensOf(`${most}x`)), depth(tokensOf(`${most}> x`)), depth(tokensOf(`${most}- x`))]).toEqual([200, 0, 0]);
    }
  });

  it("keeps the code within a text in one block, though the backticks around both are as many", () => {
    const blocks = (text: string, grows = false): string[][] =>
      tokensOf(text, grows)
        .filter(({ type }) => type !== "space")
        .map((token) =>
          token.type === "code" ? ["code", String((token as Tokens.Code).lang ?? ""), (token as Tokens.Code).text] : [token.type],
        );
    const inner = "Do this\n\n```bash\nmake\n```\n\nMain result\n\n- one\n- two";
    const whole = `Send it:\n\n\`\`\`text\n${inner}\n\`\`\`\n\nThat is **all**.`;
    expect(blocks(whole)).toEqual([["paragraph"], ["code", "text", inner], ["paragraph"]]);
    expect(tokensOf(whole).map(({ raw }) => raw).join("")).toBe(whole);
    expect(blocks(`${whole}\n\n${whole}`).filter(([type]) => type === "code")).toEqual([
      ["code", "text", inner],
      ["code", "text", inner],
    ]);
    // while it is written nothing of it jumps out
    expect(blocks(whole.slice(0, whole.indexOf("- two")), true).map(([type]) => type)).toEqual(["paragraph", "code"]);
    // where that would leave a block open, or its writer kept to the rules, they hold
    expect(blocks("```text\nBegin with\n```bash\n```\n\nand\n\n```js\nx\n```")).toEqual([
      ["code", "text", "Begin with\n```bash"],
      ["paragraph"],
      ["code", "js", "x"],
    ]);
    expect(blocks("```text\n```bash\n```\n\nand\n\n```\nx\n```")).toEqual([
      ["code", "text", "```bash"],
      ["paragraph"],
      ["code", "", "x"],
    ]);
    expect(blocks(`\`\`\`\`text\n${inner}\n\`\`\`\`\n\nEnd`)).toEqual([["code", "text", inner], ["paragraph"]]);
    expect(blocks("```js\na\n```\n\n```bash\nb\n```")).toEqual([["code", "js", "a"], ["code", "bash", "b"]]);
    const longer = "`````text\n````text\nAn example:\n```bash\necho hi\n````\n\nAfter it.\n`````";
    expect(blocks(longer, true)).toEqual([["code", "text", longer.slice(longer.indexOf("\n") + 1, -6)]]);
    // also with more behind it than anybody writes
    expect(blocks(`${whole}\n\n${"More.\n\n".repeat(10_000)}`)[1]).toEqual(["code", "text", inner]);
  });

  it("preserves extra unescaped pipes in table cells, dunder paths, CJK emphasis, fence titles, and desktop local-path links", () => {
    const md = [
      "Check **가(나)**는, 3~6개를 300~800줄, and src/__tests__/app.test.ts.",
      "",
      "| Step | Command |",
      "| --- | --- |",
      "| Inspect | git log | head -n 5 |",
      "",
      "```ts:web/src/linkify.ts",
      "export const ok = true;",
      "```",
      "",
      "Open [paths.ts](web/src/ovis/paths.ts#L10-L20) or [docs](www.example.com/guide).",
    ].join("\n");

    const html = renderToStaticMarkup(React.createElement(Markdown, { text: md, embed: false }));
    expect(html).toContain("<strong>가(나)</strong>는");
    expect(html).toContain("3~6개를 300~800줄");
    expect(html).not.toContain("<del>");
    expect(html).toContain("src/__tests__/app.test.ts");
    expect(html).toContain("<td>git log | head -n 5</td>");
    expect(html).toContain("<span>ts · web/src/linkify.ts</span>");
    expect(html).toContain('data-file-path="web/src/ovis/paths.ts:10-20"');
    expect(html).toContain('<a href="https://www.example.com/guide" target="_blank" rel="noopener noreferrer">docs</a>');

    expect(wordsOf("**ok**").map((t) => t.type)).toEqual(["strong"]);
  });
});
