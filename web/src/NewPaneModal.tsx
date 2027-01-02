import { Dialog } from "@base-ui/react/dialog";
import { type ReactNode, type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  CreatePaneResponse,
  HarnessInfo,
  PaneSummary,
} from "../../src/types.ts";
import { SpinnerIcon, XIcon } from "./Icons.tsx";
import {
  buildCreatePaneRequest,
  collectRecentDirectories,
  expandTildePath,
  formatTildePath,
  resolveDefaultHarnessId,
  resolveSelectedHarnessId,
  type WorkspaceNewTabTarget,
} from "./tab-lifecycle.ts";

export interface NewPaneModalProps {
  open?: boolean;
  harnesses: readonly HarnessInfo[];
  home?: string;
  panes: readonly PaneSummary[];
  activePane: PaneSummary | null;
  targetWorkspace?: WorkspaceNewTabTarget | null;
  onClose: () => void;
  onCreated: (
    res: CreatePaneResponse,
    previousPaneIds: ReadonlySet<string>,
  ) => Promise<void> | void;
  onUnsupported: () => void;
}

export interface NewPaneModalContentProps {
  harnesses: readonly HarnessInfo[];
  home?: string;
  panes: readonly PaneSummary[];
  activePane: PaneSummary | null;
  targetWorkspace?: WorkspaceNewTabTarget | null;
  harness: string;
  cwdInput: string;
  workspaceInput: string;
  prompt: string;
  submitting: boolean;
  error: string | null;
  cwdInputRef?: RefObject<HTMLInputElement | null>;
  promptInputRef?: RefObject<HTMLTextAreaElement | null>;
  onChangeHarness: (next: string) => void;
  onChangeCwd: (next: string) => void;
  onChangeWorkspace: (next: string) => void;
  onChangePrompt: (next: string) => void;
  onClose: () => void;
  titleSlot?: ReactNode;
  headerCloseSlot?: ReactNode;
  cancelButtonSlot?: ReactNode;
}

