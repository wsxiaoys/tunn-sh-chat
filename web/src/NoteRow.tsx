import { useState } from "react";
import type { ChatEntry } from "../../src/types.ts";
import { AlertIcon, CheckIcon, ChevronIcon, MessageIcon, MinusIcon, WarningIcon, XIcon } from "./Icons.tsx";
import { LinkedText } from "./LinkedText.tsx";
import { Markdown } from "./Markdown.tsx";
import { formatFullTimestamp } from "./time-format.ts";
import { extractThoughtPreview, formatTokens } from "./work-groups.ts";

type NoteEntry = Extract<ChatEntry, { type: "note" }>;

function formatResetTime(opensMs: number | null): { short: string; full: string } | null {
  if (opensMs === null || !Number.isFinite(opensMs)) return null;
  const date = new Date(opensMs);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const short = sameDay
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
  return { short, full: formatFullTimestamp(opensMs) };
}

function StopDivider({ text }: { text: string }) {
  const label = !text || /request interrupted by user/i.test(text) ? "Stopped here" : text;
  return (
    <div className="note-divider" role="separator">
      <span className="note-divider-line" />
      <span className="note-divider-label">{label}</span>
      <span className="note-divider-line" />
    </div>
  );
}

function SummaryNote({ entry, embed = false }: { entry: NoteEntry; embed?: boolean }) {
  const [open, setOpen] = useState(false);
  const hasBody = entry.text.trim().length > 0;
  const tokenText = entry.tokens
    ? `${formatTokens(entry.tokens.before)} → ${formatTokens(entry.tokens.after)}`
    : null;

  return (
    <div className="note-summary-wrap">
      <div className="note-divider">
        <span className="note-divider-line" />
        <div className="note-summary-pill">
          <span>Compacted</span>
          {tokenText && <span className="note-summary-tokens">· {tokenText}</span>}
          {hasBody && (
            <button
              type="button"
              className="note-summary-btn"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              · {open ? "Hide summary" : "Show summary"}
            </button>
          )}
        </div>
        <span className="note-divider-line" />
      </div>
      {open && hasBody && (
        <div className="note-collapsible-body">
          <Markdown text={entry.text} embed={embed} />
        </div>
      )}
    </div>
  );
}

function TaskNote({ entry, embed = false }: { entry: NoteEntry; embed?: boolean }) {
  const [open, setOpen] = useState(false);
  const hasBody = entry.text.trim().length > 0;
  const isFailed = entry.ended === "failed" || entry.failed === true;
  const isCancelled = entry.ended === "cancelled";
  const statusText = isFailed ? "Failed" : isCancelled ? "Cancelled" : "Done";
  const statusClass = isFailed ? "fail" : isCancelled ? "muted" : "ok";

  return (
    <div className="note-task-row">
      <button
        type="button"
        className="note-task-head"
        disabled={!hasBody}
        aria-expanded={open}
        onClick={() => hasBody && setOpen((v) => !v)}
      >
        <span className={`note-task-icon ${statusClass}`} aria-hidden="true">
          {isFailed ? (
            <XIcon size={13} />
          ) : isCancelled ? (
            <MinusIcon size={13} />
          ) : (
            <CheckIcon size={13} />
          )}
        </span>
        <span className="note-task-title">{entry.title || "Background task"}</span>
        <span className={`note-task-status ${statusClass}`}>{statusText}</span>
        {hasBody && <ChevronIcon open={open} size={12} />}
      </button>
      {open && hasBody && (
        <div className="note-task-body">
          <Markdown text={entry.text} embed={embed} />
        </div>
      )}
    </div>
  );
}

function LimitNote({ entry, embed = false }: { entry: NoteEntry; embed?: boolean }) {
  const reset = formatResetTime(entry.limit?.opens ?? null);
  const body = entry.text.trim();

  return (
    <div className="note-limit-card" role="status">
      <div className="note-limit-head">
        <AlertIcon size={14} className="note-limit-icon" />
        <span className="note-limit-title">{entry.title || "Usage limit reached"}</span>
        {reset && (
          <span className="note-limit-reset" title={reset.full || undefined}>
            · Resets {reset.short}
          </span>
        )}
      </div>
      {body && (
        <div className="note-limit-body">
          <LinkedText text={body} embed={embed} />
        </div>
      )}
    </div>
  );
}

