import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HarnessInfo, PaneSummary } from "../src/types.ts";
import { SidebarFolderHeader, SidebarGroupHeader } from "../web/src/App.tsx";
import {
  cycleAdjacentPaneId,
  flattenGroupedPaneIds,
  formatPaneTooltip,
} from "../web/src/desktop-panes.ts";
import { NewPaneModalPreview } from "../web/src/NewPaneModal.tsx";
import { formatPaneDisplay } from "../web/src/pane-display.ts";
import {
  baseName,
  groupItemsByFolder,
  groupPanesTwoLevel,
  isNativeWorkspace,
  isWindowsDrivePath,
} from "../web/src/sidebar-groups.ts";
import {
  buildCreatePaneRequest,
  resolveFolderNewTabTarget,
} from "../web/src/tab-lifecycle.ts";

function makePane(overrides: Partial<PaneSummary> & { id: string }): PaneSummary {
  return {
    title: overrides.id,
    app: "claude",
    workspace: "ws-dev",
    workspace_label: "Dev",
    cwd: "/home/dev/repos/tunn-sh-chat",
    cwd_label: "tunn-sh-chat",
    active: false,
    agent: { id: "claude", name: "Claude Code" },
    status: "idle",
    has_transcript: true,
    ...overrides,
  };
}

const HARNESSES: HarnessInfo[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "antigravity", label: "Antigravity" },
];

describe("isNativeWorkspace, isWindowsDrivePath & baseName", () => {
  it("distinguishes native muxer workspaces from paths, tilde, and empty strings", () => {
    expect(isNativeWorkspace("ws-dev")).toBe(true);
    expect(isNativeWorkspace("main")).toBe(true);
    expect(isNativeWorkspace("Release Ops")).toBe(true);
    expect(isNativeWorkspace("session:1")).toBe(true);
    expect(isNativeWorkspace("ovis-7aa1625b-8f4a-4490-8610-dc3edee484ff")).toBe(true);
    expect(isNativeWorkspace("  ws-1  ")).toBe(true);

    expect(isNativeWorkspace("")).toBe(false);
    expect(isNativeWorkspace("   ")).toBe(false);
    expect(isNativeWorkspace("/")).toBe(false);
    expect(isNativeWorkspace("/home/dev/repo")).toBe(false);
    expect(isNativeWorkspace("C:\\Users\\dev\\repo")).toBe(false);
    expect(isNativeWorkspace("C:/Users/dev/repo")).toBe(false);
    expect(isNativeWorkspace("d:\\")).toBe(false);
    expect(isNativeWorkspace("C:")).toBe(false);
    expect(isNativeWorkspace("/C:/Users/dev")).toBe(false);
    expect(isNativeWorkspace("~")).toBe(false);
    expect(isNativeWorkspace("~/repos/app")).toBe(false);
    expect(isNativeWorkspace("~\\repos\\app")).toBe(false);

    expect(isWindowsDrivePath("C:\\repo")).toBe(true);
    expect(isWindowsDrivePath("z:/work")).toBe(true);
    expect(isWindowsDrivePath("a:1")).toBe(false);
  });

  it("extracts final path segment cleanly across POSIX and Windows paths", () => {
    expect(baseName("/home/dev/tunn-sh-chat")).toBe("tunn-sh-chat");
    expect(baseName("/home/dev/tunn-sh-chat///")).toBe("tunn-sh-chat");
    expect(baseName("/")).toBe("/");
    expect(baseName("~")).toBe("~");
    expect(baseName("~/repos/app")).toBe("app");
    expect(baseName("C:\\Users\\Alice\\repo\\")).toBe("repo");
    expect(baseName("C:/Users/Alice/repo")).toBe("repo");
    expect(baseName("")).toBe("");
  });
});

