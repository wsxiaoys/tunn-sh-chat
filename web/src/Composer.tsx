import React, { useEffect, useRef } from "react";
import type { ChatRuns, PaneStatus } from "../../src/types.ts";
import { ArrowUpIcon, StopIcon } from "./Icons.tsx";
import { formatTokens } from "./work-groups.ts";

export function Composer({
  paneId,
  draft,
  status,
  runs,
  sending,
  actionBusy,
  sendError,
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
  embed?: boolean;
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

  // Desktop-only auto-focus on pane switch (never pop soft keyboard on touch/mobile)
  useEffect(() => {
    if (!paneId) return;
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(pointer: fine) and (min-width: 769px)").matches
    ) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [paneId]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    const isIme =
      composingRef.current || native.isComposing || native.keyCode === 229 || e.key === "Process";
    if (e.key === "Enter" && !e.shiftKey && !isIme) {
      e.preventDefault();
      onSend();
    }
  };

  const isWorking = status === "working" || status === "blocked";
  const hasDraft = draft.trim().length > 0;

  // Build borderless inline metadata parts inside the card bottom row
  const textParts: string[] = [];
  if (runs?.model?.name) {
    textParts.push(runs.model.name);
  }
  if (runs?.effort) {
    textParts.push(runs.effort);
  }

  let contextLabel: string | null = null;
  let contextWarn = false;
  if (runs?.context && runs.context.window > 0) {
    const pct = Math.min(100, Math.round((runs.context.used / runs.context.window) * 100));
    contextLabel = `${formatTokens(runs.context.used)}/${formatTokens(runs.context.window)} (${pct}%)`;
    contextWarn = pct >= 80;
  }

  const metaLead = textParts.join(" · ");

  return (
    <div className="composer-dock">
      <div className="composer-card">
        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          disabled={!paneId}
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

        <div className="composer-bar">
          <div className="composer-meta-inline">
            {(metaLead || contextLabel) && (
              <span className="composer-meta-text">
                {metaLead}
                {metaLead && contextLabel ? " · " : ""}
                {contextLabel && (
                  <span className={contextWarn ? "composer-meta-warn" : undefined}>
                    {contextLabel}
                  </span>
                )}
              </span>
            )}
            {runs?.plans && <span className="composer-plan-tag">Plan</span>}
          </div>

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
                <StopIcon size={11} />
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
                <StopIcon size={12} />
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
                <ArrowUpIcon size={15} />
              </button>
            )}
          </div>
        </div>
      </div>

      {sendError && <div className="send-error">{sendError}</div>}
    </div>
  );
}