function FailedNote({ entry, embed = false }: { entry: NoteEntry; embed?: boolean }) {
  const lines = entry.text.split(/\r?\n/);
  const expandable = lines.length > 3 || entry.text.length > 260;
  const [open, setOpen] = useState(false);
  const headline = entry.title || lines[0] || "Error";

  return (
    <div className="note-error-card" role="alert">
      <div className="note-error-head">
        <AlertIcon size={14} className="note-error-icon" />
        <span className="note-error-title">
          {expandable && !open ? headline : entry.title || "Error"}
        </span>
        {expandable && (
          <button
            type="button"
            className="note-error-toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "Hide details" : "Details"}
          </button>
        )}
      </div>
      {(!expandable || open) && (
        <div className="note-error-body">
          <LinkedText text={entry.text} embed={embed} />
        </div>
      )}
    </div>
  );
}

function CutNote({ entry, embed = false }: { entry: NoteEntry; embed?: boolean }) {
  const body = entry.text.trim();
  return (
    <div className="note-cut-row" role="status">
      <WarningIcon size={13} className="note-cut-icon" />
      <span className="note-cut-text">
        {body ? <LinkedText text={body} embed={embed} /> : "Session ended unexpectedly"}
      </span>
    </div>
  );
}

function SessionNote({ entry, embed = false }: { entry: NoteEntry; embed?: boolean }) {
  const [open, setOpen] = useState(false);
  const hasBody = entry.text.trim().length > 0;
  const sender = entry.title?.trim() || "";
  if (!hasBody && !sender) return null;
  const preview = hasBody ? extractThoughtPreview(entry.text, 100) : "";

  return (
    <div className={`note-session-row${open ? " open" : ""}`}>
      <button
        type="button"
        className="note-session-head"
        disabled={!hasBody}
        aria-expanded={open}
        onClick={() => hasBody && setOpen((v) => !v)}
      >
        <span className="note-session-icon" aria-hidden="true">
          <MessageIcon size={13} />
        </span>
        <span className="note-session-title">{sender || "Session message"}</span>
        {!open && preview && (
          <span className="note-session-preview">{preview}</span>
        )}
        {hasBody && <ChevronIcon open={open} size={12} />}
      </button>
      {open && hasBody && (
        <div className="note-session-body">
          <Markdown text={entry.text} embed={embed} />
        </div>
      )}
    </div>
  );
}

export function NoteRow({ entry, embed = false }: { entry: NoteEntry; embed?: boolean }) {
  if (entry.of === "stop") {
    return <StopDivider text={entry.text} />;
  }
  if (entry.of === "cut") {
    return <CutNote entry={entry} embed={embed} />;
  }
  if (entry.of === "summary") {
    return <SummaryNote entry={entry} embed={embed} />;
  }
  if (entry.of === "task") {
    return <TaskNote entry={entry} embed={embed} />;
  }
  if (entry.of === "session") {
    return <SessionNote entry={entry} embed={embed} />;
  }
  if (entry.limit) {
    return <LimitNote entry={entry} embed={embed} />;
  }
  if (entry.failed) {
    return <FailedNote entry={entry} embed={embed} />;
  }
  if (!entry.text.trim()) return null;

  if (entry.of === "recap") {
    return (
      <div className="note-recap">
        <div className="note-meta-title">{entry.title || "Recap"}</div>
        <Markdown text={entry.text} embed={embed} />
      </div>
    );
  }

  if (entry.of === "output") {
    return (
      <div className="note-output-card">
        {entry.title && <div className="note-meta-title">{entry.title}</div>}
        <pre className="note-output-pre">
          <LinkedText text={entry.text} embed={embed} />
        </pre>
      </div>
    );
  }

  return (
    <div className="note-row">
      {entry.title && <div className="note-meta-title">{entry.title}</div>}
      <Markdown text={entry.text} embed={embed} />
    </div>
  );
}
