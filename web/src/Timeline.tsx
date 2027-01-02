import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatEntry, PaneStatus } from "../../src/types.ts";
import { copyText as copyToClipboard } from "./copy.ts";
import { EntryPictures } from "./EntryPictures.tsx";
import { areFilesEntriesEqual, FilesRow } from "./FilesRow.tsx";
import { CheckIcon, CopyIcon, FileIcon, SpinnerIcon } from "./Icons.tsx";
import { FilePathLink, LinkCwdProvider, LinkedText, useLinkCwd } from "./LinkedText.tsx";
import { Markdown } from "./Markdown.tsx";
import { Grows } from "./ovis/left-open.ts";
import { NoteRow } from "./NoteRow.tsx";
import type { PendingMessage } from "./pending-messages.ts";
import {
  applyPrependScrollAnchor,
  capturePrependScrollAnchor,
  type PrependScrollAnchor,
  type PrependScrollAnchorOutcome,
  type TimelineScrollAnchorState,
} from "./scroll-anchor.ts";
import { formatFullTimestamp, formatRelativeTime } from "./time-format.ts";
import { useVisibleClock } from "./visible-clock.ts";
import { syncCollapseScrollRestore, WorkGroup } from "./WorkGroup.tsx";
import {
  formatDisplayPath,
  formatDuration,
  groupTimelineEntries,
  shouldClampUserText,
  stabilizeWorkBlockKeys,
  TIMELINE_WINDOW_SIZE,
  windowTimelineBlocks,
} from "./work-groups.ts";

export function MessageFooter({
  at,
  nowMs,
  copyText,
  align,
  copyTitle,
  metaLabel,
}: {
  at: number | null;
  nowMs: number;
  copyText: string;
  align: "left" | "right";
  copyTitle: string;
  metaLabel?: string;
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
    const ok = await copyToClipboard(copyText);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1500);
  };

  const relTime = at !== null ? formatRelativeTime(at, nowMs) : "";
  const fullTime = at !== null ? formatFullTimestamp(at) : "";
  const hasCopyable = copyText.trim().length > 0;

  const copyBtn = hasCopyable ? (
    <button
      type="button"
      className={`msg-copy-btn${copied ? " copied" : ""}`}
      aria-label={copied ? "Copied message" : "Copy message"}
      title={copied ? "Copied" : copyTitle}
      onClick={() => void handleCopy()}
    >
      {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
    </button>
  ) : null;

  const timeEl = relTime ? (
    <time
      className="msg-time"
      dateTime={fullTime ? new Date(at!).toISOString() : undefined}
      title={fullTime || undefined}
    >
      {relTime}
    </time>
  ) : null;

  const metaEl = metaLabel ? (
    <span className="msg-meta-note">
      {relTime ? `· ${metaLabel}` : metaLabel}
    </span>
  ) : null;

  if (!copyBtn && !timeEl && !metaEl) return null;

  return (
    <div className={`msg-footer msg-footer-${align}`}>
      {align === "right" ? (
        <>
          {copyBtn}
          {metaEl}
          {timeEl}
        </>
      ) : (
        <>
          {timeEl}
          {metaEl}
          {copyBtn}
        </>
      )}
    </div>
  );
}

