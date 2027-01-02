import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatEntry, ChatGoal, PendingQuestion } from "../src/types.ts";
import { LinkedText } from "../web/src/LinkedText.tsx";
import { addressesIn } from "../web/src/linkify.ts";
import { Markdown } from "../web/src/Markdown.tsx";
import { GoingPopoverContent } from "../web/src/Going.tsx";
import { NoteRow } from "../web/src/NoteRow.tsx";
import { QuestionBar } from "../web/src/QuestionBar.tsx";
import { TimelineList } from "../web/src/Timeline.tsx";
import { ToolRow } from "../web/src/ToolRow.tsx";

describe("addressesIn", () => {
  it("extracts http, https, localhost, .tunn, IPv4/IPv6, www, mailto, and bare file:/// URIs", () => {
    const samples: Array<[string, string, string, "url" | "file"]> = [
      ["Visit http://example.com now", "http://example.com", "http://example.com", "url"],
      ["Visit https://example.com/docs?q=1#top", "https://example.com/docs?q=1#top", "https://example.com/docs?q=1#top", "url"],
      ["Open http://localhost:7318/pane/p1 please", "http://localhost:7318/pane/p1", "http://localhost:7318/pane/p1", "url"],
      ["Task http://meng-rig.tunn:8765/tasks/T-647 done", "http://meng-rig.tunn:8765/tasks/T-647", "http://meng-rig.tunn:8765/tasks/T-647", "url"],
      ["Health http://127.0.0.1:8765/api/health ok", "http://127.0.0.1:8765/api/health", "http://127.0.0.1:8765/api/health", "url"],
      ["IPv6 http://[::1]:8080/status ok", "http://[::1]:8080/status", "http://[::1]:8080/status", "url"],
      ["Go to www.example.com/path today", "www.example.com/path", "https://www.example.com/path", "url"],
      ["Contact mailto:user@example.com for help", "mailto:user@example.com", "mailto:user@example.com", "url"],
      [
        "See file:///home/dev/file.ts#L10-L20 for details",
        "file:///home/dev/file.ts#L10-L20",
        "file:///home/dev/file.ts#L10-L20",
        "file",
      ],
    ];

    for (const [input, expectedRaw, expectedHref, expectedKind] of samples) {
      const matches = addressesIn(input);
      expect(matches).toHaveLength(1);
      expect(matches[0]!.raw).toBe(expectedRaw);
      expect(matches[0]!.href).toBe(expectedHref);
      expect(matches[0]!.kind).toBe(expectedKind);
    }

    const fileMatch = addressesIn("See file:///home/dev/file.ts#L10-L20")[0]!;
    expect(fileMatch.copyPath).toBe("/home/dev/file.ts:10-20");
  });

  it("handles balanced parentheses, square brackets, and trailing punctuation", () => {
    const wiki = addressesIn("Read (https://en.wikipedia.org/wiki/Foo_(bar)) now.");
    expect(wiki).toHaveLength(1);
    expect(wiki[0]!.raw).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");

    const wrapped = addressesIn("See (https://example.com) and [https://example.com/a[0]].");
    expect(wrapped.map((m) => m.raw)).toEqual([
      "https://example.com",
      "https://example.com/a[0]",
    ]);

    const punct = addressesIn("Check https://example.com/a.,;!? and https://example.com/b*~([");
    expect(punct.map((m) => m.raw)).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);

    // Unmatched closing delimiters mid-scan stop before subsequent bracketed groups
    expect(addressesIn("see (https://example.com/a)(note)").map((m) => m.raw)).toEqual([
      "https://example.com/a",
    ]);
    expect(addressesIn("[https://example.com/a][1]").map((m) => m.raw)).toEqual([
      "https://example.com/a",
    ]);
    expect(addressesIn("[http://[::1]:7318/api/health][1]").map((m) => m.raw)).toEqual([
      "http://[::1]:7318/api/health",
    ]);

    // Legitimately balanced inner brackets and IPv6 literals remain intact
    expect(addressesIn("https://example.com/foo_(bar)(baz)").map((m) => m.raw)).toEqual([
      "https://example.com/foo_(bar)(baz)",
    ]);
    expect(addressesIn("http://[::1]:7318/api/health").map((m) => m.raw)).toEqual([
      "http://[::1]:7318/api/health",
    ]);

    // Truncated ellipsis inside enclosing parens/brackets or before punctuation is rejected
    expect(addressesIn("(see https://example.com/very-long...)")).toEqual([]);
    expect(addressesIn("(see https://example.com/very-long…)")).toEqual([]);
    expect(addressesIn("[https://example.com/very-long...]")).toEqual([]);
    expect(addressesIn("https://example.com/very-long...!")).toEqual([]);

    // Mid-URL compare ranges with `...` continue to linkify cleanly
    expect(
      addressesIn("https://github.com/wsxiaoys/tunn-sh-chat/compare/309f0e9...ccace49").map(
        (m) => m.raw,
      ),
    ).toEqual(["https://github.com/wsxiaoys/tunn-sh-chat/compare/309f0e9...ccace49"]);
    expect(
      addressesIn("(see https://github.com/wsxiaoys/tunn-sh-chat/compare/309f0e9...ccace49)").map(
        (m) => m.raw,
      ),
    ).toEqual(["https://github.com/wsxiaoys/tunn-sh-chat/compare/309f0e9...ccace49"]);
  });

  it("stops cleanly at CJK and full-width characters while allowing CJK before URLs", () => {
    const cn = addressesIn("打开https://example.com/a测试");
    expect(cn).toHaveLength(1);
    expect(cn[0]!.raw).toBe("https://example.com/a");
    expect("打开https://example.com/a测试".slice(cn[0]!.end)).toBe("测试");

    const cnPunct = addressesIn("详情（https://example.com/b）与https://example.com/c，以及file:///home/dev/app.ts测试。");
    expect(cnPunct.map((m) => m.raw)).toEqual([
      "https://example.com/b",
      "https://example.com/c",
      "file:///home/dev/app.ts",
    ]);
  });

  it("enforces start boundaries and supports escaped \\n/\\r/\\t prefixes", () => {
    expect(addressesIn("foohttps://example.com")).toEqual([]);
    expect(addressesIn("path/https://example.com")).toEqual([]);
    expect(addressesIn("a.www.example.com")).toEqual([]);
    expect(addressesIn("user@www.example.com")).toEqual([]);
    expect(addressesIn("prefix-https://example.com")).toEqual([]);

    const escaped = addressesIn('line1\\nhttps://example.com/ok\\thttps://example.com/two\\nend');
    expect(escaped.map((m) => m.raw)).toEqual([
      "https://example.com/ok",
      "https://example.com/two",
    ]);
  });

  it("splits concatenated http(s):// outside query/path while preserving redirect query URLs", () => {
    const concat = addressesIn("https://a.example.comhttps://b.example.com");
    expect(concat.map((m) => m.raw)).toEqual([
      "https://a.example.com",
      "https://b.example.com",
    ]);

    const queryUrl = addressesIn("https://a.example.com/go?next=https://b.example.com/x");
    expect(queryUrl.map((m) => m.raw)).toEqual([
      "https://a.example.com/go?next=https://b.example.com/x",
    ]);

    const archiveUrl = addressesIn("https://web.archive.org/web/2024/https://example.com/page");
    expect(archiveUrl.map((m) => m.raw)).toEqual([
      "https://web.archive.org/web/2024/https://example.com/page",
    ]);
  });

  it("filters out template/interpolated placeholders and truncated ellipsis URLs", () => {
    const templates = [
      "http://$HOST/api",
      "http://$HOST:${PORT}/api",
      "http://$(hostname)/api",
      "https://example.com/%s",
      "https://example.com/users/%d/profile",
      "https://example.com/{id}",
      "https://example.com/users/{user_id}/edit",
      "https://example.com/<id>",
      "https://example.com/foo...",
      "https://example.com/foo…",
      "file:///$HOME/app.ts",
    ];
    for (const sample of templates) {
      expect(addressesIn(sample)).toEqual([]);
    }

    // Valid percent-encoding and HTML closing tags remain allowed
    expect(addressesIn("https://example.com/q?s=a%20b%2Fc").map((m) => m.raw)).toEqual([
      "https://example.com/q?s=a%20b%2Fc",
    ]);
    expect(addressesIn("<p>https://example.com/ok</p>").map((m) => m.raw)).toEqual([
      "https://example.com/ok",
    ]);
  });

  it("never linkifies unsafe schemes, bare identifiers, control chars, or overlong URLs", () => {
    const rejected = [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "foo.bar",
      "a.b",
      "package.json",
      "console.log(1)",
      "www.foo",
      "http://",
      "https://",
      "file:///",
      "mailto:",
      "https://\u0007example.com",
      `https://example.com/${"a".repeat(2005)}`,
    ];
    for (const sample of rejected) {
      expect(addressesIn(sample)).toEqual([]);
    }

    // Stops cleanly before embedded control chars so emitted URLs never contain them
    const ctrl = addressesIn("https://example.com/ok\u0007bell");
    expect(ctrl.map((m) => m.raw)).toEqual(["https://example.com/ok"]);
  });

  it("is linear-time / ReDoS-safe on long adversarial inputs", () => {
    const start = performance.now();
    const longInput =
      `${"(".repeat(20000)}https://example.com/${"a".repeat(5000)}${")".repeat(20000)} ` +
      `${"https://".repeat(5000)} https://ok.example.com/end`;
    const matches = addressesIn(longInput);
    const elapsedMs = performance.now() - start;
    expect(matches.at(-1)?.raw).toBe("https://ok.example.com/end");
    expect(elapsedMs).toBeLessThan(500);
  });
});

