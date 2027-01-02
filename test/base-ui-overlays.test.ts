import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const readSrc = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("T-671: @base-ui/react overlay migration contracts", () => {
  it("uses tree-shaken subpath imports for Popover and Dialog in package.json and components", () => {
    const pkg = JSON.parse(readSrc("package.json")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["@base-ui/react"]).toBeDefined();

    const goingSrc = readSrc("web/src/Going.tsx");
    const newPaneSrc = readSrc("web/src/NewPaneModal.tsx");
    const subagentSrc = readSrc("web/src/SubagentView.tsx");

    expect(goingSrc).toContain('import { Popover } from "@base-ui/react/popover";');
    expect(goingSrc).not.toContain('from "@base-ui/react"');

    expect(newPaneSrc).toContain('import { Dialog } from "@base-ui/react/dialog";');
    expect(newPaneSrc).not.toContain('from "@base-ui/react"');

    expect(subagentSrc).toContain('import { Dialog } from "@base-ui/react/dialog";');
    expect(subagentSrc).not.toContain('from "@base-ui/react"');
  });

  it("migrates GoingPopover and PagesPopover to Base UI Popover with upward positioning and collision avoidance", () => {
    const goingSrc = readSrc("web/src/Going.tsx");
    const composerSrc = readSrc("web/src/Composer.tsx");

    for (const part of [
      "<Popover.Root",
      "<Popover.Trigger",
      "<Popover.Portal>",
      "<Popover.Positioner",
      "<Popover.Popup",
    ]) {
      expect(goingSrc.split(part).length - 1).toBeGreaterThanOrEqual(2);
    }

    expect(goingSrc).toContain('side="top"');
    expect(goingSrc).toContain("collisionPadding");
    expect(goingSrc).toContain("collisionAvoidance");

    // No hand-rolled outside-click pointerdown or Escape listeners in Going.tsx
    expect(goingSrc).not.toContain("pointerdown");
    expect(goingSrc).not.toContain('addEventListener("keydown"');

    // Hand-rolled GoingPopover & PagesPopover Escape/pointerdown effects removed from Composer.tsx
    expect(composerSrc).not.toContain("goingPopoverRef");
    expect(composerSrc).not.toContain("goingTriggerRef");
    expect(composerSrc).not.toContain("pagesPopoverRef");
    expect(composerSrc).not.toContain("pagesTriggerRef");
    expect(composerSrc).not.toContain("if ((goingPopoverVisible || pagesPopoverVisible) && e.key === \"Escape\")");
  });

  it("migrates NewPaneModal and SubagentView to Base UI Dialog and removes Escape & backdropBlockedRef hacks", () => {
    const newPaneSrc = readSrc("web/src/NewPaneModal.tsx");
    const subagentSrc = readSrc("web/src/SubagentView.tsx");

    for (const src of [newPaneSrc, subagentSrc]) {
      expect(src).toContain("<Dialog.Root");
      expect(src).toContain("<Dialog.Portal>");
      expect(src).toContain("<Dialog.Backdrop");
      expect(src).toContain("<Dialog.Viewport");
      expect(src).toContain("<Dialog.Popup");
      expect(src).toContain("<Dialog.Title");
      expect(src).toContain("<Dialog.Close");
      expect(src).not.toContain("backdropBlockedRef");
      expect(src).not.toContain('window.addEventListener("keydown"');
    }

    // NewPaneModal preserves submitting lock against backdrop click, Escape, and close buttons
    expect(newPaneSrc).toContain("disablePointerDismissal={submitting}");
    expect(newPaneSrc).toContain("if (submitting) {\n            eventDetails.cancel();");
    expect(newPaneSrc).toContain("initialFocus={defaultHarness ? promptInputRef : cwdInputRef}");
    expect(newPaneSrc).not.toContain("Plain shell");
    expect(newPaneSrc).not.toContain("isPlainShell");
    expect(newPaneSrc).toContain("!harness.trim()");
    expect(subagentSrc).toContain("initialFocus={modalRef}");
  });

  it("simplifies App.tsx global Escape handler and keeps overlay dismissal layering clean", () => {
    const appSrc = readSrc("web/src/App.tsx");
    const escapeEffectMatch = appSrc.match(
      /\/\/ Global Escape ergonomics:[\s\S]*?return \(\) => window\.removeEventListener\("keydown", onKeyDown\);\s*\}, \[[^\]]+\]\);/,
    );
    expect(escapeEffectMatch).toBeTruthy();
    const block = escapeEffectMatch![0];

    // No redundant modal arbitration checks for Base UI dialogs
    expect(block).not.toContain("newPaneOpen");
    expect(block).not.toContain("activeHelper");
    // Still guards against already-handled Escape events & IME composition
    expect(block).toContain("if (e.key !== \"Escape\" || e.defaultPrevented || e.isComposing) return;");
    // Preserves confirmClosePaneId priority before drawerOpen
    const confirmIdx = block.indexOf("confirmClosePaneId");
    const drawerIdx = block.indexOf("drawerOpen");
    expect(confirmIdx).toBeGreaterThan(-1);
    expect(drawerIdx).toBeGreaterThan(confirmIdx);
  });

  it("ensures portal-rendered overlays inherit theme, palette, embed layout, and scrollbar-gutter cleanly", () => {
    const css = readSrc("web/src/styles.css");
    const appSrc = readSrc("web/src/App.tsx");

    // Theme tokens live on :root / [data-theme="dark"|"light"], inherited by document.body portals
    expect(css).toContain(':root,\n[data-theme="light"] {');
    expect(css).toContain('[data-theme="dark"] {');

    // Portal-safe embed and viewport selectors for Base UI overlays
    expect(css).toContain(".going-popover-positioner");
    expect(css).toContain(".new-pane-viewport");
    expect(css).toContain(".subagent-modal-viewport");
    expect(css).toContain('.subagent-modal-viewport[data-embed="true"]');
    expect(css).toContain('.subagent-modal[data-embed="true"]');
    expect(css).toContain('.going-popover:not([data-embed="true"])');
    expect(css).toContain('.pages-popover:not([data-embed="true"])');

    // Scrollbar gutter synced to documentElement so portaled SubagentView body inherits it
    expect(appSrc).toContain('document.documentElement.style.setProperty("--scrollbar-gutter"');
  });
});
