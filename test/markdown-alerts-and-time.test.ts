import { describe, expect, it } from "bun:test";
import { marked, type Tokens } from "marked";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { composeMessageWithAttachments } from "../web/src/Composer.tsx";
import { parseBlockquoteAlert } from "../web/src/markdown-alerts.ts";
import { formatFullTimestamp, formatRelativeTime } from "../web/src/time-format.ts";
import { MessageFooter } from "../web/src/Timeline.tsx";

function firstBlockquoteTokens(md: string) {
  const tokens = marked.lexer(md, { gfm: true, breaks: false });
  const bq = tokens.find((t): t is Tokens.Blockquote => t.type === "blockquote");
  if (!bq) throw new Error("Expected blockquote token");
  return bq.tokens;
}

describe("parseBlockquoteAlert", () => {
  it("parses all 5 GitHub alert kinds and strips marker cleanly", () => {
    const cases = [
      ["NOTE", "note", "Note"],
      ["TIP", "tip", "Tip"],
      ["IMPORTANT", "important", "Important"],
      ["WARNING", "warning", "Warning"],
      ["CAUTION", "caution", "Caution"],
    ] as const;

    for (const [marker, expectedKind, expectedLabel] of cases) {
      const parsed = parseBlockquoteAlert(
        firstBlockquoteTokens(`> [!${marker}]\n> Body for ${expectedKind} with \`code\`.`),
      );
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe(expectedKind);
      expect(parsed!.label).toBe(expectedLabel);
      expect(parsed!.tokens).toHaveLength(1);
      const para = parsed!.tokens[0] as Tokens.Paragraph;
      expect(para.type).toBe("paragraph");
      expect(para.text).toBe(`Body for ${expectedKind} with \`code\`.`);
      expect(para.tokens?.some((t) => t.type === "codespan" && t.text === "code")).toBe(true);
    }
  });

  it("handles blank line after marker and inline text on same line", () => {
    const separated = parseBlockquoteAlert(
      firstBlockquoteTokens("> [!tip]\n>\n> Second paragraph body."),
    );
    expect(separated).not.toBeNull();
    expect(separated!.kind).toBe("tip");
    expect(separated!.tokens).toHaveLength(1);
    expect((separated!.tokens[0] as Tokens.Paragraph).text).toBe("Second paragraph body.");

    const inline = parseBlockquoteAlert(
      firstBlockquoteTokens("> [!NOTE] Inline summary **bold**"),
    );
    expect(inline).not.toBeNull();
    expect(inline!.kind).toBe("note");
    expect((inline!.tokens[0] as Tokens.Paragraph).text).toBe("Inline summary **bold**");
  });

  it("returns null for ordinary blockquotes and unknown markers", () => {
    expect(parseBlockquoteAlert(firstBlockquoteTokens("> Just a regular quote"))).toBeNull();
    expect(parseBlockquoteAlert(firstBlockquoteTokens("> [!UNKNOWN]\n> Nope"))).toBeNull();
  });
});

describe("formatRelativeTime & formatFullTimestamp", () => {
  const now = 1_798_790_400_000;

  it("formats seconds, minutes, hours, and days cleanly", () => {
    expect(formatRelativeTime(now, now)).toBe("just now");
    expect(formatRelativeTime(now - 35_000, now)).toBe("just now");
    expect(formatRelativeTime(now + 10_000, now)).toBe("just now");
    expect(formatRelativeTime(now - 2 * 60_000, now)).toBe("2m ago");
    expect(formatRelativeTime(now - 60 * 60_000, now)).toBe("1h ago");
    expect(formatRelativeTime(now - 2 * 24 * 60 * 60_000, now)).toBe("2d ago");
    expect(formatRelativeTime(0, now)).toBe("");
    expect(formatRelativeTime(Number.NaN, now)).toBe("");
  });

  it("formats valid timestamps to non-empty locale string and handles invalid inputs", () => {
    expect(formatFullTimestamp(now).length).toBeGreaterThan(4);
    expect(formatFullTimestamp(0)).toBe("");
  });
});

describe("composeMessageWithAttachments", () => {
  it("combines draft text and attachment references cleanly", () => {
    expect(composeMessageWithAttachments("", ["@/tmp/a.png"])).toBe("@/tmp/a.png");
    expect(composeMessageWithAttachments("   ", ["@/tmp/a.png", "@/tmp/b.png"])).toBe(
      "@/tmp/a.png @/tmp/b.png",
    );
    expect(composeMessageWithAttachments("Check this screenshot", ["@/tmp/a.png"])).toBe(
      "Check this screenshot\n@/tmp/a.png",
    );
    expect(composeMessageWithAttachments("Plain text", [])).toBe("Plain text");
    expect(composeMessageWithAttachments("  ", [])).toBe("");
  });
});

describe("MessageFooter timestamp guard", () => {
  const now = 1_798_790_400_000;

  it("renders ISO dateTime for valid timestamps and avoids RangeError on out-of-range numeric timestamps", () => {
    const validHtml = renderToStaticMarkup(
      React.createElement(MessageFooter, {
        at: now,
        nowMs: now,
        copyText: "hello",
        align: "left",
        copyTitle: "Copy",
      }),
    );
    expect(validHtml).toContain(`dateTime="${new Date(now).toISOString()}"`);
    expect(validHtml).toContain("just now");

    const outOfRangeHtml = renderToStaticMarkup(
      React.createElement(MessageFooter, {
        at: 1e20,
        nowMs: now,
        copyText: "hello",
        align: "right",
        copyTitle: "Copy",
      }),
    );
    expect(outOfRangeHtml).toContain("just now");
    expect(outOfRangeHtml).not.toContain("dateTime=");
    expect(outOfRangeHtml).not.toContain("Invalid Date");

    const nullHtml = renderToStaticMarkup(
      React.createElement(MessageFooter, {
        at: null,
        nowMs: now,
        copyText: "hello",
        align: "left",
        copyTitle: "Copy",
      }),
    );
    expect(nullHtml).not.toContain("<time");
  });
});