describe("groupPanesTwoLevel", () => {
  it("returns empty sections for empty input", () => {
    expect(groupPanesTwoLevel([])).toEqual({
      showWorkspaceHeader: false,
      sections: [],
    });
  });

  it("collapses Level 1 when 0 or 1 native workspaces exist and groups directly by cwd in first-seen order", () => {
    const p1 = makePane({ id: "p1", workspace: "ws-dev", cwd: "/home/dev/chat", cwd_label: "chat" });
    const p2 = makePane({ id: "p2", workspace: "ws-dev", cwd: "/home/dev/core", cwd_label: "core" });
    const p3 = makePane({ id: "p3", workspace: "ws-dev", cwd: "/home/dev/chat/", cwd_label: "chat" });

    const singleWs = groupPanesTwoLevel([{ pane: p1 }, { pane: p2 }, { pane: p3 }]);
    expect(singleWs.showWorkspaceHeader).toBe(false);
    expect(singleWs.sections).toHaveLength(1);
    expect(singleWs.sections[0]!.showHeader).toBe(false);
    expect(singleWs.sections[0]!.folders.map((f) => ({
      key: f.key,
      label: f.label,
      showHeader: f.showHeader,
      ids: f.items.map((i) => i.pane.id),
    }))).toEqual([
      { key: "/home/dev/chat", label: "chat", showHeader: true, ids: ["p1", "p3"] },
      { key: "/home/dev/core", label: "core", showHeader: true, ids: ["p2"] },
    ]);

    // Zero native workspaces (legacy path-based workspace fallback)
    const legacy1 = makePane({
      id: "l1",
      workspace: "/home/dev/alpha",
      workspace_label: "alpha",
      cwd: "",
      cwd_label: "",
    });
    const legacy2 = makePane({
      id: "l2",
      workspace: "C:\\work\\beta",
      workspace_label: "",
      cwd: "",
      cwd_label: "",
    });
    const legacy3 = makePane({
      id: "l3",
      workspace: "~",
      workspace_label: "",
      cwd: "",
      cwd_label: "",
    });

    const zeroWs = groupPanesTwoLevel([{ pane: legacy1 }, { pane: legacy2 }, { pane: legacy3 }]);
    expect(zeroWs.showWorkspaceHeader).toBe(false);
    expect(zeroWs.sections[0]!.folders.map((f) => ({
      key: f.key,
      label: f.label,
      cwd: f.cwd,
      showHeader: f.showHeader,
    }))).toEqual([
      { key: "/home/dev/alpha", label: "alpha", cwd: "/home/dev/alpha", showHeader: true },
      { key: "C:\\work\\beta", label: "beta", cwd: "C:\\work\\beta", showHeader: true },
      { key: "~", label: "~", cwd: "~", showHeader: true },
    ]);
  });

  it("renders vertical workspace sections and unindented cwd sub-groups when 2+ native workspaces exist", () => {
    const items = [
      makePane({ id: "p1", workspace: "ws-dev", workspace_label: "Dev", cwd: "/home/dev/chat", cwd_label: "chat" }),
      makePane({ id: "p2", workspace: "ws-ops", workspace_label: "Ops", cwd: "/home/dev/ops", cwd_label: "ops" }),
      makePane({ id: "p3", workspace: "ws-dev", workspace_label: "Dev", cwd: "/home/dev/core", cwd_label: "core" }),
      makePane({ id: "p4", workspace: "/home/dev/misc", workspace_label: "misc", cwd: "/home/dev/misc", cwd_label: "misc" }),
      makePane({ id: "p5", workspace: "ws-dev", workspace_label: "Dev", cwd: "/home/dev/chat", cwd_label: "chat" }),
      makePane({ id: "p6", workspace: "ws-research", workspace_label: "", cwd: "/home/dev/papers", cwd_label: "papers" }),
    ].map((pane) => ({ pane }));

    const grouped = groupPanesTwoLevel(items);
    expect(grouped.showWorkspaceHeader).toBe(true);
    expect(grouped.sections.map((s) => ({
      id: s.id,
      label: s.label,
      showHeader: s.showHeader,
      folders: s.folders.map((f) => ({
        label: f.label,
        showHeader: f.showHeader,
        ids: f.items.map((i) => i.pane.id),
      })),
    }))).toEqual([
      {
        id: "ws-dev",
        label: "Dev",
        showHeader: true,
        folders: [
          { label: "chat", showHeader: true, ids: ["p1", "p5"] },
          { label: "core", showHeader: true, ids: ["p3"] },
        ],
      },
      {
        id: "ws-ops",
        label: "Ops",
        showHeader: true,
        // Single folder whose label matches workspace label (case-insensitive) omits duplicate sub-header
        folders: [{ label: "ops", showHeader: false, ids: ["p2"] }],
      },
      {
        id: "",
        label: "Default",
        showHeader: true,
        folders: [{ label: "misc", showHeader: true, ids: ["p4"] }],
      },
      {
        // Falls back to non-opaque workspace id when workspace_label is empty
        id: "ws-research",
        label: "ws-research",
        showHeader: true,
        folders: [{ label: "papers", showHeader: true, ids: ["p6"] }],
      },
    ]);

    // flattenGroupedPaneIds follows exact top-to-bottom vertical visual order
    const flatIds = flattenGroupedPaneIds(grouped);
    expect(flatIds).toEqual(["p1", "p5", "p3", "p2", "p4", "p6"]);
    expect(cycleAdjacentPaneId(flatIds, "p5", 1)).toBe("p3");
    expect(cycleAdjacentPaneId(flatIds, "p3", 1)).toBe("p2");
    expect(cycleAdjacentPaneId(flatIds, "p6", 1)).toBe("p1");
    expect(cycleAdjacentPaneId(flatIds, "p1", -1)).toBe("p6");
  });

  it("sanitizes opaque workspace labels and disambiguates multiple unlabeled opaque workspaces without colliding", () => {
    const opaque1 = "ovis-11111111-1111-4111-8111-111111111111";
    const opaque2 = "ovis-22222222-2222-4222-8222-222222222222";
    const items = [
      makePane({
        id: "a1",
        workspace: opaque1,
        workspace_label: opaque1,
        cwd: "/home/dev/shared",
        cwd_label: "shared",
      }),
      makePane({
        id: "b1",
        workspace: opaque2,
        workspace_label: "",
        cwd: "/home/dev/shared",
        cwd_label: "shared",
      }),
    ].map((pane) => ({ pane }));

    const grouped = groupPanesTwoLevel(items);
    expect(grouped.showWorkspaceHeader).toBe(true);
    expect(grouped.sections).toHaveLength(2);
    expect(grouped.sections[0]!.id).toBe(opaque1);
    expect(grouped.sections[1]!.id).toBe(opaque2);
    expect(grouped.sections[0]!.label).toBe("Default 1");
    expect(grouped.sections[1]!.label).toBe("Default 2");
    expect(grouped.sections[0]!.label).not.toBe(grouped.sections[1]!.label);
    // Panes in distinct opaque workspaces stay separate even with identical cwd_label
    expect(grouped.sections[0]!.items.map((i) => i.pane.id)).toEqual(["a1"]);
    expect(grouped.sections[1]!.items.map((i) => i.pane.id)).toEqual(["b1"]);
  });

  it("omits folder header when all panes lack folder metadata, and uses 'Other' only when mixed", () => {
    const noMeta = [
      makePane({ id: "n1", workspace: "ws-1", cwd: "", cwd_label: "" }),
      makePane({ id: "n2", workspace: "ws-1", cwd: "", cwd_label: "" }),
    ].map((pane) => ({ pane }));

    const allEmpty = groupItemsByFolder(noMeta);
    expect(allEmpty).toHaveLength(1);
    expect(allEmpty[0]!.showHeader).toBe(false);
    expect(allEmpty[0]!.label).toBe("");

    const mixed = [
      makePane({ id: "m1", workspace: "ws-1", cwd: "/home/dev/app", cwd_label: "" }),
      makePane({ id: "m2", workspace: "ws-1", cwd: "", cwd_label: "" }),
    ].map((pane) => ({ pane }));

    const mixedFolders = groupItemsByFolder(mixed);
    expect(mixedFolders.map((f) => ({ label: f.label, showHeader: f.showHeader, ids: f.items.map((i) => i.pane.id) }))).toEqual([
      { label: "app", showHeader: true, ids: ["m1"] },
      { label: "Other", showHeader: true, ids: ["m2"] },
    ]);
  });

  it("keeps duplicate-label cwd header when workspace has 2+ folders even if one matches workspace label", () => {
    const items = [
      makePane({ id: "o1", workspace: "ws-ops", workspace_label: "Ops", cwd: "/home/dev/ops", cwd_label: "ops" }),
      makePane({ id: "o2", workspace: "ws-ops", workspace_label: "Ops", cwd: "/home/dev/infra", cwd_label: "infra" }),
    ].map((pane) => ({ pane }));

    const folders = groupItemsByFolder(items, { workspaceHeaderLabel: "Ops" });
    expect(folders.map((f) => ({ label: f.label, showHeader: f.showHeader }))).toEqual([
      { label: "ops", showHeader: true },
      { label: "infra", showHeader: true },
    ]);
  });
});

