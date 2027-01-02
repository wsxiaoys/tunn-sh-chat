import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatService } from "../src/chat-service.ts";
import type { MuxerClientLike, MuxerCreateTabRequest } from "../src/muxer-client.ts";
import type { HarnessInfo, PanesResponse, PaneSummary } from "../src/types.ts";
import { SidebarGroupHeader } from "../web/src/App.tsx";
import { NewPaneModalPreview } from "../web/src/NewPaneModal.tsx";
import {
  buildCreatePaneRequest,
  canManageDesktopTabs,
  resolveWorkspaceNewTabTarget,
} from "../web/src/tab-lifecycle.ts";

function makePane(overrides: Partial<PaneSummary> & { id: string }): PaneSummary {
  return {
    title: overrides.id,
    app: "claude",
    workspace: "ws-alpha",
    workspace_label: "ws-alpha",
    cwd: "/home/dev/alpha",
    cwd_label: "alpha",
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

describe("resolveWorkspaceNewTabTarget", () => {
  it("picks the active pane when it belongs to the workspace group", () => {
    const p1 = makePane({
      id: "p-beta-1",
      workspace: "ws-beta",
      workspace_label: "ws-beta",
      cwd: "/home/dev/beta-one",
      agent: { id: "claude", name: "Claude Code" },
    });
    const p2 = makePane({
      id: "p-beta-2",
      workspace: "ws-beta",
      workspace_label: "ws-beta",
      cwd: "/home/dev/beta-two",
      agent: { id: "codex", name: "Codex" },
    });

    const target = resolveWorkspaceNewTabTarget("ws-beta", [p1, p2], "p-beta-2");
    expect(target).toEqual({
      workspace: "ws-beta",
      workspaceLabel: "ws-beta",
      referencePane: p2,
    });
  });

  it("falls back to the first pane with non-empty workspace and cwd when active pane is in another workspace", () => {
    const emptyPane = makePane({
      id: "p-beta-empty",
      workspace: "",
      workspace_label: "ws-beta",
      cwd: "",
      agent: null,
    });
    const cwdOnlyPane = makePane({
      id: "p-beta-cwd",
      workspace: "",
      workspace_label: "ws-beta",
      cwd: "/home/dev/beta-partial",
      agent: null,
    });
    const fullPane = makePane({
      id: "p-beta-full",
      workspace: "ws-beta",
      workspace_label: "ws-beta",
      cwd: "/home/dev/beta",
      agent: { id: "codex", name: "Codex" },
    });

    const target = resolveWorkspaceNewTabTarget(
      "ws-beta",
      [emptyPane, cwdOnlyPane, fullPane],
      "p-alpha-1",
    );
    expect(target).toEqual({
      workspace: "ws-beta",
      workspaceLabel: "ws-beta",
      referencePane: fullPane,
    });
  });

  it("falls back to first pane with either workspace or cwd, then groupPanes[0], and handles empty group", () => {
    const empty1 = makePane({
      id: "p-empty-1",
      workspace: "",
      workspace_label: "misc",
      cwd: "",
      agent: null,
    });
    const cwdOnly = makePane({
      id: "p-cwd-only",
      workspace: "",
      workspace_label: "misc",
      cwd: "/home/dev/misc",
      agent: null,
    });

    expect(resolveWorkspaceNewTabTarget("misc", [empty1, cwdOnly], "other")).toEqual({
      workspace: "",
      workspaceLabel: "misc",
      referencePane: cwdOnly,
    });

    expect(resolveWorkspaceNewTabTarget("misc", [empty1], "other")).toEqual({
      workspace: "",
      workspaceLabel: "misc",
      referencePane: empty1,
    });

    expect(resolveWorkspaceNewTabTarget("misc", [], "other")).toEqual({
      workspace: "",
      workspaceLabel: "misc",
      referencePane: null,
    });
  });

  it("preserves opaque muxer workspace id while keeping sanitized groupName as workspaceLabel", () => {
    const pane = makePane({
      id: "p-opaque",
      workspace: "ovis-12345678-1234-1234-1234-123456789abc",
      workspace_label: "ovis-12345678-1234-1234-1234-123456789abc",
      cwd: "/home/dev/my-repo",
      cwd_label: "my-repo",
    });

    expect(resolveWorkspaceNewTabTarget("my-repo", [pane], "other")).toEqual({
      workspace: "ovis-12345678-1234-1234-1234-123456789abc",
      workspaceLabel: "my-repo",
      referencePane: pane,
    });
  });
});

describe("NewPaneModal targetWorkspace prefill & POST /api/panes payload", () => {
  const alphaPane = makePane({
    id: "p-alpha",
    workspace: "ws-alpha",
    workspace_label: "ws-alpha",
    cwd: "/home/dev/alpha",
    cwd_label: "alpha",
    active: true,
    agent: { id: "claude", name: "Claude Code" },
  });
  const betaPane = makePane({
    id: "p-beta",
    workspace: "ws-beta",
    workspace_label: "ws-beta",
    cwd: "/home/dev/beta",
    cwd_label: "beta",
    active: false,
    agent: { id: "codex", name: "Codex" },
  });

  it("initializes cwd, harness, recent dirs order, and workspace header label from targetWorkspace even when activePane is in a different workspace", () => {
    const target = resolveWorkspaceNewTabTarget("ws-beta", [betaPane], alphaPane.id);

    const html = renderToStaticMarkup(
      React.createElement(NewPaneModalPreview, {
        harnesses: HARNESSES,
        home: "/home/dev",
        panes: [alphaPane, betaPane],
        activePane: alphaPane,
        targetWorkspace: target,
        onClose: () => {},
        onCreated: () => {},
        onUnsupported: () => {},
      }),
    );

    // Header displays workspace label beside "New tab"
    expect(html).toContain("New tab");
    expect(html).toContain("<span class=\"new-pane-workspace\" title=\"ws-beta\">ws-beta</span>");

    // Directory input is prefilled with ws-beta cwd
    expect(html).toContain("value=\"~/beta\"");

    // Harness radio defaults to ws-beta pane agent (Codex), not activePane agent (Claude Code)
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Codex<\/button>/);
    expect(html).toMatch(/role="radio" aria-checked="false"[^>]*>Claude Code<\/button>/);
    // Plain shell option is never rendered; Initial prompt is shown and Create is enabled
    expect(html).not.toContain("Plain shell");
    expect(html).toContain("Initial prompt");
    expect(html).toMatch(/<button type="submit" class="new-pane-btn new-pane-btn-primary">Create<\/button>/);

    // Recent directories list puts ws-beta directory first before ws-alpha
    const betaChipIdx = html.indexOf("title=\"/home/dev/beta\"");
    const alphaChipIdx = html.indexOf("title=\"/home/dev/alpha\"");
    expect(betaChipIdx).toBeGreaterThan(-1);
    expect(alphaChipIdx).toBeGreaterThan(betaChipIdx);
  });

  it("falls back to activePane defaults and omits workspace header meta when targetWorkspace is null", () => {
    const html = renderToStaticMarkup(
      React.createElement(NewPaneModalPreview, {
        harnesses: HARNESSES,
        home: "/home/dev",
        panes: [alphaPane, betaPane],
        activePane: alphaPane,
        targetWorkspace: null,
        onClose: () => {},
        onCreated: () => {},
        onUnsupported: () => {},
      }),
    );

    expect(html).not.toContain("new-pane-workspace");
    expect(html).not.toContain("Plain shell");
    expect(html).toContain("value=\"~/alpha\"");
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Claude Code<\/button>/);

    const alphaChipIdx = html.indexOf("title=\"/home/dev/alpha\"");
    const betaChipIdx = html.indexOf("title=\"/home/dev/beta\"");
    expect(alphaChipIdx).toBeGreaterThan(-1);
    expect(betaChipIdx).toBeGreaterThan(alphaChipIdx);
  });

  it("builds POST /api/panes payload with targetWorkspace.workspace even when activePane belongs to another workspace", () => {
    const target = resolveWorkspaceNewTabTarget("ws-beta", [betaPane], alphaPane.id);

    const body = buildCreatePaneRequest({
      cwdInput: "~/beta",
      home: "/home/dev",
      harness: "codex",
      prompt: "  Run tests  ",
      activePane: alphaPane,
      targetWorkspace: target,
    });
    expect(body).toEqual({
      cwd: "/home/dev/beta",
      workspace: "ws-beta",
      harness: "codex",
      prompt: "Run tests",
    });

    // Global New Tab (no targetWorkspace) submits activePane workspace
    const defaultBody = buildCreatePaneRequest({
      cwdInput: "~/alpha",
      home: "/home/dev",
      harness: "claude",
      prompt: "",
      activePane: alphaPane,
      targetWorkspace: null,
    });
    expect(defaultBody).toEqual({
      cwd: "/home/dev/alpha",
      workspace: "ws-alpha",
      harness: "claude",
    });

    // Empty/whitespace harness (no harness available) omits harness and prompt while keeping target workspace
    const noHarnessBody = buildCreatePaneRequest({
      cwdInput: "~/beta",
      home: "/home/dev",
      harness: "   ",
      prompt: "ignored when no harness",
      activePane: alphaPane,
      targetWorkspace: target,
    });
    expect(noHarnessBody).toEqual({
      cwd: "/home/dev/beta",
      workspace: "ws-beta",
    });
  });

  it("renders inline no-harness notice, never renders Plain shell, and disables Create when harnesses is empty", () => {
    const html = renderToStaticMarkup(
      React.createElement(NewPaneModalPreview, {
        harnesses: [],
        home: "/home/dev",
        panes: [alphaPane],
        activePane: alphaPane,
        targetWorkspace: null,
        onClose: () => {},
        onCreated: () => {},
        onUnsupported: () => {},
      }),
    );

    expect(html).not.toContain("Plain shell");
    expect(html).not.toContain("role=\"radiogroup\"");
    expect(html).toContain("No coding agent harnesses detected on this host.");
    expect(html).toMatch(/<button type="submit" class="new-pane-btn new-pane-btn-primary" disabled="">Create<\/button>/);
  });

  it("renders optional Workspace input empty by default for both global and workspace-targeted opens", () => {
    const target = resolveWorkspaceNewTabTarget("ws-beta", [betaPane], alphaPane.id);

    for (const targetWorkspace of [null, target]) {
      const html = renderToStaticMarkup(
        React.createElement(NewPaneModalPreview, {
          harnesses: HARNESSES,
          home: "/home/dev",
          panes: [alphaPane, betaPane],
          activePane: alphaPane,
          targetWorkspace,
          onClose: () => {},
          onCreated: () => {},
          onUnsupported: () => {},
        }),
      );

      // Accessible <label htmlFor> linked to <input id> for Workspace
      const labelMatch = html.match(/<label for="([^"]+)" class="new-pane-label">Workspace<\/label>/);
      expect(labelMatch).toBeTruthy();
      const inputId = labelMatch![1]!;
      expect(html).toContain(
        `<input id="${inputId}" type="text" class="new-pane-input new-pane-input-text" placeholder="New workspace name"`,
      );
      expect(html).toContain("Optional · current workspace");
      // Empty by default (must not prefill current or target workspace name)
      expect(html).toMatch(
        new RegExp(`<input[^>]*id="${inputId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*value=""`),
      );
      expect(html).not.toContain("new-pane-workspace-override");
    }
  });

  it("updates modal header preview and hint when user types a workspace override", () => {
    const target = resolveWorkspaceNewTabTarget("ws-beta", [betaPane], alphaPane.id);

    // Overriding targetWorkspace in header
    const overrideFromTargetHtml = renderToStaticMarkup(
      React.createElement(NewPaneModalPreview, {
        harnesses: HARNESSES,
        home: "/home/dev",
        panes: [alphaPane, betaPane],
        activePane: alphaPane,
        targetWorkspace: target,
        workspaceInput: "  billing  ",
        onClose: () => {},
        onCreated: () => {},
        onUnsupported: () => {},
      }),
    );

    expect(overrideFromTargetHtml).toContain(
      `<span class="new-pane-workspace new-pane-workspace-override" title="billing">billing</span>`,
    );
    expect(overrideFromTargetHtml).not.toContain(`title="ws-beta">ws-beta<`);
    expect(overrideFromTargetHtml).toContain("New or existing workspace");

    // Typing a workspace name when launched globally (targetWorkspace = null)
    const overrideFromGlobalHtml = renderToStaticMarkup(
      React.createElement(NewPaneModalPreview, {
        harnesses: HARNESSES,
        home: "/home/dev",
        panes: [alphaPane, betaPane],
        activePane: alphaPane,
        targetWorkspace: null,
        workspaceInput: "api-v2",
        onClose: () => {},
        onCreated: () => {},
        onUnsupported: () => {},
      }),
    );

    expect(overrideFromGlobalHtml).toContain(
      `<span class="new-pane-workspace new-pane-workspace-override" title="api-v2">api-v2</span>`,
    );
  });

  it("overrides workspace in buildCreatePaneRequest when workspaceInput is non-empty and reverts when cleared", () => {
    const target = resolveWorkspaceNewTabTarget("ws-beta", [betaPane], alphaPane.id);

    // Non-empty workspaceInput trims and overrides both targetWorkspace and activePane
    expect(
      buildCreatePaneRequest({
        cwdInput: "~/beta",
        home: "/home/dev",
        harness: "codex",
        prompt: "",
        activePane: alphaPane,
        targetWorkspace: target,
        workspaceInput: "  billing  ",
      }),
    ).toEqual({
      cwd: "/home/dev/beta",
      workspace: "billing",
      harness: "codex",
    });

    // Supports spaces and hyphens in human workspace labels
    expect(
      buildCreatePaneRequest({
        cwdInput: "~/alpha",
        home: "/home/dev",
        harness: "claude",
        prompt: "hi",
        activePane: alphaPane,
        targetWorkspace: null,
        workspaceInput: "  q1 billing-ops  ",
      }),
    ).toEqual({
      cwd: "/home/dev/alpha",
      workspace: "q1 billing-ops",
      harness: "claude",
      prompt: "hi",
    });

    // Empty / whitespace workspaceInput reverts cleanly to targetWorkspace or activePane
    for (const emptyWs of ["", "   ", "\t\n"]) {
      expect(
        buildCreatePaneRequest({
          cwdInput: "~/beta",
          home: "/home/dev",
          harness: "codex",
          prompt: "",
          activePane: alphaPane,
          targetWorkspace: target,
          workspaceInput: emptyWs,
        }).workspace,
      ).toBe("ws-beta");

      expect(
        buildCreatePaneRequest({
          cwdInput: "~/alpha",
          home: "/home/dev",
          harness: "claude",
          prompt: "",
          activePane: alphaPane,
          targetWorkspace: null,
          workspaceInput: emptyWs,
        }).workspace,
      ).toBe("ws-alpha");
    }

    // Works even when both targetWorkspace and activePane are null
    expect(
      buildCreatePaneRequest({
        cwdInput: "",
        home: "/home/dev",
        harness: "claude",
        prompt: "",
        activePane: null,
        targetWorkspace: null,
        workspaceInput: "fresh-ws",
      }),
    ).toEqual({
      workspace: "fresh-ws",
      harness: "claude",
    });
  });

  it("resets workspaceInput on modal open, disables during submitting, and introduces no extra API fields", () => {
    const modalSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "NewPaneModal.tsx"),
      "utf8",
    );
    expect(modalSrc).toContain('const [workspaceInput, setWorkspaceInput] = useState<string>("");');
    expect(modalSrc).toContain('setWorkspaceInput("");');
    expect(modalSrc).toContain("workspaceInput,");
    expect(modalSrc).not.toContain("new_workspace");
    expect(modalSrc).not.toContain("capabilities");
  });

  it("forwards human workspace names with spaces and hyphens through ChatService.createPane to muxer.createTab", async () => {
    const sent: MuxerCreateTabRequest[] = [];
    const muxer: MuxerClientLike = {
      sockPath: "/tmp/mock-daemon.sock",
      async listTabs() {
        return {
          muxer: "hc",
          tabs: [
            {
              id: "p-new",
              title: "Claude Code",
              app: "claude",
              workspace: "q1 billing-ops",
              workspace_label: "q1 billing-ops",
              cwd: "/home/dev/alpha",
              cwd_label: "alpha",
              active: true,
            },
          ],
        };
      },
      async getScreen(tabId) {
        return { id: tabId, ansi: false, screen: "" };
      },
      async sendInput() {
        return { ok: true };
      },
      async createTab(req) {
        sent.push(req);
        return { id: "p-new" };
      },
    };

    const service = new ChatService(muxer);
    const res = await service.createPane({
      cwd: "/home/dev/alpha",
      workspace: "  q1 billing-ops  ",
      harness: "claude",
    });

    expect(res.id).toBe("p-new");
    expect(res.pane?.workspace).toBe("q1 billing-ops");
    expect(sent).toEqual([
      {
        cwd: "/home/dev/alpha",
        workspace: "q1 billing-ops",
        harness: "claude",
      },
    ]);
  });
});

