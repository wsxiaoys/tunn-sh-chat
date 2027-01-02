import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { shouldFetchPaneMetadata } from "../web/src/App.tsx";
import {
  computePopoverMaxHeight,
  computePopoverSpaceAbove,
  DESKTOP_TOPBAR_FALLBACK_HEIGHT_PX,
  MODEL_MENU_MAX_HEIGHT_PX,
  SLASH_MENU_MAX_HEIGHT_PX,
} from "../web/src/Composer.tsx";

describe("shouldFetchPaneMetadata (closed-pane & no-agent 404 guard)", () => {
  it("allows cold-start SWR fetches before initial SSE chat snapshot arrives", () => {
    expect(
      shouldFetchPaneMetadata({
        paneId: "p1",
        chatError: null,
        paneHasAgent: true,
      }),
    ).toBe(true);
  });

  it("blocks fetches when paneId is missing, chatError is present, or pane has no agent", () => {
    expect(
      shouldFetchPaneMetadata({
        paneId: null,
        chatError: null,
        paneHasAgent: true,
      }),
    ).toBe(false);

    expect(
      shouldFetchPaneMetadata({
        paneId: "p1",
        chatError: "Pane p1 not found",
        paneHasAgent: true,
      }),
    ).toBe(false);

    expect(
      shouldFetchPaneMetadata({
        paneId: "p1",
        chatError: "",
        paneHasAgent: true,
      }),
    ).toBe(false);

    expect(
      shouldFetchPaneMetadata({
        paneId: "p1",
        chatError: null,
        paneHasAgent: false,
      }),
    ).toBe(false);
  });
});

describe("computePopoverSpaceAbove (desktop topbar clearance)", () => {
  it("clamps non-embed desktop popovers strictly below the measured .topbar bottom", () => {
    // Simulated 1280x480 desktop viewport: topbar bottom at 48px, composer shell top at 360px
    const space = computePopoverSpaceAbove({
      composerTop: 360,
      visualTop: 0,
      embed: false,
      topbarBottom: 48,
    });
    expect(space).toBe(312);

    const modelMax = computePopoverMaxHeight(space, MODEL_MENU_MAX_HEIGHT_PX)!;
    expect(modelMax).toBe(300);
    // Popover sits 6px above .composer-shell: top = composerTop - 6 - maxHeight >= topbarBottom
    expect(360 - 6 - modelMax).toBeGreaterThanOrEqual(48);

    const slashMax = computePopoverMaxHeight(space, SLASH_MENU_MAX_HEIGHT_PX)!;
    expect(slashMax).toBe(240);
    expect(360 - 6 - slashMax).toBeGreaterThanOrEqual(48);
  });

  it("falls back to DESKTOP_TOPBAR_FALLBACK_HEIGHT_PX when .topbar is absent on desktop", () => {
    const space = computePopoverSpaceAbove({
      composerTop: 260,
      visualTop: 0,
      embed: false,
      topbarBottom: null,
    });
    expect(space).toBe(260 - DESKTOP_TOPBAR_FALLBACK_HEIGHT_PX);
  });

  it("keeps short expanded-dock desktop popovers below topbar", () => {
    const space = computePopoverSpaceAbove({
      composerTop: 150,
      visualTop: 0,
      embed: false,
      topbarBottom: 48,
    });
    expect(space).toBe(102);
    const maxH = computePopoverMaxHeight(space, MODEL_MENU_MAX_HEIGHT_PX)!;
    expect(150 - 6 - maxH).toBeGreaterThanOrEqual(48);
  });

  it("preserves full visualViewport clearance in embed mode (ignores topbar)", () => {
    const space = computePopoverSpaceAbove({
      composerTop: 320,
      visualTop: 10,
      embed: true,
      topbarBottom: 48,
    });
    expect(space).toBe(310);
  });
});