describe("Per-folder + New Tab target resolution & NewPaneModal prefill", () => {
  const activePane = makePane({
    id: "p-active",
    workspace: "ws-alpha",
    workspace_label: "Alpha",
    cwd: "/home/dev/alpha",
    cwd_label: "alpha",
    active: true,
    agent: { id: "claude", name: "Claude Code" },
  });
  const folderPane = makePane({
    id: "p-beta-sub",
    workspace: "ws-beta",
    workspace_label: "Beta",
    cwd: "/home/dev/repos/tunn.sh",
    cwd_label: "tunn.sh",
    active: false,
    agent: { id: "codex", name: "Codex" },
  });

  it("carries both parent workspace and folder cwd into NewPaneModalPreview and buildCreatePaneRequest", () => {
    const target = resolveFolderNewTabTarget({
      workspaceId: "ws-beta",
      workspaceLabel: "Beta",
      folderCwd: "/home/dev/repos/tunn.sh",
      folderLabel: "tunn.sh",
      folderPanes: [folderPane],
      activePaneId: activePane.id,
    });

    expect(target).toEqual({
      workspace: "ws-beta",
      workspaceLabel: "Beta · tunn.sh",
      cwd: "/home/dev/repos/tunn.sh",
      referencePane: folderPane,
    });

    const html = renderToStaticMarkup(
      React.createElement(NewPaneModalPreview, {
        harnesses: HARNESSES,
        home: "/home/dev",
        panes: [activePane, folderPane],
        activePane,
        targetWorkspace: target,
        onClose: () => {},
        onCreated: () => {},
        onUnsupported: () => {},
      }),
    );

    expect(html).toContain("Beta · tunn.sh");
    expect(html).toContain('value="~/repos/tunn.sh"');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Codex<\/button>/);

    const req = buildCreatePaneRequest({
      cwdInput: "~/repos/tunn.sh",
      home: "/home/dev",
      harness: "codex",
      prompt: "Audit muxer",
      activePane,
      targetWorkspace: target,
    });
    expect(req).toEqual({
      cwd: "/home/dev/repos/tunn.sh",
      workspace: "ws-beta",
      harness: "codex",
      prompt: "Audit muxer",
    });

    // Even when cwdInput is omitted/empty, target.cwd is preserved in buildCreatePaneRequest
    const reqFallback = buildCreatePaneRequest({
      cwdInput: "",
      home: "/home/dev",
      harness: "codex",
      prompt: "",
      activePane,
      targetWorkspace: target,
    });
    expect(reqFallback).toEqual({
      cwd: "/home/dev/repos/tunn.sh",
      workspace: "ws-beta",
      harness: "codex",
    });
  });

  it("handles collapsed single-workspace folder targets without duplicate workspace label", () => {
    const target = resolveFolderNewTabTarget({
      folderCwd: "/home/dev/repos/tunn.sh",
      folderLabel: "tunn.sh",
      folderPanes: [folderPane],
      activePaneId: null,
    });

    expect(target.workspace).toBe("ws-beta");
    expect(target.workspaceLabel).toBe("tunn.sh");
    expect(target.cwd).toBe("/home/dev/repos/tunn.sh");
  });
});

