import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ModelsResponse, SlashCommand } from "../src/types.ts";
import { RefreshIcon } from "../web/src/Icons.tsx";
import { TimelineFloatBar } from "../web/src/RefreshPill.tsx";
import {
  formatRefreshErrorLabel,
  getRefreshPillModel,
  normalizeRefreshFetchError,
  shouldReloadCommandsOnRefresh,
  shouldReloadModelsOnRefresh,
} from "../web/src/refresh-pill.ts";

describe("getRefreshPillModel", () => {
  it("hides the pill completely when healthy or during normal initial load", () => {
    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: "open",
        chatError: null,
        refreshing: false,
      }),
    ).toBeNull();

    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: "connecting",
        chatError: null,
        refreshing: false,
      }),
    ).toBeNull();
  });

  it("hides the pill when no pane is active", () => {
    expect(
      getRefreshPillModel({
        paneId: null,
        sseState: "reconnecting",
        chatError: "Daemon socket offline",
        refreshing: false,
      }),
    ).toBeNull();
  });

  it("shows a calm clickable reconnecting pill when sseState is reconnecting", () => {
    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: "reconnecting",
        chatError: null,
        refreshing: false,
      }),
    ).toEqual({
      kind: "reconnecting",
      isError: false,
      statusText: "Reconnecting",
      actionText: "Refresh",
      ariaLabel: "Reconnecting. Refresh",
      title: "Connection interrupted — Click to refresh",
    });
  });

  it("shows an error pill when chatError is present (normalizing whitespace and blank errors)", () => {
    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: "open",
        chatError: "  Daemon   socket\noffline  ",
        refreshing: false,
      }),
    ).toEqual({
      kind: "error",
      isError: true,
      statusText: "Daemon socket offline",
      actionText: "Refresh",
      ariaLabel: "Daemon socket offline. Refresh",
      title: "Daemon socket offline — Click to refresh",
    });

    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: "reconnecting",
        chatError: "   ",
        refreshing: false,
      }),
    ).toEqual({
      kind: "error",
      isError: true,
      statusText: "Connection error",
      actionText: "Refresh",
      ariaLabel: "Connection error. Refresh",
      title: "Connection error — Click to refresh",
    });
  });

  it("shows a refreshing state while a manual reconnect is in flight", () => {
    expect(
      getRefreshPillModel({
        paneId: "p1",
        sseState: "reconnecting",
        chatError: "Daemon socket offline",
        refreshing: true,
      }),
    ).toEqual({
      kind: "refreshing",
      isError: false,
      statusText: "Refreshing…",
      actionText: null,
      ariaLabel: "Refreshing connection",
      title: "Refreshing connection",
    });
  });
});

describe("formatRefreshErrorLabel & normalizeRefreshFetchError", () => {
  it("normalizes raw browser fetch failures into calm human-readable text", () => {
    expect(formatRefreshErrorLabel("Failed to fetch")).toBe("Connection failed");
    expect(formatRefreshErrorLabel("Load failed")).toBe("Connection failed");
    expect(
      formatRefreshErrorLabel("NetworkError when attempting to fetch resource."),
    ).toBe("Connection failed");
    expect(normalizeRefreshFetchError(new TypeError("Failed to fetch"))).toBe(
      "Connection failed",
    );
    expect(normalizeRefreshFetchError(new Error("Pane service unavailable"))).toBe(
      "Pane service unavailable",
    );
    expect(normalizeRefreshFetchError(null)).toBe("Connection failed");
  });
});

describe("shouldReloadCommandsOnRefresh & shouldReloadModelsOnRefresh", () => {
  const sampleCommands: SlashCommand[] = [
    { name: "/clear", about: "Clear conversation" },
  ];
  const sampleModels: ModelsResponse = {
    supported: true,
    models: [{ id: "gpt-5", name: "GPT-5", efforts: ["medium", "high"], usual: "medium" }],
  };
  const emptyModels: ModelsResponse = { supported: false, models: [] };

  it("reloads slash commands only when empty or uncached", () => {
    expect(shouldReloadCommandsOnRefresh([], undefined)).toBe(true);
    expect(shouldReloadCommandsOnRefresh([], [])).toBe(true);
    expect(shouldReloadCommandsOnRefresh(sampleCommands, undefined)).toBe(true);
    expect(shouldReloadCommandsOnRefresh(sampleCommands, sampleCommands)).toBe(false);
  });

  it("reloads models info when empty, uncached, or errored", () => {
    expect(shouldReloadModelsOnRefresh(emptyModels, undefined, null)).toBe(true);
    expect(shouldReloadModelsOnRefresh(emptyModels, emptyModels, null)).toBe(true);
    expect(shouldReloadModelsOnRefresh(sampleModels, undefined, null)).toBe(true);
    expect(shouldReloadModelsOnRefresh(sampleModels, sampleModels, "Model switch failed")).toBe(
      true,
    );
    expect(shouldReloadModelsOnRefresh(sampleModels, sampleModels, null)).toBe(false);
  });
});