describe("Wave 1 desktop CSS contracts", () => {
  const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");

  it("wraps desktop Markdown tables cleanly and styles .md-table-wrap thin scrollbars", () => {
    const tableBlock = css.match(/\.md table\s*\{[^}]+\}/)?.[0] ?? "";
    expect(tableBlock).toContain("width: 100%;");
    expect(tableBlock).not.toContain("width: max-content;");

    const thBlock = css.match(/\.md th\s*\{[^}]+\}/)?.[0] ?? "";
    expect(thBlock).not.toContain("white-space: nowrap;");

    const thTdBlock = css.match(/\.md th,\s*\.md td\s*\{[^}]+\}/)?.[0] ?? "";
    expect(thTdBlock).toContain("overflow-wrap: break-word;");

    expect(css).toContain(".md-table-wrap,");
    expect(css).toContain(".md-table-wrap:hover,");
    expect(css).toContain(".md-table-wrap::-webkit-scrollbar,");
    expect(css).toContain(".md-table-wrap::-webkit-scrollbar-thumb,");
  });

  it("restores horizontal scroll table sizing on <= 640px mobile while keeping desktop width: 100%", () => {
    const baseTableBlock = css.match(/\.md table\s*\{[^}]+\}/)?.[0] ?? "";
    expect(baseTableBlock).toContain("width: 100%;");
    expect(baseTableBlock).not.toContain("width: max-content;");

    const mediaStart = css.indexOf("@media (max-width: 640px)");
    expect(mediaStart).toBeGreaterThan(-1);
    const openBrace = css.indexOf("{", mediaStart);
    let depth = 0;
    let mediaEnd = -1;
    for (let i = openBrace; i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") {
        depth--;
        if (depth === 0) {
          mediaEnd = i;
          break;
        }
      }
    }
    expect(mediaEnd).toBeGreaterThan(openBrace);
    const mobile640Block = css.slice(openBrace + 1, mediaEnd);

    const mobileTableBlock = mobile640Block.match(/\.md table\s*\{[^}]+\}/)?.[0] ?? "";
    expect(mobileTableBlock).toContain("width: max-content;");
    expect(mobileTableBlock).toContain("min-width: 100%;");

    const mobileThBlock = mobile640Block.match(/\.md th\s*\{[^}]+\}/)?.[0] ?? "";
    expect(mobileThBlock).toContain("white-space: nowrap;");

    const mobileTdBlock = mobile640Block.match(/\.md td\s*\{[^}]+\}/)?.[0] ?? "";
    expect(mobileTdBlock).toContain("max-width: 220px;");
    expect(mobileTdBlock).toContain("min-width: 0;");
  });

  it("caps desktop non-embed popovers while preserving narrow/embed full-width defaults", () => {
    expect(css).toMatch(
      /@media\s*\(min-width:\s*769px\)\s*\{[\s\S]*?\.shell:not\(\.embed\)\s+\.slash-menu\s*\{[\s\S]*?right:\s*auto;[\s\S]*?width:\s*min\(100%,\s*640px\);/,
    );
    expect(css).toMatch(
      /@media\s*\(min-width:\s*769px\)\s*\{[\s\S]*?\.shell:not\(\.embed\)\s+\.model-menu\s*\{[\s\S]*?right:\s*auto;[\s\S]*?width:\s*min\(100%,\s*380px\);/,
    );
  });

  it("scopes narrow-desktop scrollbar gutter compensation to .shell:not(.embed)", () => {
    expect(css).toMatch(
      /@media\s*\(max-width:\s*768px\)[\s\S]*?\.shell:not\(\.embed\)\s+\.timeline:not\(\.subagent-modal-body\)\s*\{[\s\S]*?padding:\s*14px\s+12px\s+16px\s+calc\(12px\s*\+\s*var\(--scrollbar-gutter,\s*0px\)\);/,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*768px\)[\s\S]*?\.shell:not\(\.embed\)\s+\.composer-dock\s*\{[\s\S]*?padding:\s*2px\s+calc\(12px\s*\+\s*var\(--scrollbar-gutter,\s*0px\)\)\s+max\(10px,\s*env\(safe-area-inset-bottom\)\);/,
    );
    expect(css).toContain(".shell.embed .timeline {\n  padding: 14px 14px 16px;\n}");
    expect(css).toContain(
      ".shell.embed .composer-dock {\n  padding: 2px 10px max(8px, env(safe-area-inset-bottom));\n}",
    );
  });

  it("prunes dead legacy non-modal SubagentView selectors while keeping modal styles", () => {
    expect(css).not.toContain(".subagent-view");
    expect(css).not.toContain(".subagent-back-btn");
    expect(css).not.toContain(".subagent-title-wrap");
    expect(css).not.toContain(".subagent-readonly");

    expect(css).toContain(".subagent-header");
    expect(css).toContain(".subagent-title");
    expect(css).toContain(".subagent-meta");
    expect(css).toContain(".subagent-modal-backdrop");
    expect(css).toContain(".subagent-modal");
    expect(css).toContain(".subagent-close-btn");
  });
});