describe("Sidebar subtitle deduplication under visible matching cwd header", () => {
  it("omits redundant cwdLabel from sidebarSubtitle while preserving agentLabel, statuses, headerMeta, and tooltips", () => {
    const idlePane = makePane({
      id: "p1",
      title: "Fix sidebar grouping",
      cwd: "/home/dev/repos/tunn-sh-chat",
      cwd_label: "tunn-sh-chat",
      agent: { id: "claude", name: "Claude Code" },
      status: "idle",
    });

    // Without visible header: retains cwdLabel
    const plain = formatPaneDisplay(idlePane);
    expect(plain.sidebarSubtitle).toBe("Claude · tunn-sh-chat");
    expect(plain.cwdLabel).toBe("tunn-sh-chat");
    expect(plain.headerMeta).toEqual(["Claude", "tunn-sh-chat"]);

    // Under matching visible cwd header (case-insensitive): deduplicates sidebarSubtitle only
    const deduped = formatPaneDisplay(idlePane, { visibleCwdLabel: "TUNN-SH-CHAT" });
    expect(deduped.sidebarSubtitle).toBe("Claude");
    expect(deduped.cwdLabel).toBe("tunn-sh-chat");
    expect(deduped.headerMeta).toEqual(["Claude", "tunn-sh-chat"]);
    expect(formatPaneTooltip(idlePane, deduped)).toBe(
      "Fix sidebar grouping\nClaude\n/home/dev/repos/tunn-sh-chat",
    );

    // Done status surfaces cleanly once redundant cwdLabel is omitted
    const donePane = makePane({ ...idlePane, status: "done" });
    expect(formatPaneDisplay(donePane, { visibleCwdLabel: "tunn-sh-chat" }).sidebarSubtitle).toBe(
      "Claude · Done",
    );

    // Urgent statuses remain intact
    expect(
      formatPaneDisplay(makePane({ ...idlePane, status: "working" }), {
        visibleCwdLabel: "tunn-sh-chat",
      }).sidebarSubtitle,
    ).toBe("Claude · Working");
    expect(
      formatPaneDisplay(makePane({ ...idlePane, status: "blocked" }), {
        visibleCwdLabel: "tunn-sh-chat",
      }).sidebarSubtitle,
    ).toBe("Claude · Waiting");
    expect(
      formatPaneDisplay(makePane({ ...idlePane, status: "error" }), {
        visibleCwdLabel: "tunn-sh-chat",
      }).sidebarSubtitle,
    ).toBe("Claude · Error");

    // Plain terminal pane without agent: hides redundant cwdLabel when idle, keeps Done/Error
    const shellIdle = makePane({ ...idlePane, agent: null, status: "idle" });
    const shellDisplay = formatPaneDisplay(shellIdle, { visibleCwdLabel: "tunn-sh-chat" });
    expect(shellDisplay.sidebarSubtitle).toBeNull();
    expect(shellDisplay.headerMeta).toEqual(["tunn-sh-chat"]);
    // Tooltip still preserves cwdLabel even if pane.cwd is empty
    expect(formatPaneTooltip({ cwd: "" }, shellDisplay)).toBe(
      "Fix sidebar grouping\ntunn-sh-chat",
    );

    expect(
      formatPaneDisplay(makePane({ ...idlePane, agent: null, status: "done" }), {
        visibleCwdLabel: "tunn-sh-chat",
      }).sidebarSubtitle,
    ).toBe("Done");

    // Non-matching visible header preserves cwdLabel
    expect(formatPaneDisplay(idlePane, { visibleCwdLabel: "other-folder" }).sidebarSubtitle).toBe(
      "Claude · tunn-sh-chat",
    );
  });
});

