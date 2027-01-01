import React, { useState } from "react";
import type { ChatEntry } from "../../src/types.ts";
import { CheckIcon, ChevronIcon, SpinnerIcon, ToolCategoryIcon, XIcon } from "./Icons.tsx";
import { formatToolSummary } from "./work-groups.ts";

type ToolEntry = Extract<ChatEntry, { type: "tool" }>;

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

function areToolPropsEqual(
  prev: { entry: ToolEntry; cwd?: string | null; compact?: boolean },
  next: { entry: ToolEntry; cwd?: string | null; compact?: boolean },
): boolean {
  if (prev.cwd !== next.cwd || prev.compact !== next.compact) return false;
  const a = prev.entry;
  const b = next.entry;
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.summary === b.summary &&
    a.ok === b.ok &&
    a.detail === b.detail &&
    a.tool_detail?.command === b.tool_detail?.command &&
    a.tool_detail?.path === b.tool_detail?.path &&
    a.tool_detail?.diff === b.tool_detail?.diff &&
    a.tool_detail?.args_preview === b.tool_detail?.args_preview &&
    a.tool_detail?.output === b.tool_detail?.output
  );
}

export const ToolRow = React.memo(function ToolRow({
  entry,
  cwd,
}: {
  entry: ToolEntry;
  cwd?: string | null;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const detail = entry.tool_detail;
  const expandable = Boolean(
    detail && (detail.diff || detail.output || detail.command || detail.args_preview),
  );

  const stateClass = entry.ok === true ? "ok" : entry.ok === false ? "fail" : "pending";
  const displaySummary =
    formatToolSummary(entry.summary, detail?.path, cwd) || detail?.command || "";

  return (
    <div className="tool-row">
      <button
        type="button"
        className="tool-head"
        disabled={!expandable}
        aria-expanded={open}
        onClick={() => expandable && setOpen((prev) => !prev)}
      >
        <ToolCategoryIcon name={entry.name} size={14} className="tool-cat-icon" />
        <span className="tool-name">{entry.name}</span>
        <span className="tool-summary" title={detail?.path || entry.summary || undefined}>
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
      {open && detail && (
        <div className="tool-body">
          {detail.command && <div className="tool-cmd">$ {detail.command}</div>}
          {detail.diff && <DiffBlock diff={detail.diff} />}
          {!detail.diff && detail.args_preview && (
            <pre className="tool-output">{detail.args_preview}</pre>
          )}
          {detail.output && <pre className="tool-output">{detail.output}</pre>}
        </div>
      )}
    </div>
  );
}, areToolPropsEqual);