describe("LinkedText and Chat View surface rendering", () => {
  it("renders auto-links and desktop/embed file:/// handling in LinkedText", () => {
    const text = "打开https://example.com/a测试 and file:///home/dev/file.ts#L10-L20";
    const desktopHtml = renderToStaticMarkup(
      React.createElement(LinkedText, { text, embed: false }),
    );
    expect(desktopHtml).toContain(
      '打开<a href="https://example.com/a" target="_blank" rel="noopener noreferrer" class="auto-link">https://example.com/a</a>测试',
    );
    expect(desktopHtml).toContain('class="md-file-link"');
    expect(desktopHtml).toContain('data-file-path="/home/dev/file.ts:10-20"');
    expect(desktopHtml).not.toContain("/__tunn_file");

    const embedHtml = renderToStaticMarkup(
      React.createElement(LinkedText, { text, embed: true }),
    );
    expect(embedHtml).toContain(
      `<a href="/__tunn_file?uri=${encodeURIComponent("file:///home/dev/file.ts#L10-L20")}" target="_blank" rel="noopener noreferrer" class="auto-link">file:///home/dev/file.ts#L10-L20</a>`,
    );
  });

  it("renders clickable links in UserMessage and PendingUserMessage via TimelineList", () => {
    const entries: ChatEntry[] = [
      {
        id: "u1",
        type: "user",
        at: 1_798_790_400_000,
        text: "Check http://localhost:7318/pane/p1 and file:///home/dev/app.ts#L5",
        files: [],
      },
    ];
    const pendingMessages = [
      {
        id: "p1",
        paneId: "pane-1",
        text: "Pending www.example.com/docs",
        state: "sending" as const,
        sentAt: 1_798_790_401_000,
        baselineUserCount: 1,
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries,
        status: "idle",
        pendingMessages,
        embed: false,
      }),
    );
    expect(html).toContain(
      '<a href="http://localhost:7318/pane/p1" target="_blank" rel="noopener noreferrer" class="auto-link">http://localhost:7318/pane/p1</a>',
    );
    expect(html).toContain('data-file-path="/home/dev/app.ts:5"');
    expect(html).toContain(
      '<a href="https://www.example.com/docs" target="_blank" rel="noopener noreferrer" class="auto-link">www.example.com/docs</a>',
    );
  });

  it("renders clickable links in ToolRow .tool-cmd and .tool-output without nesting inside .tool-head button", () => {
    const toolEntry: Extract<ChatEntry, { type: "tool" }> = {
      id: "tool-1",
      type: "tool",
      at: 1_798_790_400_000,
      name: "Bash",
      summary: "curl http://127.0.0.1:8765/api/health",
      ok: true,
      detail: true,
      tool_detail: {
        command: "curl http://127.0.0.1:8765/api/health",
        args_preview: "target=http://meng-rig.tunn:8765/tasks/T-647",
        output: "Listening on http://localhost:7318/pane/p1\nfile:///home/dev/server.ts#L42",
      },
    };

    const html = renderToStaticMarkup(
      React.createElement(ToolRow, { entry: toolEntry, embed: false, defaultOpen: true }),
    );
    // .tool-head is a <button> and must not contain nested <a> or <button>
    const headMatch = html.match(/<button[^>]*class="tool-head"[^>]*>([\s\S]*?)<\/button>/);
    expect(headMatch).not.toBeNull();
    expect(headMatch![1]).not.toContain("<a ");
    expect(headMatch![1]).not.toContain("<button");

    expect(html).toContain(
      '<div class="tool-cmd">$ curl <a href="http://127.0.0.1:8765/api/health" target="_blank" rel="noopener noreferrer" class="auto-link">http://127.0.0.1:8765/api/health</a></div>',
    );
    expect(html).toContain(
      'target=<a href="http://meng-rig.tunn:8765/tasks/T-647" target="_blank" rel="noopener noreferrer" class="auto-link">http://meng-rig.tunn:8765/tasks/T-647</a>',
    );
    expect(html).toContain(
      'Listening on <a href="http://localhost:7318/pane/p1" target="_blank" rel="noopener noreferrer" class="auto-link">http://localhost:7318/pane/p1</a>',
    );
    expect(html).toContain('data-file-path="/home/dev/server.ts:42"');
  });

  it("renders links in Markdown CodeBlock, codespan, bare file:///, and fixes GFM CJK autolinks", () => {
    const md = [
      "打开https://example.com/a测试 与 www.example.com/b结束",
      "",
      "Bare file:///home/dev/file.ts#L10-L20 in text.",
      "",
      "Inline `https://example.com/code` and `file:///home/dev/inline.ts#L3`.",
      "",
      "No nested anchor: [`https://example.com/outer`](https://example.com/outer).",
      "",
      "Templates stay plain: https://example.com/{id} and https://example.com/foo...",
      "",
      "```bash",
      "curl http://127.0.0.1:8765/api/health",
      "echo http://$HOST/api",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(React.createElement(Markdown, { text: md, embed: false }));

    // CJK split out of GFM autolink
    expect(html).toContain(
      '打开<a href="https://example.com/a" target="_blank" rel="noopener noreferrer" class="auto-link">https://example.com/a</a>测试',
    );
    expect(html).toContain(
      '<a href="https://www.example.com/b" target="_blank" rel="noopener noreferrer" class="auto-link">www.example.com/b</a>结束',
    );

    // Bare file:/// in paragraph text
    expect(html).toContain('data-file-path="/home/dev/file.ts:10-20"');

    // Inline codespan linkified
    expect(html).toContain(
      '<code class="inline-code"><a href="https://example.com/code" target="_blank" rel="noopener noreferrer" class="auto-link">https://example.com/code</a></code>',
    );
    expect(html).toContain('data-file-path="/home/dev/inline.ts:3"');

    // Explicit link wrapping codespan must NOT nest <a> inside <a>
    expect(html).toContain(
      '<a href="https://example.com/outer" target="_blank" rel="noopener noreferrer"><code class="inline-code">https://example.com/outer</code></a>',
    );

    // Template placeholders in GFM prose stay plain text
    expect(html).not.toContain('href="https://example.com/{id}"');
    expect(html).not.toContain('href="https://example.com/foo"');

    // CodeBlock linkifies real URL and leaves $HOST template plain
    expect(html).toContain(
      'curl <a href="http://127.0.0.1:8765/api/health" target="_blank" rel="noopener noreferrer" class="auto-link">http://127.0.0.1:8765/api/health</a>',
    );
    expect(html).not.toContain('href="http://$HOST/api"');
  });

  it("renders links in NoteRow output, limit, and failed cards", () => {
    const outputNote: Extract<ChatEntry, { type: "note" }> = {
      id: "n-out",
      type: "note",
      at: 1_798_790_400_000,
      of: "output",
      title: "Command output",
      text: "Server at http://localhost:7318/pane/p1",
    };
    const limitNote: Extract<ChatEntry, { type: "note" }> = {
      id: "n-lim",
      type: "note",
      at: 1_798_790_401_000,
      text: "Upgrade at https://example.com/billing",
      limit: { opens: null },
    };
    const failedNote: Extract<ChatEntry, { type: "note" }> = {
      id: "n-fail",
      type: "note",
      at: 1_798_790_402_000,
      failed: true,
      text: "Failed to reach http://127.0.0.1:8765/api/health",
    };

    const outHtml = renderToStaticMarkup(React.createElement(NoteRow, { entry: outputNote }));
    const limHtml = renderToStaticMarkup(React.createElement(NoteRow, { entry: limitNote }));
    const failHtml = renderToStaticMarkup(React.createElement(NoteRow, { entry: failedNote }));

    expect(outHtml).toContain(
      '<pre class="note-output-pre">Server at <a href="http://localhost:7318/pane/p1" target="_blank" rel="noopener noreferrer" class="auto-link">http://localhost:7318/pane/p1</a></pre>',
    );
    expect(limHtml).toContain(
      '<div class="note-limit-body">Upgrade at <a href="https://example.com/billing" target="_blank" rel="noopener noreferrer" class="auto-link">https://example.com/billing</a></div>',
    );
    expect(failHtml).toContain(
      '<div class="note-error-body">Failed to reach <a href="http://127.0.0.1:8765/api/health" target="_blank" rel="noopener noreferrer" class="auto-link">http://127.0.0.1:8765/api/health</a></div>',
    );
  });

  it("renders links in GoingPopover Goal section via LinkedText", () => {
    const goal: ChatGoal = {
      text: "Verify endpoint http://meng-rig.tunn:8765/tasks/T-647 and file:///home/dev/file.ts#L10",
      state: "active",
    };

    const html = renderToStaticMarkup(
      React.createElement(GoingPopoverContent, {
        goal,
        embed: false,
        onInspectHelper: () => {},
      }),
    );

    expect(html).toContain(
      '<a href="http://meng-rig.tunn:8765/tasks/T-647" target="_blank" rel="noopener noreferrer" class="auto-link">http://meng-rig.tunn:8765/tasks/T-647</a>',
    );
    expect(html).toContain('data-file-path="/home/dev/file.ts:10"');
  });

  it("renders links in QuestionBar non-prose text, about note, command, and screen_snippet", () => {
    const cmdQuestion: PendingQuestion = {
      text: "Allow command contacting https://example.com/api?",
      about: "Docs at www.example.com/help",
      command: "curl http://127.0.0.1:8765/api/health",
      many: false,
      write: false,
      options: [{ id: "allow", label: "Allow", detail: null }],
    };

    const cmdHtml = renderToStaticMarkup(
      React.createElement(QuestionBar, {
        question: cmdQuestion,
        busy: false,
        embed: false,
        onSelect: () => {},
      }),
    );
    expect(cmdHtml).toContain(
      '<div class="question-text">Allow command contacting <a href="https://example.com/api" target="_blank" rel="noopener noreferrer" class="auto-link">https://example.com/api</a>?</div>',
    );
    expect(cmdHtml).toContain(
      '<div class="question-about-note">Docs at <a href="https://www.example.com/help" target="_blank" rel="noopener noreferrer" class="auto-link">www.example.com/help</a></div>',
    );
    expect(cmdHtml).toContain(
      '<pre class="question-cmd"><code>curl <a href="http://127.0.0.1:8765/api/health" target="_blank" rel="noopener noreferrer" class="auto-link">http://127.0.0.1:8765/api/health</a></code></pre>',
    );

    const screenQuestion: PendingQuestion = {
      text: "",
      about: null,
      many: false,
      write: false,
      unreadable: true,
      screen_snippet: "Authorize at https://auth.example.com/device?code=ABCD",
      options: [],
    };
    const screenHtml = renderToStaticMarkup(
      React.createElement(QuestionBar, {
        question: screenQuestion,
        busy: false,
        embed: true,
        onSelect: () => {},
      }),
    );
    expect(screenHtml).toContain(
      '<a href="https://auth.example.com/device?code=ABCD" target="_blank" rel="noopener noreferrer" class="auto-link">https://auth.example.com/device?code=ABCD</a>',
    );
  });
});