describe("SidebarFolderHeader & all-vertical CSS contracts", () => {
  it("renders unindented cwd sub-header with tooltip and gated + button", () => {
    const withBtn = renderToStaticMarkup(
      React.createElement(SidebarFolderHeader, {
        folderLabel: "tunn-sh-chat",
        folderTitle: "/home/dev/repos/tunn-sh-chat",
        canManageTabs: true,
        onNewTab: () => {},
      }),
    );
    expect(withBtn).toContain('class="cwd-group-header"');
    expect(withBtn).toContain('class="cwd-group-label" title="/home/dev/repos/tunn-sh-chat"');
    expect(withBtn).toContain(">tunn-sh-chat</div>");
    expect(withBtn).toContain('class="cwd-group-new-btn"');
    expect(withBtn).toContain('aria-label="New tab in tunn-sh-chat"');

    const withoutBtn = renderToStaticMarkup(
      React.createElement(SidebarFolderHeader, {
        folderLabel: "tunn-sh-chat",
        canManageTabs: false,
        onNewTab: () => {},
      }),
    );
    expect(withoutBtn).toContain('class="cwd-group-header"');
    expect(withoutBtn).not.toContain("cwd-group-new-btn");

    const groupWithTitle = renderToStaticMarkup(
      React.createElement(SidebarGroupHeader, {
        groupName: "tunn-sh-chat",
        groupTitle: "/home/dev/repos/tunn-sh-chat",
        canManageTabs: true,
        onNewTab: () => {},
      }),
    );
    expect(groupWithTitle).toContain('title="/home/dev/repos/tunn-sh-chat"');
  });

  it("enforces zero horizontal scroll, flush-left unindented cwd headers, and coarse touch targets in styles.css", () => {
    const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");
    const sidebarListBlock = css.match(/\.sidebar-list\s*\{[^}]+\}/)?.[0] ?? "";
    const groupHeaderBlock = css.match(/\.group-header\s*\{[^}]+\}/)?.[0] ?? "";
    const cwdHeaderBlock = css.match(/\.cwd-group-header\s*\{[^}]+\}/)?.[0] ?? "";
    const cwdLabelBlock = css.match(/\.cwd-group-label\s*\{[^}]+\}/)?.[0] ?? "";
    const cwdBtnBlock = css.match(/\.cwd-group-new-btn\s*\{[^}]+\}/)?.[0] ?? "";

    expect(sidebarListBlock).toContain("overflow-x: hidden;");
    // Flush-left alignment: same 10px left padding as .group-header, zero extra indentation
    expect(groupHeaderBlock).toContain("10px");
    expect(cwdHeaderBlock).toContain("padding: 2px 5px 2px 10px;");
    expect(cwdLabelBlock).toContain("text-overflow: ellipsis;");
    expect(cwdBtnBlock).toContain("flex-shrink: 0;");
    expect(css).toContain(".cwd-group:hover .cwd-group-new-btn");
    expect(css).toContain(".cwd-group:focus-within .cwd-group-new-btn");
  });
});
