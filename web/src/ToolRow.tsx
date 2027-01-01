import { useState } from "react";
import type { ChatEntry } from "../../src/types.ts";
import { CheckIcon, ChevronIcon, SpinnerIcon, ToolCategoryIcon, XIcon } from "./Icons.tsx";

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

export function ToolRow({ entry }: { entry: ToolEntry; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const detail = entry.tool_detail;
  const expandable = Boolean(
    detail && (detail.diff || detail.output || detail.command || detail.args_preview),
  );

  const stateClass = entry.ok === true ? "ok" : entry.ok === false ? "fail" : "pending";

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
        <span className="tool-summary">{entry.summary || detail?.path || detail?.command || ""}</span>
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
}
