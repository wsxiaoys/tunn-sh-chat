import React, { useCallback, useEffect, useRef, useState } from "react";
import type { ChatEntry, ToolDetail } from "../../src/types.ts";
import { copyText } from "./copy.ts";
import { EntryPictures } from "./EntryPictures.tsx";
import {
  CheckIcon,
  ChevronIcon,
  CopyIcon,
  SpinnerIcon,
  ToolCategoryIcon,
  XIcon,
} from "./Icons.tsx";
import { FilePathLink, LinkedText } from "./LinkedText.tsx";
import { formatToolSummary } from "./work-groups.ts";

type ToolEntry = Extract<ChatEntry, { type: "tool" }>;

const DETAIL_REFRESH_MS = 1_500;

export function buildToolDetailUrl(
  paneId: string,
  entryId: string,
  conversation?: string | null,
  helperId?: string | null,
): string {
  const params = new URLSearchParams();
  if (conversation) params.set("conversation", conversation);
  if (helperId) params.set("helper", helperId);
  const qs = params.toString();
  return `/api/panes/${encodeURIComponent(paneId)}/chat/${encodeURIComponent(entryId)}${qs ? `?${qs}` : ""}`;
}

function hasDisplayableDetail(detail: ToolDetail | undefined): boolean {
  if (!detail) return false;
  return Boolean(detail.diff || detail.output || detail.command || detail.args_preview);
}

export function getCopyableToolDetailText(detail: ToolDetail | undefined): string | null {
  if (!detail) return null;
  const parts: string[] = [];
  if (detail.command) parts.push(detail.command);
  if (detail.diff) {
    parts.push(detail.diff);
  } else if (detail.args_preview) {
    parts.push(detail.args_preview);
  }
  if (detail.output) parts.push(detail.output);
  if (parts.length === 0) return null;
  return parts.join("\n\n");
}

