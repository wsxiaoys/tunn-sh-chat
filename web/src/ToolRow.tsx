import { useState } from "react";
import type { ChatEntry } from "../../src/types.ts";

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

export function ToolRow({ entry, compact = false }: { entry: ToolEntry; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const detail = entry.tool_detail;
  const expandable = Boolean(
    detail && (detail.diff || detail.output || detail.command || detail.args_preview),
  );

  const stateClass = entry.ok === true ? "ok" : entry.ok === false ? "fail" : "pending";
  const stateGlyph = entry.ok === true ? "✓" : entry.ok === false ? "✕" : "⋯";

  return (
    <div className={`tool-card${compact ? " compact" : ""}`}>
      <button
        type="button"
        className="tool-head"
        disabled={!expandable}
        aria-expanded={open}
        onClick={() => expandable && setOpen((prev) => !prev)}
      >
        <span className={`tool-state ${stateClass}`}>{stateGlyph}</span>
        <span className="tool-name">{entry.name}</span>
        <span className="tool-summary">{entry.summary || detail?.path || detail?.command || ""}</span>
        {expandable && (
          <span className={`tool-chevron${open ? " open" : ""}`} aria-hidden="true">
            ▸
          </span>
        )}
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
