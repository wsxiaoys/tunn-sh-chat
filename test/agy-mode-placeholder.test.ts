import { describe, expect, it } from "bun:test";
import {
  ChatService,
  ChatServiceError,
  normalizeAgyEmptyModePrompt,
} from "../src/chat-service.ts";
import type {
  MuxerClientLike,
  MuxerInputRequest,
  MuxerInputResponse,
  MuxerScreenResponse,
  MuxerTab,
  MuxerTabsResponse,
} from "../src/muxer-client.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";

class MockPlainAgyMuxer implements MuxerClientLike {
  readonly sockPath = "/tmp/mock-plain-agy.sock";
  muxerName: string;
  tabs: MuxerTab[];
  screens: Record<string, string>;
  inputs: Array<{ id: string; req: MuxerInputRequest }> = [];
  onInput?: (tabId: string, req: MuxerInputRequest) => void;

  constructor(
    tabs: MuxerTab[],
    screens: Record<string, string>,
    opts: { muxerName?: string; onInput?: (tabId: string, req: MuxerInputRequest) => void } = {},
  ) {
    this.muxerName = opts.muxerName ?? "hc";
    this.tabs = tabs;
    this.screens = screens;
    this.onInput = opts.onInput;
  }

  async listTabs(): Promise<MuxerTabsResponse> {
    return { muxer: this.muxerName, tabs: this.tabs };
  }

  async getScreen(tabId: string): Promise<MuxerScreenResponse> {
    return { id: tabId, ansi: false, screen: this.screens[tabId] ?? "" };
  }

  async sendInput(tabId: string, req: MuxerInputRequest): Promise<MuxerInputResponse> {
    this.inputs.push({ id: tabId, req });
    this.onInput?.(tabId, req);
    return { ok: true };
  }
}

function makePlainAgyScreen(
  promptLines: string[],
  width = 80,
  statusLine?: string,
  eol = "\n",
): string {
  const rule = "─".repeat(width);
  const footer =
    statusLine ??
    `? for shortcuts${" ".repeat(Math.max(2, width - 41))}auto · Gemini Neon · high`;
  return ["", rule, ...promptLines, rule, footer].join(eol);
}

function makeAgyTab(id: string, title: string): MuxerTab {
  return {
    id,
    title,
    app: "antigravity",
    workspace: "ws",
    workspace_label: "dev",
    cwd: "/tmp/project",
    cwd_label: "project",
    active: true,
    status: { state: "done" },
    foreground: { pid: 1234, name: "agy", argv: ["agy"] },
  };
}