describe("RefreshIcon & TimelineFloatBar markup", () => {
  it("renders a crisp 14px inline stroke SVG RefreshIcon without raw Unicode arrows", () => {
    const html = renderToStaticMarkup(React.createElement(RefreshIcon));
    expect(html).toContain("<svg");
    expect(html).toContain('width="14"');
    expect(html).toContain('height="14"');
    expect(html).toContain('viewBox="0 0 16 16"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toMatch(/[↻↺⟳⟲]/);
  });

  it("renders nothing when healthy and jump button is hidden", () => {
    const html = renderToStaticMarkup(
      React.createElement(TimelineFloatBar, {
        refreshPill: null,
        refreshing: false,
        onRefresh: () => {},
        showJump: false,
        hasNewOutput: false,
        onJumpToBottom: () => {},
      }),
    );
    expect(html).toBe("");
  });

  it("renders clickable .refresh-pill in reconnecting state", () => {
    const pill = getRefreshPillModel({
      paneId: "p1",
      sseState: "reconnecting",
      chatError: null,
      refreshing: false,
    });
    const html = renderToStaticMarkup(
      React.createElement(TimelineFloatBar, {
        refreshPill: pill,
        refreshing: false,
        onRefresh: () => {},
        showJump: false,
        hasNewOutput: false,
        onJumpToBottom: () => {},
      }),
    );
    expect(html).toContain('class="timeline-float-bar"');
    expect(html).toContain('<button type="button" class="refresh-pill"');
    expect(html).not.toContain("is-error");
    expect(html).not.toContain("disabled");
    expect(html).toContain("<svg");
    expect(html).toContain("Reconnecting");
    expect(html).toContain("Refresh");
  });

  it("renders .refresh-pill.is-error alongside .jump-btn in a shared strip", () => {
    const pill = getRefreshPillModel({
      paneId: "p1",
      sseState: "open",
      chatError: "Daemon socket offline",
      refreshing: false,
    });
    const html = renderToStaticMarkup(
      React.createElement(TimelineFloatBar, {
        refreshPill: pill,
        refreshing: false,
        onRefresh: () => {},
        showJump: true,
        hasNewOutput: true,
        onJumpToBottom: () => {},
      }),
    );
    expect(html).toContain('class="timeline-float-bar"');
    expect(html).toContain('class="refresh-pill is-error"');
    expect(html).toContain("Daemon socket offline");
    expect(html).toContain('class="jump-btn has-new"');
    expect(html).toContain("New output");
  });

  it("disables the pill and renders spinning indicator while refreshing", () => {
    const pill = getRefreshPillModel({
      paneId: "p1",
      sseState: "reconnecting",
      chatError: null,
      refreshing: true,
    });
    const html = renderToStaticMarkup(
      React.createElement(TimelineFloatBar, {
        refreshPill: pill,
        refreshing: true,
        onRefresh: () => {},
        showJump: false,
        hasNewOutput: false,
        onJumpToBottom: () => {},
      }),
    );
    expect(html).toContain('class="refresh-pill is-refreshing"');
    expect(html).toContain("disabled");
    expect(html).toContain("ico-spin");
    expect(html).toContain("Refreshing…");
  });
});

describe("styles.css refresh pill contract", () => {
  const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");

  it("removes legacy non-clickable .sse-pill and docks .refresh-pill in shared .timeline-float-bar", () => {
    expect(css).not.toContain(".sse-pill");
    expect(css).toContain(".timeline-float-bar");
    expect(css).toContain("gap: 8px;");
    expect(css).toContain(".refresh-pill");
    expect(css).toContain("background: var(--raised);");
    expect(css).toContain("border: 1px solid var(--line);");
    expect(css).toContain("color: var(--text);");
    expect(css).toContain("var(--blocked)");
    expect(css).toContain("min-height: 36px;");
    expect(css).toContain("min-height: 40px;");
  });
});