function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split(/\r?\n/);
  return (
    <div className="diff-view">
      {lines.map((line, idx) => {
        const cls =
          line.startsWith("+") && !line.startsWith("+++")
            ? "diff-line add"
            : line.startsWith("-") && !line.startsWith("---")
              ? "diff-line del"
              : line.startsWith("@@")
                ? "diff-line hunk"
                : "diff-line ctx";
        return (
          <div key={idx} className={cls}>
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

interface ToolRowProps {
  entry: ToolEntry;
  cwd?: string | null;
  paneId?: string | null;
  conversation?: string | null;
  helperId?: string | null;
  embed?: boolean;
  compact?: boolean;
  defaultOpen?: boolean;
}

function areToolPropsEqual(prev: ToolRowProps, next: ToolRowProps): boolean {
  if (
    prev.cwd !== next.cwd ||
    prev.paneId !== next.paneId ||
    prev.conversation !== next.conversation ||
    prev.helperId !== next.helperId ||
    prev.embed !== next.embed ||
    prev.compact !== next.compact
  ) {
    return false;
  }
  const a = prev.entry;
  const b = next.entry;
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.summary === b.summary &&
    a.says === b.says &&
    a.ok === b.ok &&
    a.detail === b.detail &&
    a.pictures === b.pictures &&
    a.tool_detail?.command === b.tool_detail?.command &&
    a.tool_detail?.path === b.tool_detail?.path &&
    a.tool_detail?.diff === b.tool_detail?.diff &&
    a.tool_detail?.args_preview === b.tool_detail?.args_preview &&
    a.tool_detail?.output === b.tool_detail?.output &&
    a.tool_detail?.goesOn === b.tool_detail?.goesOn
  );
}

export const ToolRow = React.memo(function ToolRow({
  entry,
  cwd,
  paneId,
  conversation,
  helperId,
  embed = false,
  defaultOpen = false,
}: ToolRowProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [fetchedDetail, setFetchedDetail] = useState<ToolDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const fetchedRef = useRef(false);
  const prevOkRef = useRef<boolean | null>(entry.ok);

  // Reset cached lazy detail if pane/conversation/entry changes
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    fetchedRef.current = false;
    setFetchedDetail(null);
    setLoading(false);
    setLoadError(null);
    setCopied(false);
  }, [paneId, conversation, helperId, entry.id]);

  const detail = entry.tool_detail ?? fetchedDetail ?? undefined;
  const hasPictures = Boolean(entry.pictures && entry.pictures > 0);
  const canFetchLazy = Boolean(entry.detail && !entry.tool_detail && paneId);
  const expandable = Boolean(hasDisplayableDetail(detail) || canFetchLazy || hasPictures);

  const fetchDetail = useCallback(
    async (silent = false) => {
      if (!paneId || !entry.detail || entry.tool_detail) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const url = buildToolDetailUrl(paneId, entry.id, conversation, helperId);
        const res = await fetch(url, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (controller.signal.aborted) return;
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          if (!controller.signal.aborted) {
            setLoadError(err.error ?? `Failed to load details (${res.status})`);
            setLoading(false);
          }
          return;
        }
        const json = (await res.json()) as ToolDetail;
        if (!controller.signal.aborted) {
          fetchedRef.current = true;
          setFetchedDetail(json);
          setLoadError(null);
          setLoading(false);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!silent) {
          setLoadError(error instanceof Error ? error.message : "Failed to load details");
          setLoading(false);
        }
      }
    },
    [paneId, conversation, helperId, entry.id, entry.detail, entry.tool_detail],
  );

  // Lazy load on first expand, and re-fetch once when an open tool finishes (ok: null -> true/false)
  useEffect(() => {
    const okChanged = prevOkRef.current !== entry.ok;
    prevOkRef.current = entry.ok;

    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    if (!canFetchLazy) return;
    if (!fetchedRef.current) {
      void fetchDetail(false);
    } else if (okChanged) {
      void fetchDetail(true);
    }
  }, [open, canFetchLazy, entry.ok, fetchDetail]);

  // Periodically refresh while expanded and tool is still running (`goesOn` or `ok === null`)
  const shouldRefreshLive = open && canFetchLazy && (entry.ok === null || detail?.goesOn === true);
  useEffect(() => {
    if (!shouldRefreshLive) return;
    const timer = window.setInterval(() => {
      void fetchDetail(true);
    }, DETAIL_REFRESH_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [shouldRefreshLive, fetchDetail]);

  // Abort on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const stateClass = entry.ok === true ? "ok" : entry.ok === false ? "fail" : "pending";
  const displaySummary = entry.says
    ? entry.summary
    : formatToolSummary(entry.summary, detail?.path, cwd) || detail?.command || "";

  const showDetailContent = hasDisplayableDetail(detail);
  const copyableText = getCopyableToolDetailText(detail);

  const handleCopyDetail = async () => {
    if (!copyableText) return;
    const ok = await copyText(copyableText);
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1600);
  };

  return (
    <div className="tool-row">
      <button
        type="button"
        className="tool-head"
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        onClick={() => expandable && setOpen((prev) => !prev)}
      >
        <ToolCategoryIcon name={entry.name} size={14} className="tool-cat-icon" />
        <span className="tool-name">{entry.name}</span>
        <span
          className={`tool-summary${entry.says ? " says" : ""}`}
          title={detail?.path || entry.summary || undefined}
        >
          {displaySummary}
        </span>
        <span className="tool-right">
          <span className={`tool-state ${stateClass}`} aria-hidden="true">
            {entry.ok === true ? (
              <CheckIcon size={13} />
            ) : entry.ok === false ? (
              <XIcon size={13} />
            ) : (
              <SpinnerIcon size={13} />
            )}
          </span>
          {expandable && <ChevronIcon open={open} size={12} />}
        </span>
      </button>
      {open && (
        <div className="tool-body">
          {loading && !showDetailContent && (
            <div className="tool-loading">
              <SpinnerIcon size={12} className="work-spinner-icon" />
              <span>Loading details…</span>
            </div>
          )}
          {loadError && !showDetailContent && (
            <div className="tool-error-row">
              <span>{loadError}</span>
              <button
                type="button"
                className="tool-retry-btn"
                onClick={() => void fetchDetail(false)}
              >
                Retry
              </button>
            </div>
          )}
          {detail?.command ? (
            <div className="tool-body-top">
              <div className="tool-cmd">
                $ <LinkedText text={detail.command} embed={embed} />
              </div>
              {copyableText && (
                <button
                  type="button"
                  className={`copy-btn tool-copy-btn${copied ? " copied" : ""}`}
                  aria-label={copied ? "Copied tool details" : "Copy tool details"}
                  onClick={() => void handleCopyDetail()}
                >
                  {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                  <span>{copied ? "Copied" : "Copy"}</span>
                </button>
              )}
            </div>
          ) : copyableText ? (
            <div className="tool-body-top tool-body-top-end">
              {detail?.path && (
                <span className="tool-body-path" title={detail.path}>
                  <FilePathLink
                    rawPath={detail.path}
                    cwd={cwd}
                    embed={embed}
                    className="tool-body-path-link"
                    title={detail.path}
                  >
                    {formatToolSummary("", detail.path, cwd) || detail.path}
                  </FilePathLink>
                </span>
              )}
              <button
                type="button"
                className={`copy-btn tool-copy-btn${copied ? " copied" : ""}`}
                aria-label={copied ? "Copied tool details" : "Copy tool details"}
                onClick={() => void handleCopyDetail()}
              >
                {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
          ) : null}
          {detail?.diff && <DiffBlock diff={detail.diff} />}
          {!detail?.diff && detail?.args_preview && (
            <pre className="tool-output">
              <LinkedText text={detail.args_preview} embed={embed} />
            </pre>
          )}
          {detail?.output && (
            <pre className="tool-output">
              <LinkedText text={detail.output} embed={embed} />
            </pre>
          )}
          {detail?.goesOn && (
            <div className="tool-live-note">
              <SpinnerIcon size={11} className="work-spinner-icon" />
              <span>Output streaming…</span>
            </div>
          )}
          {!loading && !loadError && !showDetailContent && !hasPictures && !detail?.goesOn && (
            <div className="tool-empty-note">No additional output.</div>
          )}
          {hasPictures && (
            <EntryPictures
              paneId={paneId}
              conversation={conversation}
              helperId={helperId}
              entryId={entry.id}
              count={entry.pictures}
              embed={embed}
              compact
            />
          )}
        </div>
      )}
    </div>
  );
}, areToolPropsEqual);