function UserMessage({
  id,
  text,
  files,
  pictures,
  at,
  nowMs,
  cwd,
  paneId,
  conversation,
  helperId,
  embed = false,
}: {
  id: string;
  text: string;
  files: readonly string[];
  pictures?: number;
  at: number | null;
  nowMs: number;
  cwd?: string | null;
  paneId?: string | null;
  conversation?: string | null;
  helperId?: string | null;
  embed?: boolean;
}) {
  const clampable = shouldClampUserText(text);
  const [expanded, setExpanded] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const prevExpandedRef = useRef(false);

  useEffect(() => {
    prevExpandedRef.current = syncCollapseScrollRestore(
      prevExpandedRef.current,
      expanded,
      rootRef.current,
    );
  }, [expanded]);

  return (
    <div className="msg-user-row" ref={rootRef}>
      <div className="msg-user-col">
        <div className="msg-user">
          {text.length > 0 && (
            <div className={`msg-user-text${clampable && !expanded ? " clamped" : ""}`}>
              <LinkedText text={text} embed={embed} />
            </div>
          )}
          {clampable && (
            <button
              type="button"
              className="user-clamp-toggle"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
          {pictures && pictures > 0 ? (
            <EntryPictures
              paneId={paneId}
              conversation={conversation}
              helperId={helperId}
              entryId={id}
              count={pictures}
              embed={embed}
            />
          ) : null}
          {files.length > 0 && (
            <div className="msg-user-files">
              {files.map((f, idx) => (
                <span key={idx} className="file-tag" title={f}>
                  <FilePathLink
                    rawPath={f}
                    cwd={cwd}
                    embed={embed}
                    className="file-tag-path"
                    title={f}
                  >
                    {formatDisplayPath(f, cwd)}
                  </FilePathLink>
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
  id,
  text,
  at,
  nowMs,
  hands,
  asks,
  pictures,
  paneId,
  conversation,
  helperId,
  embed = false,
}: {
  id: string;
  text: string;
  at: number | null;
  nowMs: number;
  hands?: true;
  asks?: true;
  pictures?: number;
  paneId?: string | null;
  conversation?: string | null;
  helperId?: string | null;
  embed?: boolean;
}) {
  return (
    <div className={`msg-assistant${hands ? " msg-hands" : ""}`}>
      {hands && (
        <div className="msg-eyebrow">
          <FileIcon size={12} className="msg-eyebrow-icon" />
          <span>Shared files</span>
        </div>
      )}
      {text.trim().length > 0 && <Markdown text={text} embed={embed} />}
      {pictures && pictures > 0 ? (
        <EntryPictures
          paneId={paneId}
          conversation={conversation}
          helperId={helperId}
          entryId={id}
          count={pictures}
          embed={embed}
        />
      ) : null}
      <MessageFooter
        at={at}
        nowMs={nowMs}
        copyText={text}
        align="left"
        copyTitle="Copy Markdown"
        metaLabel={asks ? "Waiting for reply" : undefined}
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
      if (
        a.text !== bu.text ||
        a.pictures !== bu.pictures ||
        a.files.length !== bu.files.length
      ) {
        return false;
      }
      for (let i = 0; i < a.files.length; i++) {
        if (a.files[i] !== bu.files[i]) return false;
      }
      return true;
    }
    case "text": {
      const bt = b as Extract<ChatEntry, { type: "text" }>;
      return (
        a.text === bt.text &&
        a.update === bt.update &&
        a.ends === bt.ends &&
        a.hands === bt.hands &&
        a.asks === bt.asks &&
        a.pictures === bt.pictures
      );
    }
    case "files": {
      const bf = b as Extract<ChatEntry, { type: "files" }>;
      return areFilesEntriesEqual(a, bf);
    }
    case "note": {
      const bn = b as Extract<ChatEntry, { type: "note" }>;
      return (
        a.text === bn.text &&
        a.failed === bn.failed &&
        a.of === bn.of &&
        a.title === bn.title &&
        a.ended === bn.ended &&
        a.limit?.opens === bn.limit?.opens &&
        Boolean(a.limit) === Boolean(bn.limit) &&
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
    paneId,
    conversation,
    helperId,
    embed = false,
    nowMs,
  }: {
    entry: ChatEntry;
    cwd?: string | null;
    paneId?: string | null;
    conversation?: string | null;
    helperId?: string | null;
    embed?: boolean;
    nowMs: number;
  }) {
    switch (entry.type) {
      case "user":
        return (
          <UserMessage
            id={entry.id}
            text={entry.text}
            files={entry.files}
            pictures={entry.pictures}
            at={entry.at}
            nowMs={nowMs}
            cwd={cwd}
            paneId={paneId}
            conversation={conversation}
            helperId={helperId}
            embed={embed}
          />
        );
      case "text":
        return (
          <AssistantMessage
            id={entry.id}
            text={entry.text}
            at={entry.at}
            nowMs={nowMs}
            hands={entry.hands}
            asks={entry.asks}
            pictures={entry.pictures}
            paneId={paneId}
            conversation={conversation}
            helperId={helperId}
            embed={embed}
          />
        );
      case "files":
        return <FilesRow entry={entry} cwd={cwd} embed={embed} />;
      case "note":
        return <NoteRow entry={entry} embed={embed} />;
      default:
        return null;
    }
  },
  (prev, next) =>
    prev.cwd === next.cwd &&
    prev.paneId === next.paneId &&
    prev.conversation === next.conversation &&
    prev.helperId === next.helperId &&
    prev.embed === next.embed &&
    prev.nowMs === next.nowMs &&
    areEntriesEqual(prev.entry, next.entry),
);

function PendingUserMessage({
  message,
  embed = false,
  isDraftConflict = false,
  onRetry,
  onDismiss,
}: {
  message: PendingMessage;
  embed?: boolean;
  isDraftConflict?: boolean;
  onRetry?: (id: string) => void;
  onDismiss?: (id: string) => void;
}) {
  const conflictOwned = isDraftConflict && message.state === "failed";
  const visualState = conflictOwned ? "conflict" : message.state;
  return (
    <div className={`msg-user-row pending state-${visualState}`}>
      <div className="msg-user-pending-wrap">
        <div className={`msg-user pending-${visualState}`}>
          <div className="msg-user-text">
            <LinkedText text={message.text} embed={embed} />
          </div>
        </div>
        <div className="pending-meta" role="status" aria-live="polite">
          {message.state === "sending" && <span className="pending-status">Sending…</span>}
          {message.state === "queued" && <span className="pending-status sent">Sent</span>}
          {conflictOwned && (
            <span className="pending-status">Waiting for terminal draft</span>
          )}
          {message.state === "failed" && !conflictOwned && (
            <>
              <span className="pending-error-text">
                {message.error || "Failed to send"}
              </span>
              {(onRetry || onDismiss) && (
                <span className="msg-pending-actions">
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
                </span>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export interface WorkingStartState {
  paneId: string | null | undefined;
  startedAt: number | null;
}

export function deriveWorkingStart(
  prev: WorkingStartState,
  paneId: string | null | undefined,
  showWorkingRow: boolean,
  latestPendingSentAt: number | null,
  nowMs: number,
): WorkingStartState {
  if (!showWorkingRow) {
    if (prev.paneId === paneId && prev.startedAt === null) return prev;
    return { paneId, startedAt: null };
  }
  if (prev.paneId === paneId && prev.startedAt !== null) {
    return prev;
  }
  return { paneId, startedAt: latestPendingSentAt ?? nowMs };
}

function WorkingIndicator({
  statusMsg,
  startedAt,
}: {
  statusMsg?: string;
  startedAt: number | null;
}) {
  const nowMs = useVisibleClock(1_000, true);

  const cleanMsg = statusMsg?.trim();
  const label =
    cleanMsg && !/^working\.{0,3}$/i.test(cleanMsg) ? cleanMsg : "Thinking…";
  const elapsedSec =
    startedAt === null ? 0 : Math.max(0, Math.round((nowMs - startedAt) / 1_000));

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
  conversation,
  helperId,
  cwd,
  embed = false,
  scrollContainerRef,
  scrollAnchorStateRef,
  onPrependAnchored,
  pendingMessages = [],
  draftConflictPendingId = null,
  onRetryPending,
  onDismissPending,
  hasMoreBefore = false,
  loadingEarlier = false,
  loadEarlierError = null,
  onLoadEarlier,
  streamingText = null,
  compacting = false,
  recap = null,
}: {
  entries: readonly ChatEntry[];
  status: PaneStatus;
  statusMsg?: string;
  paneId?: string | null;
  conversation?: string | null;
  helperId?: string | null;
  cwd?: string | null;
  embed?: boolean;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  scrollAnchorStateRef?: React.RefObject<TimelineScrollAnchorState>;
  onPrependAnchored?: (outcome: PrependScrollAnchorOutcome) => void;
  pendingMessages?: readonly PendingMessage[];
  draftConflictPendingId?: string | null;
  onRetryPending?: (id: string) => void;
  onDismissPending?: (id: string) => void;
  hasMoreBefore?: boolean;
  loadingEarlier?: boolean;
  loadEarlierError?: string | null;
  onLoadEarlier?: () => void;
  streamingText?: string | null;
  compacting?: boolean;
  recap?: string | null;
}) {
  const [visibleCount, setVisibleCount] = useState(TIMELINE_WINDOW_SIZE);
  const nowMs = useVisibleClock(30_000);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const workKeyMapRef = useRef<Map<string, string>>(new Map());
  const scrollAnchorRef = useRef<{
    metrics: PrependScrollAnchor;
    anchorEl: HTMLElement | null;
    prevRelTop: number | null;
  } | null>(null);
  const serverPrependAnchorRef = useRef<{
    firstEntryId: string | null;
    metrics: PrependScrollAnchor;
    anchorEl: HTMLElement | null;
    prevRelTop: number | null;
  } | null>(null);

  // Reset window size and key map when switching panes or conversations
  useEffect(() => {
    setVisibleCount(TIMELINE_WINDOW_SIZE);
    workKeyMapRef.current = new Map();
    scrollAnchorRef.current = null;
    serverPrependAnchorRef.current = null;
  }, [paneId, conversation, helperId]);

  const blocks = useMemo(
    () => stabilizeWorkBlockKeys(groupTimelineEntries(entries, status), workKeyMapRef.current),
    [entries, status],
  );
  const { visible, hiddenCount } = useMemo(
    () => windowTimelineBlocks(blocks, visibleCount),
    [blocks, visibleCount],
  );

  const captureAnchor = (el: HTMLDivElement) => {
    const metrics = capturePrependScrollAnchor(el);
    if (!metrics) return null;
    let anchorEl: HTMLElement | null = null;
    let prevRelTop: number | null = null;
    const inner = innerRef.current;
    if (inner && typeof el.getBoundingClientRect === "function") {
      const boxTop = el.getBoundingClientRect().top;
      for (const child of Array.from(inner.children)) {
        const htmlChild = child as HTMLElement;
        if (htmlChild.classList.contains("show-earlier-wrap")) continue;
        const rect = htmlChild.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > boxTop) {
          anchorEl = htmlChild;
          prevRelTop = rect.top - boxTop;
          break;
        }
      }
    }
    return { metrics, anchorEl, prevRelTop };
  };

  const restoreAnchor = (
    el: HTMLDivElement,
    captured: {
      metrics: PrependScrollAnchor;
      anchorEl: HTMLElement | null;
      prevRelTop: number | null;
    },
  ) => {
    let anchorShiftPx: number | null = null;
    if (
      captured.anchorEl?.isConnected &&
      captured.prevRelTop !== null &&
      typeof el.getBoundingClientRect === "function"
    ) {
      const rect = captured.anchorEl.getBoundingClientRect();
      if (rect.height > 0) {
        anchorShiftPx = rect.top - el.getBoundingClientRect().top - captured.prevRelTop;
      }
    }
    const outcome = applyPrependScrollAnchor(
      el,
      captured.metrics,
      scrollAnchorStateRef?.current,
      { anchorShiftPx },
    );
    if (outcome.applied) {
      onPrependAnchored?.(outcome);
    }
  };

  // Preserve scroll position when revealing earlier local blocks
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    if (!anchor) return;
    scrollAnchorRef.current = null;
    const el = scrollContainerRef?.current;
    if (!el) return;
    restoreAnchor(el, anchor);
  }, [visible.length, scrollContainerRef]);

  // Preserve scroll position when prepending an older server page
  const firstEntryId = entries[0]?.id ?? null;
  useLayoutEffect(() => {
    const anchor = serverPrependAnchorRef.current;
    if (!anchor) return;
    if (firstEntryId !== anchor.firstEntryId) {
      serverPrependAnchorRef.current = null;
      const el = scrollContainerRef?.current;
      if (!el) return;
      restoreAnchor(el, anchor);
    } else if (!loadingEarlier) {
      serverPrependAnchorRef.current = null;
    }
  }, [firstEntryId, entries.length, visible.length, loadingEarlier, scrollContainerRef]);

  const handleShowEarlier = () => {
    const el = scrollContainerRef?.current;
    if (el) {
      scrollAnchorRef.current = captureAnchor(el);
    }
    setVisibleCount((prev) => prev + TIMELINE_WINDOW_SIZE);
  };

  const handleLoadEarlierServer = () => {
    if (loadingEarlier || !onLoadEarlier) return;
    const el = scrollContainerRef?.current;
    if (el) {
      const captured = captureAnchor(el);
      if (captured) {
        serverPrependAnchorRef.current = {
          firstEntryId,
          ...captured,
        };
      }
    }
    setVisibleCount((prev) => Math.max(prev + TIMELINE_WINDOW_SIZE, blocks.length + TIMELINE_WINDOW_SIZE));
    onLoadEarlier();
  };

  const lastBlock = blocks.at(-1);
  const hasPending = pendingMessages.length > 0;
  const trailingActiveWork =
    !hasPending && lastBlock?.kind === "work" && lastBlock.active;
  const hasStreaming = Boolean(streamingText && streamingText.trim().length > 0);
  const showWorkingRow =
    status === "working" && !trailingActiveWork && !hasStreaming && !compacting;

  // Keep a stable working start timestamp while working stays active,
  // and reset immediately when switching panes so elapsed time never leaks across panes.
  const latestPendingSentAt = pendingMessages.at(-1)?.sentAt ?? null;
  const [workingStart, setWorkingStart] = useState<WorkingStartState>(() => ({
    paneId,
    startedAt: showWorkingRow ? (latestPendingSentAt ?? Date.now()) : null,
  }));

  useEffect(() => {
    setWorkingStart((prev) =>
      deriveWorkingStart(prev, paneId, showWorkingRow, latestPendingSentAt, Date.now()),
    );
  }, [paneId, showWorkingRow, latestPendingSentAt]);

  const activeWorkingStartedAt =
    workingStart.paneId === paneId && workingStart.startedAt !== null
      ? workingStart.startedAt
      : latestPendingSentAt;

  const cleanRecap = recap?.trim() || null;
  const lastEntry = entries.at(-1);
  const showLiveRecap =
    Boolean(cleanRecap) &&
    !(lastEntry?.type === "note" && lastEntry.of === "recap" && lastEntry.text.trim() === cleanRecap);

  const parentCwd = useLinkCwd();
  const effectiveCwd = cwd?.trim() || parentCwd;

  return (
    <LinkCwdProvider cwd={effectiveCwd}>
    <div className="timeline-inner" ref={innerRef}>
      {hiddenCount > 0 ? (
        <div className="show-earlier-wrap">
          <button
            type="button"
            className="show-earlier-btn"
            onClick={handleShowEarlier}
          >
            Show earlier messages ({hiddenCount} hidden)
          </button>
        </div>
      ) : hasMoreBefore && onLoadEarlier ? (
        <div className="show-earlier-wrap">
          <button
            type="button"
            className="show-earlier-btn"
            disabled={loadingEarlier}
            onClick={handleLoadEarlierServer}
          >
            {loadingEarlier ? (
              <>
                <SpinnerIcon size={12} className="work-spinner-icon" />
                <span>Loading earlier messages…</span>
              </>
            ) : loadEarlierError ? (
              <span>Retry loading earlier messages</span>
            ) : (
              <span>Load earlier messages</span>
            )}
          </button>
        </div>
      ) : null}

      {visible.map((block) => {
        const scopedKey = `${paneId ?? ""}:${conversation ?? ""}:${block.key}`;
        return block.kind === "work" ? (
          <WorkGroup
            key={scopedKey}
            entries={block.entries}
            active={block.active}
            cwd={effectiveCwd}
            paneId={paneId}
            conversation={conversation}
            helperId={helperId}
            embed={embed}
          />
        ) : (
          <StandaloneEntry
            key={scopedKey}
            entry={block.entry}
            cwd={effectiveCwd}
            paneId={paneId}
            conversation={conversation}
            helperId={helperId}
            embed={embed}
            nowMs={nowMs}
          />
        );
      })}

      {showLiveRecap && cleanRecap && (
        <div className="note-recap">
          <div className="note-meta-title">Recap</div>
          <Markdown text={cleanRecap} embed={embed} />
        </div>
      )}

      {pendingMessages.map((msg) => (
        <PendingUserMessage
          key={msg.id}
          message={msg}
          embed={embed}
          isDraftConflict={Boolean(draftConflictPendingId && msg.id === draftConflictPendingId)}
          onRetry={onRetryPending}
          onDismiss={onDismissPending}
        />
      ))}

      {hasStreaming && streamingText && (
        <div className="msg-assistant msg-streaming" aria-live="polite">
          <Grows.Provider value={true}>
            <Markdown text={streamingText} embed={embed} />
          </Grows.Provider>
          <div className="msg-streaming-foot">
            <span className="streaming-dot" aria-hidden="true" />
            <span>Writing…</span>
          </div>
        </div>
      )}

      {compacting && (
        <div className="working-row compacting-row" role="status" aria-live="polite">
          <SpinnerIcon size={14} className="work-spinner-icon" />
          <span className="working-row-label">Compacting conversation…</span>
        </div>
      )}

      {showWorkingRow && (
        <WorkingIndicator
          key={paneId ?? ""}
          statusMsg={statusMsg}
          startedAt={activeWorkingStartedAt}
        />
      )}
    </div>
    </LinkCwdProvider>
  );
}