describe("SidebarGroupHeader per-workspace + button gating and CSS contracts", () => {
  it("renders .group-new-btn with accessible label and icon when canManageTabs is true", () => {
    const html = renderToStaticMarkup(
      React.createElement(SidebarGroupHeader, {
        groupName: "ws-beta",
        canManageTabs: true,
        onNewTab: () => {},
      }),
    );

    expect(html).toContain("class=\"group-header\"");
    expect(html).toContain("class=\"group-label\"");
    expect(html).toContain(">ws-beta</div>");
    expect(html).toContain("class=\"group-new-btn\"");
    expect(html).toContain("aria-label=\"New tab in ws-beta\"");
    expect(html).toContain("title=\"New tab in ws-beta\"");
    expect(html).toContain("<svg");
  });

  it("hides .group-new-btn when canManageTabs is false (offline / legacy 501 / embed)", () => {
    const supported: PanesResponse = {
      sock_connected: true,
      muxer: "hc",
      home: "/home/dev",
      harnesses: HARNESSES,
      can_manage_tabs: true,
      panes: [],
    };

    const offlineCanManage = canManageDesktopTabs({
      embed: false,
      panesState: { ...supported, sock_connected: false },
      unsupported: false,
    });
    const legacyCanManage = canManageDesktopTabs({
      embed: false,
      panesState: { ...supported, can_manage_tabs: false },
      unsupported: false,
    });
    const unsupported501CanManage = canManageDesktopTabs({
      embed: false,
      panesState: supported,
      unsupported: true,
    });
    const embedCanManage = canManageDesktopTabs({
      embed: true,
      panesState: supported,
      unsupported: false,
    });

    for (const flag of [
      offlineCanManage,
      legacyCanManage,
      unsupported501CanManage,
      embedCanManage,
    ]) {
      expect(flag).toBe(false);
      const html = renderToStaticMarkup(
        React.createElement(SidebarGroupHeader, {
          groupName: "ws-beta",
          canManageTabs: flag,
          onNewTab: () => {},
        }),
      );
      expect(html).toContain("class=\"group-header\"");
      expect(html).toContain(">ws-beta</div>");
      expect(html).not.toContain("group-new-btn");
    }
  });

  it("preserves layout, truncation, drawer/coarse visibility, and modal cleanup contracts", () => {
    const appSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "App.tsx"),
      "utf8",
    );
    const css = readFileSync(
      join(import.meta.dir, "..", "web", "src", "styles.css"),
      "utf8",
    );

    // Workspace modal opener clears activeHelper and drawerOpen
    const wsOpenMatch = appSrc.match(
      /const handleOpenWorkspaceNewPaneModal = useCallback\([\s\S]*?\[canManageTabs\],?\s*\);/,
    );
    expect(wsOpenMatch?.[0]).toContain("setActiveHelper(null);");
    expect(wsOpenMatch?.[0]).toContain("setDrawerOpen(false);");
    expect(wsOpenMatch?.[0]).toContain("setNewPaneTarget(target);");

    // CSS truncation and visibility rules
    const groupHeaderBlock = css.match(/\.group-header\s*\{[^}]+\}/)?.[0] ?? "";
    const groupLabelBlock = css.match(/\.group-label\s*\{[^}]+\}/)?.[0] ?? "";
    const groupNewBtnBlock = css.match(/\.group-new-btn\s*\{[^}]+\}/)?.[0] ?? "";
    const workspaceMetaBlock = css.match(/\.new-pane-workspace\s*\{[^}]+\}/)?.[0] ?? "";

    expect(groupHeaderBlock).toContain("display: flex;");
    expect(groupLabelBlock).toContain("flex: 1;");
    expect(groupLabelBlock).toContain("min-width: 0;");
    expect(groupLabelBlock).toContain("text-overflow: ellipsis;");
    expect(groupNewBtnBlock).toContain("flex-shrink: 0;");
    expect(workspaceMetaBlock).toContain("text-overflow: ellipsis;");
    expect(css).toContain(".group:hover .group-new-btn");
    expect(css).toContain(".group:focus-within .group-new-btn");
  });
});
