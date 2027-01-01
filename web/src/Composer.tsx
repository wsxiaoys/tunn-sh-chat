import React, { useEffect, useRef } from "react";
import type { ChatRuns, PaneStatus } from "../../src/types.ts";
import { formatTokens } from "./work-groups.ts";

export function Composer({
  paneId,
  draft,
  status,
  runs,
  sending,
  actionBusy,
  sendError,
  embed,
  onChangeDraft,
  onSend,
  onInterrupt,
}: {
  paneId: string | null;
  draft: string;
  status: PaneStatus | null;
  runs?: ChatRuns;
  sending: boolean;
  actionBusy: boolean;
  sendError: string | null;
  embed: boolean;
  onChangeDraft: (next: string) => void;
  onSend: () => void;
  onInterrupt: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);

  // Auto-resize composer textarea comfortably between 1 and ~8 lines
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 192)}px`;
  }, [draft, paneId]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    const isIme = composingRef.current || native.isComposing || native.keyCode === 229 || e.key === "Process";
    if (e.key === "Enter" && !e.shiftKey && !isIme) {
      e.preventDefault();
      onSend();
    }
  };

  const isWorking = status === "working" || status === "blocked";
  const hasDraft = draft.trim().length > 0;

  // Build compact runs metadata pills (omit cleanly when unavailable)
  const metaItems: Array<{ key: string; label: string; tone?: "warn" | "plan" }> = [];
  if (runs?.model?.name) {
    const modelText = runs.effort ? `${runs.model.name} · ${runs.effort}` : runs.model.name;
    metaItems.push({ key: "model", label: modelText });
  } else if (runs?.effort) {
    metaItems.push({ key: "effort", label: runs.effort });
  }
  if (runs?.context && runs.context.window > 0) {
    const pct = Math.min(100, Math.round((runs.context.used / runs.context.window) * 100));
    metaItems.push({
      key: "context",
      label: `${formatTokens(runs.context.used)} / ${formatTokens(runs.context.window)} · ${pct}%`,
      ...(pct >= 80 ? { tone: "warn" as const } : {}),
    });
  }
  if (runs?.plans) {
    metaItems.push({ key: "plans", label: "Plan mode", tone: "plan" });
  }

  const showFooter = metaItems.length > 0 || !embed;

  return (
    <div className="composer-dock">
      <div className="composer-card">
        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          disabled={!paneId || sending}
          placeholder={
            paneId
              ? isWorking
                ? "Type to steer or queue next message…"
                : "Message agent…"
              : "Select a pane…"
          }
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onChange={(e) => onChangeDraft(e.target.value)}
          onKeyDown={handleKeyDown}
        />

        <div className="composer-actions">
          {isWorking && hasDraft && (
            <button
              type="button"
              className="circle-btn stop compact"
              disabled={actionBusy}
              aria-label="Stop agent"
              title="Stop agent (Ctrl-C)"
              onClick={onInterrupt}
            >
              <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <rect x="4" y="4" width="8" height="8" rx="1.5" />
              </svg>
            </button>
          )}

          {isWorking && !hasDraft ? (
            <button
              type="button"
              className="circle-btn stop"
              disabled={actionBusy}
              aria-label="Stop agent"
              title="Stop agent (Ctrl-C)"
              onClick={onInterrupt}
            >
              <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <rect x="4" y="4" width="8" height="8" rx="1.5" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              className="circle-btn send"
              disabled={!paneId || sending || !hasDraft}
              aria-label="Send message"
              title="Send message (Enter)"
              onClick={onSend}
            >
              <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 12.5V3.5M4.25 7.25 8 3.5l3.75 3.75"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
        </div>
      </div>

      {showFooter && (
        <div className="composer-footer">
          <div className="composer-meta">
            {metaItems.map((item) => (
              <span
                key={item.key}
                className={`composer-meta-badge${item.tone ? ` tone-${item.tone}` : ""}`}
              >
                {item.label}
              </span>
            ))}
          </div>
          {!embed && (
            <span className="composer-hint">Enter to send · Shift+Enter for newline</span>
          )}
        </div>
      )}

      {sendError && <div className="send-error">{sendError}</div>}
    </div>
  );
}
