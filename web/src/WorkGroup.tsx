import React, { useEffect, useRef, useState } from "react";
import { areFilesEntriesEqual, FilesRow } from "./FilesRow.tsx";
import { ChevronIcon, SpinnerIcon } from "./Icons.tsx";
import { Markdown } from "./Markdown.tsx";
import { ToolRow } from "./ToolRow.tsx";
import { useVisibleClock } from "./visible-clock.ts";
import {
  formatDuration,
  shouldClampThinkingText,
  summarizeWorkGroup,
  type WorkItemEntry,
} from "./work-groups.ts";

export function syncCollapseScrollRestore(
  prevExpanded: boolean,
  expanded: boolean,
  el: Pick<HTMLElement, "scrollIntoView"> | null,
): boolean {
  if (prevExpanded && !expanded) {
    el?.scrollIntoView?.({ block: "nearest" });
  }
  return expanded;
}

function ThinkingStep({ text, embed = false }: { text: string; embed?: boolean }) {
  const clampable = shouldClampThinkingText(text);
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
    <div className="work-thinking" ref={rootRef}>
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
      if (!areFilesEntriesEqual(x, y)) return false;
    } else if (x.type === "text" && y.type === "text") {
      if (x.text !== y.text || x.update !== y.update || x.ends !== y.ends) {
        return false;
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
    const nowMs = useVisibleClock(1_000, active);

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
              if (entry.type === "text") {
                return (
                  <div key={entry.id} className="work-update">
                    <Markdown text={entry.text} embed={embed} />
                  </div>
                );
              }
              if (entry.type === "files") {
                return <FilesRow key={entry.id} entry={entry} cwd={cwd} embed={embed} compact />;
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
