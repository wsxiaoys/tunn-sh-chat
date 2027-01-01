import React, { useEffect, useState } from "react";
import { ChevronIcon, FileIcon, SpinnerIcon } from "./Icons.tsx";
import { Markdown } from "./Markdown.tsx";
import { ToolRow } from "./ToolRow.tsx";
import {
  formatDisplayPath,
  formatDuration,
  shouldClampThinkingText,
  summarizeWorkGroup,
  type WorkItemEntry,
} from "./work-groups.ts";

function ThinkingStep({ text, embed = false }: { text: string; embed?: boolean }) {
  const clampable = shouldClampThinkingText(text);
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="work-thinking">
      <div className={`work-thinking-content${clampable && !expanded ? " clamped" : ""}`}>
        <Markdown text={text} embed={embed} />
      </div>
      {clampable && (
        <button
          type="button"
          className="clamp-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "Show less" : "Show full thought"}
        </button>
      )}
    </div>
  );
}

function areWorkEntriesEqual(
  a: readonly WorkItemEntry[],
  b: readonly WorkItemEntry[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x === y) continue;
    if (x.id !== y.id || x.type !== y.type || x.at !== y.at) return false;
    if (x.type === "thinking" && y.type === "thinking") {
      if (x.text !== y.text) return false;
    } else if (x.type === "tool" && y.type === "tool") {
      if (
        x.name !== y.name ||
        x.summary !== y.summary ||
        x.says !== y.says ||
        x.ok !== y.ok ||
        x.detail !== y.detail ||
        x.pictures !== y.pictures ||
        x.tool_detail?.command !== y.tool_detail?.command ||
        x.tool_detail?.args_preview !== y.tool_detail?.args_preview ||
        x.tool_detail?.output !== y.tool_detail?.output ||
        x.tool_detail?.diff !== y.tool_detail?.diff ||
        x.tool_detail?.path !== y.tool_detail?.path ||
        x.tool_detail?.goesOn !== y.tool_detail?.goesOn
      ) {
        return false;
      }
    } else if (x.type === "files" && y.type === "files") {
      if (x.changed.length !== y.changed.length) return false;
      for (let j = 0; j < x.changed.length; j++) {
        if (x.changed[j] !== y.changed[j]) return false;
      }
    }
  }
  return true;
}

export const WorkGroup = React.memo(
  function WorkGroup({
    entries,
    active,
    cwd,
    paneId,
    conversation,
    helperId,
    embed = false,
  }: {
    entries: readonly WorkItemEntry[];
    active: boolean;
    cwd?: string | null;
    paneId?: string | null;
    conversation?: string | null;
    helperId?: string | null;
    embed?: boolean;
  }) {
    const [open, setOpen] = useState(false);
    const [nowMs, setNowMs] = useState(() => Date.now());

    useEffect(() => {
      if (!active) return;
      setNowMs(Date.now());
      const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
      return () => window.clearInterval(timer);
    }, [active]);

    const summary = summarizeWorkGroup(entries, active, nowMs);

    return (
      <div className={`work-group${open ? " open" : ""}${active ? " active" : ""}`}>
        <button
          type="button"
          className="work-group-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronIcon open={open} size={13} />
          {active ? (
            <SpinnerIcon size={13} className="work-spinner-icon" />
          ) : summary.hasError ? (
            <span className="work-err-dot" aria-hidden="true" />
          ) : null}
          <span className="work-group-label">{summary.label}</span>
          {!open && summary.preview && (
            <span className="work-group-preview">{summary.preview}</span>
          )}
          {summary.durationSec !== null && (
            <span className="work-group-duration">{formatDuration(summary.durationSec)}</span>
          )}
        </button>

        {open && (
          <div className="work-group-body">
            {entries.map((entry) => {
              if (entry.type === "thinking") {
                return <ThinkingStep key={entry.id} text={entry.text} embed={embed} />;
              }
              if (entry.type === "tool") {
                return (
                  <ToolRow
                    key={entry.id}
                    entry={entry}
                    cwd={cwd}
                    paneId={paneId}
                    conversation={conversation}
                    helperId={helperId}
                    embed={embed}
                  />
                );
              }
              if (entry.type === "files" && entry.changed.length > 0) {
                return (
                  <div key={entry.id} className="files-row compact">
                    <FileIcon size={13} className="files-row-icon" />
                    <span className="files-row-label">Edited</span>
                    {entry.changed.map((file, idx) => (
                      <span key={idx} className="file-tag" title={file}>
                        {formatDisplayPath(file, cwd)}
                      </span>
                    ))}
                  </div>
                );
              }
              return null;
            })}
          </div>
        )}
      </div>
    );
  },
  (prev, next) =>
    prev.active === next.active &&
    prev.cwd === next.cwd &&
    prev.paneId === next.paneId &&
    prev.conversation === next.conversation &&
    prev.helperId === next.helperId &&
    prev.embed === next.embed &&
    areWorkEntriesEqual(prev.entries, next.entries),
);
