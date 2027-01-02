import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatService, formatToolDetail } from "../src/chat-service.ts";
import type { MuxerClientLike, MuxerTab } from "../src/muxer-client.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
import { Markdown } from "../web/src/Markdown.tsx";

const agyAgent = agentOf("agy")!;

describe("formatToolDetail — agy, MultiEdit, and pi/opencode diffs", () => {
  it("formats agy edit_file single Target/Replacement as unified diff without args_preview", () => {
    const detail = formatToolDetail(
      {
        given: {
          Path: "/repo/src/app.ts",
          Target: "const a = 1;\nconst b = 2;",
          Replacement: "const a = 10;\nconst b = 20;",
        },
        answer: "Edited /repo/src/app.ts",
      },
      "/repo",
    );

    expect(detail).toBeDefined();
    expect(detail?.path).toBe("src/app.ts");
    expect(detail?.diff).toBe(
      ["- const a = 1;", "- const b = 2;", "+ const a = 10;", "+ const b = 20;"].join("\n"),
    );
    expect(detail?.args_preview).toBeUndefined();
    expect(detail?.output).toBe("Edited /repo/src/app.ts");
  });

  it("formats agy edit_file multi-hunk Edits with @@ edit N @@ separators and single-item Edits without header", () => {
    const multi = formatToolDetail(
      {
        given: {
          path: "/repo/web/src/Markdown.tsx",
          Edits: [
            { Target: "<th>", Replacement: "<th style={style}>" },
            { Target: "<td>", Replacement: "<td style={style}>" },
          ],
        },
        answer: null,
      },
      "/repo",
    );

    expect(multi?.path).toBe("web/src/Markdown.tsx");
    expect(multi?.diff).toBe(
      [
        "@@ edit 1 @@",
        "- <th>",
        "+ <th style={style}>",
        "@@ edit 2 @@",
        "- <td>",
        "+ <td style={style}>",
      ].join("\n"),
    );
    expect(multi?.args_preview).toBeUndefined();

    const single = formatToolDetail(
      {
        given: {
          path: "/repo/web/src/Markdown.tsx",
          Edits: [{ Target: "oldLine", Replacement: "newLine" }],
        },
        answer: null,
      },
      "/repo",
    );

    expect(single?.diff).toBe("- oldLine\n+ newLine");
    expect(single?.diff).not.toContain("@@");
    expect(single?.args_preview).toBeUndefined();
  });

  it("formats agy write_file Content with path as + diff lines without args_preview", () => {
    const detail = formatToolDetail(
      {
        given: {
          Path: "/repo/src/new-file.ts",
          Content: "export const ok = true;\nexport const count = 2;",
          Overwrite: true,
        },
        answer: null,
      },
      "/repo",
    );

    expect(detail?.path).toBe("src/new-file.ts");
    expect(detail?.diff).toBe("+ export const ok = true;\n+ export const count = 2;");
    expect(detail?.args_preview).toBeUndefined();
  });

  it("formats Claude MultiEdit (edits: [{ old_string, new_string }]) as multi-hunk diff", () => {
    const detail = formatToolDetail(
      {
        given: {
          file_path: "/repo/src/chat-service.ts",
          edits: [
            { old_string: "foo()", new_string: "bar()" },
            { old_string: "baz()", new_string: "qux()" },
          ],
        },
        answer: null,
      },
      "/repo",
    );

    expect(detail?.path).toBe("src/chat-service.ts");
    expect(detail?.diff).toBe(
      [
        "@@ edit 1 @@",
        "- foo()",
        "+ bar()",
        "@@ edit 2 @@",
        "- baz()",
        "+ qux()",
      ].join("\n"),
    );
    expect(detail?.args_preview).toBeUndefined();
  });

  it("formats pi/opencode oldText/newText and filePath as unified diff without args_preview", () => {
    const detail = formatToolDetail(
      {
        given: {
          filePath: "/repo/src/server.ts",
          oldText: "const port = 3000;",
          newText: "const port = 8080;",
        },
        answer: null,
      },
      "/repo",
    );

    expect(detail?.path).toBe("src/server.ts");
    expect(detail?.diff).toBe("- const port = 3000;\n+ const port = 8080;");
    expect(detail?.args_preview).toBeUndefined();
  });

  it("skips malformed edit entries safely and preserves path extraction precedence", () => {
    const detail = formatToolDetail(
      {
        given: {
          filePath: "/repo/fallback.ts",
          edits: [
            null,
            "not-an-object",
            { onlyOld: "x" },
            { oldText: "before", newText: "after" },
          ],
        },
        answer: null,
      },
      "/repo",
    );

    expect(detail?.path).toBe("fallback.ts");
    expect(detail?.diff).toBe("- before\n+ after");
    expect(detail?.args_preview).toBeUndefined();
  });

  it("end-to-end ChatService.getToolDetail renders agy edit_file and write_file diffs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-t645-agy-"));
    try {
      const logDir = join(dir, ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      const transcriptPath = join(logDir, "transcript_full.jsonl");
      const lines = [
        {
          step_index: 1,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2027-01-01T00:00:00Z",
          content: "Update app and create helper",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2027-01-01T00:00:02Z",
          content: "Applying edits.",
          tool_calls: [
            {
              name: "edit_file",
              args: {
                Path: join(dir, "src", "app.ts"),
                Edits: [
                  { Target: "let x = 1;", Replacement: "const x = 1;" },
                  { Target: "let y = 2;", Replacement: "const y = 2;" },
                ],
              },
            },
            {
              name: "write_file",
              args: {
                Path: join(dir, "src", "helper.ts"),
                Content: "export const helper = () => 42;",
              },
            },
          ],
        },
      ];
      writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");

      const tab: MuxerTab = {
        id: "agy-t645",
        title: "agy",
        app: "agy",
        workspace: "ws-1",
        workspace_label: "work",
        cwd: dir,
        cwd_label: "demo",
        active: true,
        status: { state: "idle" },
        foreground: { pid: 4321, name: "agy", argv: ["agy"], cwd: dir },
      };

      const muxer: MuxerClientLike = {
        sockPath: "/tmp/t645.sock",
        async listTabs() {
          return { muxer: "fake", tabs: [tab] };
        },
        async getScreen() {
          return { id: tab.id, ansi: true, screen: "> " };
        },
        async sendInput() {
          return { ok: true };
        },
      };

      const agyFixed = {
        ...agyAgent,
        records: {
          ...agyAgent.records!,
          of: async () => [transcriptPath],
          own: async () => transcriptPath,
        },
      };

      const service = new ChatService(muxer, {
        resolveAgent: () => ({
          info: { id: "agy", name: "Antigravity" },
          agent: agyFixed,
        }),
      });

      const chat = await service.getPaneChat("agy-t645");
      const tools = chat.entries.filter((e) => e.type === "tool");
      expect(tools.length).toBe(2);

      const editDetail = await service.getToolDetail("agy-t645", tools[0]!.id, {
        conversation: chat.conversation ?? undefined,
      });
      expect(editDetail.path).toBe("src/app.ts");
      expect(editDetail.diff).toContain("@@ edit 1 @@");
      expect(editDetail.diff).toContain("- let x = 1;");
      expect(editDetail.diff).toContain("+ const x = 1;");
      expect(editDetail.diff).toContain("@@ edit 2 @@");
      expect(editDetail.diff).toContain("- let y = 2;");
      expect(editDetail.diff).toContain("+ const y = 2;");
      expect(editDetail.args_preview).toBeUndefined();

      const writeDetail = await service.getToolDetail("agy-t645", tools[1]!.id, {
        conversation: chat.conversation ?? undefined,
      });
      expect(writeDetail.path).toBe("src/helper.ts");
      expect(writeDetail.diff).toBe("+ export const helper = () => 42;");
      expect(writeDetail.args_preview).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Markdown GFM table column alignment", () => {
  it("applies text-align left, center, and right on th and td while leaving unaligned cells unset", () => {
    const md = [
      "| Feature | Align Left | Align Center | Align Right |",
      "| --- | :--- | :---: | ---: |",
      "| Diff | `edit_file` | Ready | 42 |",
      "| Table | GFM | Centered | 100% |",
    ].join("\n");

    const html = renderToStaticMarkup(React.createElement(Markdown, { text: md }));

    expect(html).toContain("<th>Feature</th>");
    expect(html).toContain('<th style="text-align:left">Align Left</th>');
    expect(html).toContain('<th style="text-align:center">Align Center</th>');
    expect(html).toContain('<th style="text-align:right">Align Right</th>');

    expect(html).toContain("<td>Diff</td>");
    expect(html).toContain(
      '<td style="text-align:left"><code class="inline-code">edit_file</code></td>',
    );
    expect(html).toContain('<td style="text-align:center">Ready</td>');
    expect(html).toContain('<td style="text-align:right">42</td>');
    expect(html).toContain('<td style="text-align:center">Centered</td>');
    expect(html).toContain('<td style="text-align:right">100%</td>');
  });
});

describe("NewPaneModal short-viewport flex-shrink and thin-scrollbar CSS contracts", () => {
  const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");

  it("sets flex-shrink: 0 on .new-pane-header and .new-pane-footer and min-height: 0 on .new-pane-body", () => {
    const headerBlock = css.match(/\.new-pane-header\s*\{[^}]+\}/)?.[0] ?? "";
    const bodyBlock = css.match(/\.new-pane-body\s*\{[^}]+\}/)?.[0] ?? "";
    const footerBlock = css.match(/\.new-pane-footer\s*\{[^}]+\}/)?.[0] ?? "";

    expect(headerBlock).toContain("flex-shrink: 0;");
    expect(bodyBlock).toContain("min-height: 0;");
    expect(footerBlock).toContain("flex-shrink: 0;");
  });

  it("includes desktop scrollable containers in all subtle thin-scrollbar selector blocks", () => {
    const scrollbarSection =
      css.match(/\/\* Subtle Thin Scrollbars \*\/[\s\S]*?\/\* Shell Layout \*\//)?.[0] ?? "";
    expect(scrollbarSection.length).toBeGreaterThan(0);

    const requiredSelectors = [
      ".new-pane-body",
      ".question-card",
      ".question-cmd",
      ".question-plan-md",
      ".pages-list",
      ".note-output-pre",
    ];
    for (const sel of requiredSelectors) {
      expect(scrollbarSection).toMatch(new RegExp(`${sel.replace(".", "\\.")}[,\\s\\{]`));
      expect(scrollbarSection).toContain(`${sel}:hover`);
      expect(scrollbarSection).toContain(`${sel}::-webkit-scrollbar`);
      expect(scrollbarSection).toContain(`${sel}::-webkit-scrollbar-track`);
      expect(scrollbarSection).toContain(`${sel}::-webkit-scrollbar-thumb`);
      expect(scrollbarSection).toContain(`${sel}:hover::-webkit-scrollbar-thumb`);
    }
  });
});