describe("normalizeAgyEmptyModePrompt", () => {
  const realAgy = agentOf("agy")!;

  it("normalizes all four built-in agy mode placeholders on plain-text (ansi: false) screens", () => {
    const placeholders = [
      "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      "Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
      "Plan mode: research & plan only (shift+tab to cycle)",
      "Best-of-N mode: parallel arms, /model to pick models (shift+tab to cycle)",
    ];

    for (const placeholder of placeholders) {
      const screen = makePlainAgyScreen([`> ${placeholder}`], 80);
      // Raw vendor/ovis parser misclassifies uncolored mode placeholder as a draft
      expect(realAgy.input!(screen)).toBe("draft");
      expect(realAgy.typed!(screen)).toBe(placeholder);

      const normalized = normalizeAgyEmptyModePrompt(screen);
      expect(realAgy.input!(normalized)).toBe("empty");
      expect(realAgy.typed!(normalized)).toBe("");
      expect(realAgy.written!(normalized)).toBe("");
    }
  });

  it("normalizes wrapped multi-line mode placeholders on narrow plain-text panes", () => {
    // Word-wrapped at 58 cols
    const wordWrapped = makePlainAgyScreen(
      [
        "> Auto mode: edits & safe commands auto-approved",
        "  (shift+tab to cycle)",
      ],
      58,
    );
    expect(realAgy.input!(wordWrapped)).toBe("draft");
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(wordWrapped))).toBe("empty");

    // Hyphen-wrapped at 44 cols
    const hyphenWrapped = makePlainAgyScreen(
      [
        "> Auto mode: edits & safe commands auto-",
        "  approved (shift+tab to cycle)",
      ],
      44,
    );
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(hyphenWrapped))).toBe("empty");

    // Hard-wrapped at 30 cols
    const hardWrapped = makePlainAgyScreen(
      [
        "> Auto mode: edits & safe comm",
        "  ands auto-approved (shift+ta",
        "  b to cycle)",
      ],
      30,
    );
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(hardWrapped))).toBe("empty");
  });

  it("normalizes narrow-pane truncated mode placeholders (ellipsis or right-edge clip)", () => {
    const ellipsisUnicode = makePlainAgyScreen(["> Auto mode: edits & safe…"], 30);
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(ellipsisUnicode))).toBe("empty");

    const ellipsisAscii = makePlainAgyScreen(["> Auto mode: e..."], 24);
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(ellipsisAscii))).toBe("empty");

    const ellipsisAfterColon = makePlainAgyScreen(["> Accept-edits mode:…"], 22);
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(ellipsisAfterColon))).toBe("empty");

    const rightClipped = makePlainAgyScreen(["> Auto mode: edits & safe comm"], 30);
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(rightClipped))).toBe("empty");
  });

  it("normalizes mode placeholder when background tasks appear under the prompt box", () => {
    const rule = "─".repeat(80);
    const screen = [
      "",
      rule,
      "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      rule,
      "  ● [01:30:58] bun test running",
      rule,
      "? for shortcuts                               auto · Gemini Neon · high · 1 task(s) · /tasks",
    ].join("\n");

    expect(realAgy.input!(screen)).toBe("draft");
    const normalized = normalizeAgyEmptyModePrompt(screen);
    expect(realAgy.input!(normalized)).toBe("empty");
    expect(realAgy.activity!(normalized)).toEqual({ working: false, count: 1 });
  });

  it("preserves CRLF line endings, runs(), unsaid(), and pasted() compatibility", () => {
    const crlfScreen = makePlainAgyScreen(
      ["> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)"],
      80,
      undefined,
      "\r\n",
    );
    const normCrlf = normalizeAgyEmptyModePrompt(crlfScreen);
    expect(normCrlf).toContain("\r\n>\r\n");
    expect(realAgy.input!(normCrlf)).toBe("empty");
    expect(
      realAgy.runs!(normCrlf, {
        model: { id: "gemini-4-neon", name: "gemini-4-neon" },
        effort: "medium",
      }),
    ).toEqual({
      model: { id: "Gemini Neon", name: "Gemini Neon" },
      effort: "high",
    });

    const freshTerminal = [
      "  Antigravity CLI 1.6.7",
      "",
      "─".repeat(58),
      "> Auto mode: edits & safe commands auto-approved",
      "  (shift+tab to cycle)",
      "─".repeat(58),
      "? for shortcuts                  auto · Gemini Neon · high",
    ].join("\n");
    const normFresh = normalizeAgyEmptyModePrompt(freshTerminal);
    expect(realAgy.unsaid!(normFresh)).not.toBeNull();

    const pastedScreen = [
      "  Antigravity CLI 1.6.7",
      "",
      "─".repeat(58),
      "> hello world",
      "─".repeat(58),
      "                                 auto · Gemini Neon · high",
    ].join("\n");
    expect(realAgy.pasted!(normFresh, pastedScreen, "hello world")).toBe(true);
  });

  it("preserves real user drafts on plain-text screens, including wide-pane ellipsis prefixes", () => {
    const realDrafts = [
      makePlainAgyScreen(["> fix the bug"], 80),
      makePlainAgyScreen(["> Auto mode: please fix the bug"], 80),
      makePlainAgyScreen(["> Auto mode: edits"], 80),
      makePlainAgyScreen(["> Auto mode: edits..."], 80),
      makePlainAgyScreen(["> Plan mode: research…"], 80),
      makePlainAgyScreen(["> Plan mode: step 1"], 80),
      makePlainAgyScreen(["! Auto mode: edits & safe commands auto-approved (shift+tab to cycle)"], 80),
    ];

    for (const screen of realDrafts) {
      expect(normalizeAgyEmptyModePrompt(screen)).toBe(screen);
      expect(realAgy.input!(normalizeAgyEmptyModePrompt(screen))).toBe("draft");
    }
  });

  it("does not strip prompt when focus is away in task tray or command list is open", () => {
    const rule = "─".repeat(80);
    const awayScreen = [
      "",
      rule,
      "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      rule,
      "> ● [01:30:58] bun test running",
      rule,
      "? for shortcuts                                         auto · Gemini Neon · high",
    ].join("\n");
    expect(normalizeAgyEmptyModePrompt(awayScreen)).toBe(awayScreen);
    expect(realAgy.input!(awayScreen)).toBeNull();

    const listOpenScreen = [
      "",
      rule,
      "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      rule,
      "  /model  Switch model",
      "  ↑/↓ Navigate · enter Select · tab Complete",
      "? for shortcuts                                         auto · Gemini Neon · high",
    ].join("\n");
    expect(normalizeAgyEmptyModePrompt(listOpenScreen)).toBe(listOpenScreen);
  });

  it("handles ANSI screens: normalizes styled placeholders (including bg-color cursors) but preserves unstyled user drafts", () => {
    const rule = "─".repeat(80);
    const placeholder = "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)";

    // Dim-only ANSI screen (colorsUnder is empty)
    const dimOnlyScreen = [
      "",
      rule,
      `> \x1b[2m${placeholder}\x1b[0m`,
      rule,
      "\x1b[2m? for shortcuts                                         auto · Gemini Neon · high\x1b[0m",
    ].join("\n");
    expect(realAgy.input!(dimOnlyScreen)).toBe("draft");
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(dimOnlyScreen))).toBe("empty");

    // Colored status bar + dim placeholder (not matching status color)
    const coloredStatusDimPlaceholder = [
      "",
      rule,
      `> \x1b[2m${placeholder}\x1b[0m`,
      rule,
      "\x1b[90m? for shortcuts                                         auto · Gemini Neon · high\x1b[0m",
    ].join("\n");
    expect(realAgy.input!(coloredStatusDimPlaceholder)).toBe("draft");
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(coloredStatusDimPlaceholder))).toBe("empty");

    // Colored status bar + inverse cursor on first char + colored rest
    const inverseCursorPlaceholder = [
      "",
      rule,
      `> \x1b[7mA\x1b[0m\x1b[38;5;242m${placeholder.slice(1)}\x1b[0m`,
      rule,
      "\x1b[90m? for shortcuts                                         auto · Gemini Neon · high\x1b[0m",
    ].join("\n");
    expect(realAgy.input!(inverseCursorPlaceholder)).toBe("draft");
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(inverseCursorPlaceholder))).toBe("empty");

    // Colored status bar + background-color block cursor on first char + dim rest
    const bgCursorPlaceholder = [
      "",
      rule,
      `> \x1b[47mA\x1b[0m\x1b[2m${placeholder.slice(1)}\x1b[0m`,
      rule,
      "\x1b[90m? for shortcuts                                         auto · Gemini Neon · high\x1b[0m",
    ].join("\n");
    expect(realAgy.input!(bgCursorPlaceholder)).toBe("draft");
    expect(realAgy.input!(normalizeAgyEmptyModePrompt(bgCursorPlaceholder))).toBe("empty");

    // Colored status bar + user literally typed the exact placeholder text in unstyled default foreground
    const userTypedExactPlaceholder = [
      "",
      rule,
      `> ${placeholder}`,
      rule,
      "\x1b[90m? for shortcuts                                         auto · Gemini Neon · high\x1b[0m",
    ].join("\n");
    expect(normalizeAgyEmptyModePrompt(userTypedExactPlaceholder)).toBe(userTypedExactPlaceholder);
    expect(realAgy.input!(userTypedExactPlaceholder)).toBe("draft");
  });

  it("allows ChatService.sendMessage on hc muxer when agy shows an empty-prompt mode placeholder", async () => {
    const tab = makeAgyTab("t-agy-fresh", "New agy session");
    const muxer = new MockPlainAgyMuxer([tab], {
      "t-agy-fresh": makePlainAgyScreen(
        [
          "> Auto mode: edits & safe commands auto-approved",
          "  (shift+tab to cycle)",
        ],
        58,
      ),
    });

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });
    const res = await service.sendMessage("t-agy-fresh", "hello world");
    expect(res).toEqual({ ok: true });
    expect(muxer.inputs).toEqual([
      {
        id: "t-agy-fresh",
        req: { text: "hello world", submit: true },
      },
    ]);
  });

  it("allows Replace & send (over: true) to clear a real draft back into an agy mode placeholder", async () => {
    const tab = makeAgyTab("t-agy-override", "Override agy session");
    const placeholderScreen = makePlainAgyScreen(
      [
        "> Auto mode: edits & safe commands auto-approved",
        "  (shift+tab to cycle)",
      ],
      58,
    );
    const muxer = new MockPlainAgyMuxer(
      [tab],
      { "t-agy-override": makePlainAgyScreen(["> leftover draft"], 58) },
      {
        muxerName: "hc",
        onInput: (tabId, req) => {
          if (req.keys?.includes("Ctrl-U")) {
            muxer.screens[tabId] = placeholderScreen;
          }
        },
      },
    );

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });
    const res = await service.sendMessage("t-agy-override", "fresh message", { over: true });
    expect(res).toEqual({ ok: true });
    expect(muxer.inputs).toEqual([
      { id: "t-agy-override", req: { keys: ["Ctrl-U", "Ctrl-K"] } },
      { id: "t-agy-override", req: { text: "fresh message", submit: true } },
    ]);
  });

  it("supports two-phase non-hc plain-text muxer sendMessage from a wrapped agy mode placeholder", async () => {
    const tab = makeAgyTab("t-agy-zellij", "Zellij agy session");
    const muxer = new MockPlainAgyMuxer(
      [tab],
      {
        "t-agy-zellij": makePlainAgyScreen(
          [
            "> Auto mode: edits & safe commands auto-approved",
            "  (shift+tab to cycle)",
          ],
          58,
        ),
      },
      {
        muxerName: "zellij",
        onInput: (tabId, req) => {
          if (req.text) {
            muxer.screens[tabId] = makePlainAgyScreen(
              [`> ${req.text}`],
              58,
              "                                 auto · Gemini Neon · high",
            );
          }
        },
      },
    );

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });
    const res = await service.sendMessage("t-agy-zellij", "hello zellij");
    expect(res).toEqual({ ok: true });
    expect(muxer.inputs).toEqual([
      { id: "t-agy-zellij", req: { text: "hello zellij" } },
      { id: "t-agy-zellij", req: { keys: ["Enter"] } },
    ]);
  });

  it("still blocks ChatService.sendMessage with 409 draft for real user draft text on hc muxer", async () => {
    const tab = makeAgyTab("t-agy-draft", "Draft agy session");
    const muxer = new MockPlainAgyMuxer([tab], {
      "t-agy-draft": makePlainAgyScreen(["> Auto mode: fix this bug"], 80),
    });

    const service = new ChatService(muxer, {
      resolveAgent: () => ({ info: { id: "agy", name: "Antigravity" }, agent: realAgy }),
      sleep: async () => {},
    });
    let caught: unknown;
    try {
      await service.sendMessage("t-agy-draft", "hello world");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ChatServiceError);
    const err = caught as ChatServiceError;
    expect(err.status).toBe(409);
    expect(err.code).toBe("draft");
    expect(err.draft).toBe("Auto mode: fix this bug");
    expect(muxer.inputs).toEqual([]);
  });
});
