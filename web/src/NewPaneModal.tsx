import { useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  CreatePaneRequest,
  CreatePaneResponse,
  HarnessInfo,
  PaneSummary,
} from "../../src/types.ts";
import { SpinnerIcon, XIcon } from "./Icons.tsx";
import {
  collectRecentDirectories,
  expandTildePath,
  formatTildePath,
  resolveDefaultHarnessId,
} from "./tab-lifecycle.ts";

export interface NewPaneModalProps {
  harnesses: readonly HarnessInfo[];
  home?: string;
  panes: readonly PaneSummary[];
  activePane: PaneSummary | null;
  onClose: () => void;
  onCreated: (
    res: CreatePaneResponse,
    previousPaneIds: ReadonlySet<string>,
  ) => Promise<void> | void;
  onUnsupported: () => void;
}

export function NewPaneModal({
  harnesses,
  home,
  panes,
  activePane,
  onClose,
  onCreated,
  onUnsupported,
}: NewPaneModalProps) {
  const titleId = useId();
  const cwdInputId = useId();
  const promptInputId = useId();

  const defaultHarness = useMemo(
    () => resolveDefaultHarnessId(harnesses, activePane),
    // Initialize defaults once from props at open time
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const initialCwd = useMemo(() => {
    if (activePane?.cwd?.trim()) {
      return formatTildePath(activePane.cwd, home);
    }
    return home ? "~" : "";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [harness, setHarness] = useState<string>(defaultHarness);
  const [cwdInput, setCwdInput] = useState<string>(initialCwd);
  const [prompt, setPrompt] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const cwdInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const backdropBlockedRef = useRef(false);

  const recentDirs = useMemo(
    () => collectRecentDirectories(panes, home, activePane?.id ?? null),
    [panes, home, activePane?.id],
  );

  const isPlainShell = harness === "";
  const expandedCwd = expandTildePath(cwdInput, home);

  useEffect(() => {
    if (defaultHarness) {
      promptInputRef.current?.focus({ preventScroll: true });
    } else {
      cwdInputRef.current?.focus({ preventScroll: true });
    }
  }, [defaultHarness]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (submitting) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, submitting]);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (submitting) return;

    const cleanCwd = expandTildePath(cwdInput, home);
    const cleanPrompt = isPlainShell ? "" : prompt.trim();
    const workspace = activePane?.workspace?.trim() || "";

    const body: CreatePaneRequest = {
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      ...(workspace ? { workspace } : {}),
      ...(harness ? { harness } : {}),
      ...(cleanPrompt ? { prompt: cleanPrompt } : {}),
    };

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
      void handleSubmit();
    }
  };

  return (
    <div
      className="new-pane-backdrop"
      onPointerDown={(e) => {
        backdropBlockedRef.current = e.target !== e.currentTarget;
      }}
      onClick={(e) => {
        const blocked = backdropBlockedRef.current;
        backdropBlockedRef.current = false;
        if (!blocked && !submitting && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <form
        className="new-pane-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(e) => void handleSubmit(e)}
        onKeyDown={handleModalKeyDown}
      >
        <div className="new-pane-header">
          <h2 id={titleId} className="new-pane-title">
            New tab
          </h2>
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
        </div>

        <div className="new-pane-body">
          <div className="new-pane-field">
            <span className="new-pane-label">Agent</span>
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
                    onClick={() => {
                      setHarness(item.id);
                      setError(null);
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
              <button
                type="button"
                role="radio"
                aria-checked={isPlainShell}
                className={`new-pane-pill${isPlainShell ? " active" : ""}`}
                disabled={submitting}
                onClick={() => {
                  setHarness("");
                  setError(null);
                }}
              >
                Plain shell
              </button>
            </div>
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
              onChange={(e) => {
                setCwdInput(e.target.value);
                setError(null);
              }}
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
                      onClick={() => {
                        setCwdInput(dir.label);
                        setError(null);
                      }}
                    >
                      {dir.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {!isPlainShell && (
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
                onChange={(e) => {
                  setPrompt(e.target.value);
                  setError(null);
                }}
              />
            </div>
          )}

          {error && (
            <div className="new-pane-error" role="alert">
              {error}
            </div>
          )}
        </div>

        <div className="new-pane-footer">
          <button
            type="button"
            className="new-pane-btn new-pane-btn-secondary"
            disabled={submitting}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="new-pane-btn new-pane-btn-primary"
            disabled={submitting}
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
      </form>
    </div>
  );
}
