import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ChatRuns, PaneStatus, SlashCommand } from "../../src/types.ts";
import { ArrowUpIcon, StopIcon } from "./Icons.tsx";
import { extractSlashQuery, filterSlashCommands } from "./slash-commands.ts";
import { SlashMenu } from "./SlashMenu.tsx";
import { formatTokens } from "./work-groups.ts";

export function Composer({
  paneId,
  draft,
  status,
  runs,
  commands = [],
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
  commands?: readonly SlashCommand[];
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
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedDraft, setDismissedDraft] = useState<string | null>(null);

  const slashQuery = useMemo(() => extractSlashQuery(draft), [draft]);
  const slashMatches = useMemo(() => {
    if (slashQuery === null || dismissedDraft === draft) return [];
    return filterSlashCommands(commands, slashQuery);
  }, [commands, slashQuery, dismissedDraft, draft]);

  const menuOpen = slashQuery !== null && dismissedDraft !== draft && slashMatches.length > 0;
  const safeIndex =
    slashMatches.length > 0 ? Math.min(activeIndex, slashMatches.length - 1) : 0;

  // Reset active highlight when slash query or pane changes
  useEffect(() => {
    setActiveIndex(0);
  }, [slashQuery, paneId]);

  useEffect(() => {
    setDismissedDraft(null);
  }, [paneId]);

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

  const selectSlashCommand = (cmd: SlashCommand) => {
    const next = `/${cmd.name} `;
    setDismissedDraft(null);
    setActiveIndex(0);
    onChangeDraft(next);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta) {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(next.length, next.length);
      }
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    const isIme =
      composingRef.current || native.isComposing || native.keyCode === 229 || e.key === "Process";
    if (isIme) return;

    if (menuOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % slashMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((prev) => (prev - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedDraft(draft);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const chosen = slashMatches[safeIndex];
        if (chosen) selectSlashCommand(chosen);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const chosen = slashMatches[safeIndex];
        if (chosen && draft !== `/${chosen.name}`) {
          selectSlashCommand(chosen);
        } else {
          setDismissedDraft(draft);
          onSend();
        }
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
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
      <div className="composer-shell">
        {menuOpen && (
          <SlashMenu
            commands={slashMatches}
            activeIndex={safeIndex}
            onHover={setActiveIndex}
            onSelect={selectSlashCommand}
          />
        )}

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
            onChange={(e) => {
              setDismissedDraft(null);
              onChangeDraft(e.target.value);
            }}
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
      </div>

      {sendError && <div className="send-error">{sendError}</div>}
    </div>
  );
}
