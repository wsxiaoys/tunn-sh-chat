import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatEntry, PaneStatus } from "../../src/types.ts";
import { CheckIcon, CopyIcon, FileIcon, SpinnerIcon } from "./Icons.tsx";
import { Markdown } from "./Markdown.tsx";
import { NoteRow } from "./NoteRow.tsx";
import type { PendingMessage } from "./pending-messages.ts";
import { formatFullTimestamp, formatRelativeTime } from "./time-format.ts";
import { WorkGroup } from "./WorkGroup.tsx";
import {
  formatDisplayPath,
  formatDuration,
  groupTimelineEntries,
  shouldClampUserText,
  TIMELINE_WINDOW_SIZE,
  windowTimelineBlocks,
} from "./work-groups.ts";

export function MessageFooter({
  at,
  nowMs,
  copyText,
  align,
  copyTitle,
}: {
  at: number | null;
  nowMs: number;
  copyText: string;
  align: "left" | "right";
  copyTitle: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const relTime = at !== null ? formatRelativeTime(at, nowMs) : "";
  const fullTime = at !== null ? formatFullTimestamp(at) : "";

  const copyBtn = (
    <button
      type="button"
      className={`msg-copy-btn${copied ? " copied" : ""}`}
      aria-label={copied ? "Copied message" : "Copy message"}
      title={copied ? "Copied" : copyTitle}
      onClick={() => void handleCopy()}
    >
      {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
    </button>
  );

  const timeEl = relTime ? (
    <time
      className="msg-time"
      dateTime={fullTime ? new Date(at!).toISOString() : undefined}
      title={fullTime || undefined}
    >
      {relTime}
    </time>
  ) : null;

  return (
    <div className={`msg-footer msg-footer-${align}`}>
      {align === "right" ? (
        <>
          {copyBtn}
          {timeEl}
        </>
      ) : (
        <>
          {timeEl}
          {copyBtn}
        </>
      )}
    </div>
  );
}

function UserMessage({
  text,
  files,
  at,
  nowMs,
  cwd,
}: {
  text: string;
  files: readonly string[];
  at: number | null;
  nowMs: number;
  cwd?: string | null;
}) {
  const clampable = shouldClampUserText(text);
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="msg-user-row">
      <div className="msg-user-col">
        <div className="msg-user">
          <div className={`msg-user-text${clampable && !expanded ? " clamped" : ""}`}>{text}</div>
          {clampable && (
            <button
              type="button"
              className="user-clamp-toggle"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
          {files.length > 0 && (
            <div className="msg-user-files">
              {files.map((f, idx) => (
                <span key={idx} className="file-tag" title={f}>
                  {formatDisplayPath(f, cwd)}
                </span>
              ))}
            </div>
          )}
        </div>
        <MessageFooter
          at={at}
          nowMs={nowMs}
          copyText={text}
          align="right"
          copyTitle="Copy message"
        />
      </div>
    </div>
  );
}

function AssistantMessage({
  text,
  at,
  nowMs,
  embed = false,
}: {
  text: string;
  at: number | null;
  nowMs: number;
  embed?: boolean;
}) {
  return (
    <div className="msg-assistant">
      <Markdown text={text} embed={embed} />
      <MessageFooter
        at={at}
        nowMs={nowMs}
        copyText={text}
        align="left"
        copyTitle="Copy Markdown"
      />
    </div>
  );
}

function areEntriesEqual(a: ChatEntry, b: ChatEntry): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.type !== b.type || a.at !== b.at) return false;
  switch (a.type) {
    case "user": {
      const bu = b as Extract<ChatEntry, { type: "user" }>;
      if (a.text !== bu.text || a.files.length !== bu.files.length) return false;
      for (let i = 0; i < a.files.length; i++) {
        if (a.files[i] !== bu.files[i]) return false;
      }
      return true;
    }
    case "text": {
      const bt = b as Extract<ChatEntry, { type: "text" }>;
      return a.text === bt.text && a.update === bt.update && a.ends === bt.ends;
    }
    case "files": {
      const bf = b as Extract<ChatEntry, { type: "files" }>;
      if (a.changed.length !== bf.changed.length) return false;
      for (let i = 0; i < a.changed.length; i++) {
        if (a.changed[i] !== bf.changed[i]) return false;
      }
      return true;
    }
    case "note": {
      const bn = b as Extract<ChatEntry, { type: "note" }>;
      return (
        a.text === bn.text &&
        a.failed === bn.failed &&
        a.of === bn.of &&
        a.title === bn.title &&
        a.ended === bn.ended &&
        a.tokens?.before === bn.tokens?.before &&
        a.tokens?.after === bn.tokens?.after
      );
    }
    default:
      return false;
  }
}

const StandaloneEntry = React.memo(
  function StandaloneEntry({
    entry,
    cwd,
    embed = false,
    nowMs,
  }: {
    entry: ChatEntry;
    cwd?: string | null;
    embed?: boolean;
    nowMs: number;
    nowTick: number;
  }) {
    switch (entry.type) {
      case "user":
        return (
          <UserMessage
            text={entry.text}
            files={entry.files}
            at={entry.at}
            nowMs={nowMs}
            cwd={cwd}
          />
        );
      case "text":
        return <AssistantMessage text={entry.text} at={entry.at} nowMs={nowMs} embed={embed} />;
      case "files":
        if (entry.changed.length === 0) return null;
        return (
          <div className="files-row">
            <FileIcon size={13} className="files-row-icon" />
            <span className="files-row-label">Edited</span>
            {entry.changed.map((file, idx) => (
              <span key={idx} className="file-tag" title={file}>
                {formatDisplayPath(file, cwd)}
              </span>
            ))}
          </div>
        );
      case "note":
        return <NoteRow entry={entry} embed={embed} />;
      default:
        return null;
    }
  },
  (prev, next) =>
    prev.cwd === next.cwd &&
    prev.embed === next.embed &&
    prev.nowTick === next.nowTick &&
    areEntriesEqual(prev.entry, next.entry),
);

function PendingUserMessage({
  message,
  onRetry,
  onDismiss,
}: {
  message: PendingMessage;
  onRetry?: (id: string) => void;
  onDismiss?: (id: string) => void;
}) {
  return (
    <div className={`msg-user-row pending state-${message.state}`}>
      <div className="msg-user-pending-wrap">
        <div className={`msg-user pending-${message.state}`}>
          <div className="msg-user-text">{message.text}</div>
        </div>
        <div className="pending-meta" role="status" aria-live="polite">
          {message.state === "sending" && <span className="pending-status">Sending…</span>}
          {message.state === "queued" && <span className="pending-status sent">Sent</span>}
          {message.state === "failed" && (
            <>
              <span className="pending-error-text">
                {message.error || "Failed to send"}
              </span>
              {onRetry && (
                <button
                  type="button"
                  className="pending-action-btn"
                  onClick={() => onRetry(message.id)}
                >
                  Retry
                </button>
              )}
              {onDismiss && (
                <button
                  type="button"
                  className="pending-action-btn muted"
                  onClick={() => onDismiss(message.id)}
                >
                  Dismiss
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function WorkingIndicator({
  statusMsg,
  startedAt,
}: {
  statusMsg?: string;
  startedAt: number;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  const cleanMsg = statusMsg?.trim();
  const label =
    cleanMsg && !/^working\.{0,3}$/i.test(cleanMsg) ? cleanMsg : "Thinking…";
  const elapsedSec = Math.max(0, Math.round((nowMs - startedAt) / 1_000));

  return (
    <div className="working-row" role="status" aria-live="polite">
      <SpinnerIcon size={14} className="work-spinner-icon" />
      <span className="working-row-label">{label}</span>
      <span className="working-row-elapsed">{formatDuration(elapsedSec)}</span>
    </div>
  );
}

export function TimelineList({
  entries,
  status,
  statusMsg,
  paneId,
  cwd,
  embed = false,
  scrollContainerRef,
  pendingMessages = [],
  onRetryPending,
  onDismissPending,
}: {
  entries: readonly ChatEntry[];
  status: PaneStatus;
  statusMsg?: string;
  paneId?: string | null;
  cwd?: string | null;
  embed?: boolean;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  pendingMessages?: readonly PendingMessage[];
  onRetryPending?: (id: string) => void;
  onDismissPending?: (id: string) => void;
}) {
  const [visibleCount, setVisibleCount] = useState(TIMELINE_WINDOW_SIZE);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const scrollAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(null);
  const workingStartRef = useRef<number>(Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Reset window size when switching panes
  useEffect(() => {
    setVisibleCount(TIMELINE_WINDOW_SIZE);
    scrollAnchorRef.current = null;
  }, [paneId]);

  const blocks = useMemo(() => groupTimelineEntries(entries, status), [entries, status]);
  const { visible, hiddenCount } = useMemo(
    () => windowTimelineBlocks(blocks, visibleCount),
    [blocks, visibleCount],
  );

  // Preserve scroll position when revealing earlier blocks
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    scrollAnchorRef.current = null;
    const el = scrollContainerRef?.current;
    if (!el) return;
    const delta = el.scrollHeight - anchor.prevScrollHeight;
    if (delta > 0) {
      el.scrollTop = anchor.prevScrollTop + delta;
    }
  }, [visible.length, scrollContainerRef]);

  const handleShowEarlier = () => {
    const el = scrollContainerRef?.current;
    if (el) {
      scrollAnchorRef.current = {
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      };
    }
    setVisibleCount((prev) => prev + TIMELINE_WINDOW_SIZE);
  };

  const lastBlock = blocks.at(-1);
  const hasPending = pendingMessages.length > 0;
  const trailingActiveWork =
    !hasPending && lastBlock?.kind === "work" && lastBlock.active;
  const showWorkingRow = status === "working" && !trailingActiveWork;

  // Keep a stable working start timestamp while working stays active,
  // and reset immediately when switching panes so elapsed time never leaks across panes.
  const prevPaneIdRef = useRef<string | null | undefined>(paneId);
  const prevWorkingRef = useRef(false);
  if (prevPaneIdRef.current !== paneId) {
    prevPaneIdRef.current = paneId;
    prevWorkingRef.current = false;
    workingStartRef.current = Date.now();
  }
  if (showWorkingRow && !prevWorkingRef.current) {
    const latestPending = pendingMessages.at(-1);
    workingStartRef.current = latestPending?.sentAt ?? Date.now();
  }
  prevWorkingRef.current = showWorkingRow;

  const nowTick = Math.floor(nowMs / 30_000);

  return (
    <div className="timeline-inner">
      {hiddenCount > 0 && (
        <div className="show-earlier-wrap">
          <button
            type="button"
            className="show-earlier-btn"
            onClick={handleShowEarlier}
          >
            Show earlier messages ({hiddenCount} hidden)
          </button>
        </div>
      )}

      {visible.map((block) =>
        block.kind === "work" ? (
          <WorkGroup
            key={block.key}
            entries={block.entries}
            active={block.active}
            cwd={cwd}
            embed={embed}
          />
        ) : (
          <StandaloneEntry
            key={block.key}
            entry={block.entry}
            cwd={cwd}
            embed={embed}
            nowMs={nowMs}
            nowTick={nowTick}
          />
        ),
      )}

      {pendingMessages.map((msg) => (
        <PendingUserMessage
          key={msg.id}
          message={msg}
          onRetry={onRetryPending}
          onDismiss={onDismissPending}
        />
      ))}

      {showWorkingRow && (
        <WorkingIndicator
          statusMsg={statusMsg}
          startedAt={workingStartRef.current}
        />
      )}
    </div>
  );
}
