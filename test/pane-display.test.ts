import { describe, expect, it } from "bun:test";
import type { PaneSummary } from "../src/types.ts";
import {
  formatPaneDisplay,
  formatWorkspaceLabel,
  isOpaqueWorkspaceLabel,
  isShellPromptTitle,
  paneStatusLabel,
  shortAgentLabel,
} from "../web/src/pane-display.ts";

function makePane(overrides: Partial<PaneSummary> = {}): PaneSummary {
  return {
    id: "pane-1",
    title: "tunn-sh-chat",
    app: "claude",
    workspace: "ws-1",
    workspace_label: "Main",
    cwd: "/home/dev/tunn-sh-chat",
    cwd_label: "tunn-sh-chat",
    active: true,
    agent: { id: "claude", name: "Claude Code" },
    status: "idle",
    has_transcript: true,
    ...overrides,
  };
}

describe("isOpaqueWorkspaceLabel & formatWorkspaceLabel", () => {
  it("detects opaque ovis-*, sp*, UUID, and long hex workspace labels", () => {
    expect(isOpaqueWorkspaceLabel("ovis-7aa1625b-8f4a-4490-8610-dc3edee484ff")).toBe(true);
    expect(isOpaqueWorkspaceLabel("sp8f3a2c91b4e7d062a51c3e8f9a1b2c4d")).toBe(true);
    expect(isOpaqueWorkspaceLabel("7aa1625b-8f4a-4490-8610-dc3edee484ff")).toBe(true);
    expect(isOpaqueWorkspaceLabel("ws-7aa1625b-8f4a-4490-8610-dc3edee484ff")).toBe(true);
    expect(isOpaqueWorkspaceLabel("abcdef0123456789abcdef0123456789")).toBe(true);
    expect(isOpaqueWorkspaceLabel("   ")).toBe(true);

    expect(isOpaqueWorkspaceLabel("Release Ops")).toBe(false);
    expect(isOpaqueWorkspaceLabel("tunn-sh")).toBe(false);
    expect(isOpaqueWorkspaceLabel("workspace-2")).toBe(false);
  });

  it("falls back to cwd_label or Workspace for opaque workspace labels", () => {
    expect(
      formatWorkspaceLabel({
        workspace_label: "ovis-7aa1625b-8f4a-4490-8610-dc3edee484ff",
        cwd_label: "tunn-sh-chat",
      }),
    ).toBe("tunn-sh-chat");

    expect(
      formatWorkspaceLabel({
        workspace_label: "sp8f3a2c91b4e7d062a51c3e8f9a1b2c4d",
        cwd_label: "",
      }),
    ).toBe("Workspace");

    expect(
      formatWorkspaceLabel({
        workspace_label: "Release Ops",
        cwd_label: "deploy",
      }),
    ).toBe("Release Ops");
  });
});

describe("isShellPromptTitle", () => {
  it("identifies user@host shell prompt titles without false positives", () => {
    expect(isShellPromptTitle("dev@rig-c15b8d: ~/fct/repos/tunn-sh-chat")).toBe(true);
    expect(isShellPromptTitle("meng@tinybox:/data/work")).toBe(true);
    expect(isShellPromptTitle("[root@prod ~/deploy]")).toBe(true);
    expect(isShellPromptTitle("dev@host ~")).toBe(true);

    expect(isShellPromptTitle("release-prep")).toBe(false);
    expect(isShellPromptTitle("tunn-sh-chat")).toBe(false);
    expect(isShellPromptTitle("Claude")).toBe(false);
  });
});

describe("formatPaneDisplay", () => {
  it("sanitizes shell-prompt titles and avoids repeating cwd_label", () => {
    const display = formatPaneDisplay(
      makePane({
        title: "dev@rig-c15b8d: ~/fct/repos/tunn-sh-chat",
        workspace_label: "ovis-7aa1625b-8f4a-4490-8610-dc3edee484ff",
        cwd_label: "tunn-sh-chat",
        agent: { id: "antigravity", name: "Antigravity" },
        status: "working",
      }),
    );

    expect(display.workspaceLabel).toBe("tunn-sh-chat");
    expect(display.title).toBe("tunn-sh-chat");
    expect(display.agentLabel).toBe("Antigravity");
    expect(display.cwdLabel).toBeNull();
    expect(display.sidebarSubtitle).toBe("Antigravity · Working");
    expect(display.headerMeta).toEqual(["Antigravity"]);
  });

  it("prefers folder name over bare agent title to avoid Claude [Claude] duplication", () => {
    const withCwd = formatPaneDisplay(
      makePane({
        title: "Claude",
        cwd_label: "fct",
        agent: { id: "claude", name: "Claude Code" },
        status: "blocked",
      }),
    );
    expect(withCwd.title).toBe("fct");
    expect(withCwd.agentLabel).toBe("Claude");
    expect(withCwd.sidebarSubtitle).toBe("Claude · Waiting");
    expect(withCwd.headerMeta).toEqual(["Claude"]);

    const withoutCwd = formatPaneDisplay(
      makePane({
        title: "Claude",
        cwd_label: "",
        agent: { id: "claude", name: "Claude Code" },
        status: "working",
      }),
    );
    expect(withoutCwd.title).toBe("Claude");
    expect(withoutCwd.agentLabel).toBeNull();
    expect(withoutCwd.sidebarSubtitle).toBe("Working");
    expect(withoutCwd.headerMeta).toEqual([]);
  });

  it("preserves meaningful task titles and combines agent + folder metadata cleanly", () => {
    const display = formatPaneDisplay(
      makePane({
        title: "release-prep",
        workspace_label: "Release Ops",
        cwd_label: "deploy",
        agent: { id: "claude", name: "Claude Code" },
        status: "idle",
      }),
    );

    expect(display.workspaceLabel).toBe("Release Ops");
    expect(display.title).toBe("release-prep");
    expect(display.agentLabel).toBe("Claude");
    expect(display.cwdLabel).toBe("deploy");
    expect(display.sidebarSubtitle).toBe("Claude · deploy");
    expect(display.headerMeta).toEqual(["Claude", "deploy"]);
  });

  it("handles plain terminal panes without an agent", () => {
    const display = formatPaneDisplay(
      makePane({
        title: "release-prep",
        cwd_label: "deploy",
        agent: null,
        status: "idle",
      }),
    );

    expect(display.title).toBe("release-prep");
    expect(display.agentLabel).toBeNull();
    expect(display.sidebarSubtitle).toBe("deploy");
    expect(display.headerMeta).toEqual(["deploy"]);
  });

  it("shortens Claude Code and formats status labels", () => {
    expect(shortAgentLabel("Claude Code")).toBe("Claude");
    expect(shortAgentLabel("Antigravity")).toBe("Antigravity");
    expect(paneStatusLabel("working")).toBe("Working");
    expect(paneStatusLabel("blocked")).toBe("Waiting");
    expect(paneStatusLabel("error")).toBe("Error");
    expect(paneStatusLabel("done")).toBe("Done");
    expect(paneStatusLabel("idle")).toBe("Idle");
  });
});