export function NewPaneModalContent({
  harnesses,
  home,
  panes,
  activePane,
  targetWorkspace,
  harness,
  cwdInput,
  workspaceInput,
  prompt,
  submitting,
  error,
  cwdInputRef,
  promptInputRef,
  onChangeHarness,
  onChangeCwd,
  onChangeWorkspace,
  onChangePrompt,
  onClose,
  titleSlot,
  headerCloseSlot,
  cancelButtonSlot,
}: NewPaneModalContentProps) {
  const cwdInputId = useId();
  const workspaceInputId = useId();
  const promptInputId = useId();

  const referencePane = targetWorkspace?.referencePane ?? activePane;
  const trimmedWorkspaceInput = workspaceInput.trim();
  const workspaceOverrideActive = trimmedWorkspaceInput.length > 0;
  const targetWorkspaceLabel = targetWorkspace?.workspaceLabel?.trim() || "";
  const headerWorkspaceLabel = trimmedWorkspaceInput || targetWorkspaceLabel;

  const recentDirs = useMemo(
    () => collectRecentDirectories(panes, home, referencePane?.id ?? null),
    [panes, home, referencePane?.id],
  );

  const hasHarnesses = harnesses.length > 0;
  const canSubmit = !submitting && hasHarnesses && harness.trim().length > 0;
  const expandedCwd = expandTildePath(cwdInput, home);

  return (
    <>
      <div className="new-pane-header">
        <div className="new-pane-heading">
          {titleSlot ?? <h2 className="new-pane-title">New tab</h2>}
          {headerWorkspaceLabel && (
            <>
              <span className="new-pane-header-sep" aria-hidden="true">
                ·
              </span>
              <span
                className={`new-pane-workspace${workspaceOverrideActive ? " new-pane-workspace-override" : ""}`}
                title={headerWorkspaceLabel}
              >
                {headerWorkspaceLabel}
              </span>
            </>
          )}
        </div>
        {headerCloseSlot ?? (
          <button
            type="button"
            className="icon-btn new-pane-close-btn"
            aria-label="Close"
            title="Close (Esc)"
            disabled={submitting}
            onClick={onClose}
          >
            <XIcon size={15} />
          </button>
        )}
      </div>

      <div className="new-pane-body">
        <div className="new-pane-field">
          <span className="new-pane-label">Agent</span>
          {hasHarnesses ? (
            <div className="new-pane-harness-list" role="radiogroup" aria-label="Agent">
              {harnesses.map((item) => {
                const selected = harness === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`new-pane-pill${selected ? " active" : ""}`}
                    disabled={submitting}
                    onClick={() => onChangeHarness(item.id)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="new-pane-empty-harness" role="status">
              No coding agent harnesses detected on this host.
            </div>
          )}
        </div>

        <div className="new-pane-field">
          <label htmlFor={cwdInputId} className="new-pane-label">
            Directory
          </label>
          <input
            ref={cwdInputRef}
            id={cwdInputId}
            type="text"
            className="new-pane-input"
            value={cwdInput}
            placeholder="~/project"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(e) => onChangeCwd(e.target.value)}
          />
          {recentDirs.length > 0 && (
            <div className="new-pane-cwd-chips" aria-label="Recent directories">
              {recentDirs.map((dir) => {
                const selected = expandedCwd === dir.cwd;
                return (
                  <button
                    key={dir.cwd}
                    type="button"
                    className={`new-pane-chip${selected ? " active" : ""}`}
                    title={dir.cwd}
                    disabled={submitting}
                    onClick={() => onChangeCwd(dir.label)}
                  >
                    {dir.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="new-pane-field">
          <div className="new-pane-label-row">
            <label htmlFor={workspaceInputId} className="new-pane-label">
              Workspace
            </label>
            <span className="new-pane-hint">
              {workspaceOverrideActive
                ? "New or existing workspace"
                : "Optional · current workspace"}
            </span>
          </div>
          <input
            id={workspaceInputId}
            type="text"
            className="new-pane-input new-pane-input-text"
            value={workspaceInput}
            placeholder="New workspace name"
            spellCheck={false}
            autoComplete="off"
            disabled={submitting}
            onChange={(e) => onChangeWorkspace(e.target.value)}
          />
        </div>

        <div className="new-pane-field">
          <div className="new-pane-label-row">
            <label htmlFor={promptInputId} className="new-pane-label">
              Initial prompt
            </label>
            <span className="new-pane-hint">Optional · ⌘Enter</span>
          </div>
          <textarea
            ref={promptInputRef}
            id={promptInputId}
            className="new-pane-textarea"
            rows={3}
            value={prompt}
            placeholder="Ask the agent to start on something…"
            disabled={submitting}
            onChange={(e) => onChangePrompt(e.target.value)}
          />
        </div>

        {error && (
          <div className="new-pane-error" role="alert">
            {error}
          </div>
        )}
      </div>

      <div className="new-pane-footer">
        {cancelButtonSlot ?? (
          <button
            type="button"
            className="new-pane-btn new-pane-btn-secondary"
            disabled={submitting}
            onClick={onClose}
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          className="new-pane-btn new-pane-btn-primary"
          disabled={!canSubmit}
        >
          {submitting ? (
            <>
              <SpinnerIcon size={13} />
              <span>Creating…</span>
            </>
          ) : (
            "Create"
          )}
        </button>
      </div>
    </>
  );
}

export function NewPaneModalPreview(
  props: Omit<NewPaneModalProps, "open"> & { workspaceInput?: string },
) {
  const referencePane = props.targetWorkspace?.referencePane ?? props.activePane;
  const defaultHarness = resolveDefaultHarnessId(props.harnesses, referencePane);
  const preferredCwd = props.targetWorkspace?.cwd?.trim() || referencePane?.cwd?.trim() || "";
  const initialCwd = preferredCwd
    ? formatTildePath(preferredCwd, props.home)
    : props.home
      ? "~"
      : "";
  return (
    <form className="new-pane-modal" role="dialog" aria-modal="true">
      <NewPaneModalContent
        harnesses={props.harnesses}
        home={props.home}
        panes={props.panes}
        activePane={props.activePane}
        targetWorkspace={props.targetWorkspace}
        harness={defaultHarness}
        cwdInput={initialCwd}
        workspaceInput={props.workspaceInput ?? ""}
        prompt=""
        submitting={false}
        error={null}
        onChangeHarness={() => {}}
        onChangeCwd={() => {}}
        onChangeWorkspace={() => {}}
        onChangePrompt={() => {}}
        onClose={props.onClose}
      />
    </form>
  );
}

export function NewPaneModal({
  open = true,
  harnesses,
  home,
  panes,
  activePane,
  targetWorkspace,
  onClose,
  onCreated,
  onUnsupported,
}: NewPaneModalProps) {
  const referencePane = targetWorkspace?.referencePane ?? activePane;

  const defaultHarness = useMemo(
    () => resolveDefaultHarnessId(harnesses, referencePane),
    // Initialize defaults once from props at open time
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const initialCwd = useMemo(() => {
    const preferredCwd = targetWorkspace?.cwd?.trim() || referencePane?.cwd?.trim() || "";
    if (preferredCwd) {
      return formatTildePath(preferredCwd, home);
    }
    return home ? "~" : "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [selectedHarness, setSelectedHarness] = useState<string>(defaultHarness);
  const harness = useMemo(
    () => resolveSelectedHarnessId(selectedHarness, harnesses, referencePane),
    [selectedHarness, harnesses, referencePane],
  );
  const [cwdInput, setCwdInput] = useState<string>(initialCwd);
  const [workspaceInput, setWorkspaceInput] = useState<string>("");
  const [prompt, setPrompt] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setWorkspaceInput("");
    }
  }, [open]);

  const cwdInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (submitting || harnesses.length === 0 || !harness.trim()) return;

    const body = buildCreatePaneRequest({
      cwdInput,
      home,
      harness,
      prompt,
      activePane,
      targetWorkspace,
      workspaceInput,
    });

    const previousPaneIds = new Set(panes.map((p) => p.id));

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/panes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        if (res.status === 501) {
          onUnsupported();
        }
        setError(errBody.error ?? `Failed to create tab (${res.status})`);
        setSubmitting(false);
        return;
      }
      const data = (await res.json()) as CreatePaneResponse;
      await onCreated(data, previousPaneIds);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create tab");
      setSubmitting(false);
    }
  };

  const handleModalKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (submitting || harnesses.length === 0 || !harness.trim()) return;
      void handleSubmit();
    }
  };

  return (
    <Dialog.Root
      open={open}
      modal
      disablePointerDismissal={submitting}
      onOpenChange={(nextOpen, eventDetails) => {
        if (!nextOpen) {
          if (submitting) {
            eventDetails.cancel();
            return;
          }
          onClose();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="new-pane-backdrop" />
        <Dialog.Viewport className="new-pane-viewport">
          <Dialog.Popup
            className="new-pane-modal"
            aria-modal="true"
            initialFocus={defaultHarness ? promptInputRef : cwdInputRef}
            render={
              <form
                onSubmit={(e) => void handleSubmit(e)}
                onKeyDown={handleModalKeyDown}
              />
            }
          >
            <NewPaneModalContent
              harnesses={harnesses}
              home={home}
              panes={panes}
              activePane={activePane}
              targetWorkspace={targetWorkspace}
              harness={harness}
              cwdInput={cwdInput}
              workspaceInput={workspaceInput}
              prompt={prompt}
              submitting={submitting}
              error={error}
              cwdInputRef={cwdInputRef}
              promptInputRef={promptInputRef}
              onChangeHarness={(next) => {
                setSelectedHarness(next);
                setError(null);
              }}
              onChangeCwd={(next) => {
                setCwdInput(next);
                setError(null);
              }}
              onChangeWorkspace={(next) => {
                setWorkspaceInput(next);
                setError(null);
              }}
              onChangePrompt={(next) => {
                setPrompt(next);
                setError(null);
              }}
              onClose={onClose}
              titleSlot={<Dialog.Title className="new-pane-title">New tab</Dialog.Title>}
              headerCloseSlot={
                <Dialog.Close
                  className="icon-btn new-pane-close-btn"
                  aria-label="Close"
                  title="Close (Esc)"
                  disabled={submitting}
                >
                  <XIcon size={15} />
                </Dialog.Close>
              }
              cancelButtonSlot={
                <Dialog.Close
                  className="new-pane-btn new-pane-btn-secondary"
                  disabled={submitting}
                >
                  Cancel
                </Dialog.Close>
              }
            />
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
