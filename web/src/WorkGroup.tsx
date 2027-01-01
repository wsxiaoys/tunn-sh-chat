import { useEffect, useState } from "react";
import { Markdown } from "./Markdown.tsx";
import { ToolRow } from "./ToolRow.tsx";
import {
  formatDuration,
  shouldClampThinkingText,
  summarizeWorkGroup,
  type WorkItemEntry,
} from "./work-groups.ts";

function ThinkingStep({ text }: { text: string }) {
  const clampable = shouldClampThinkingText(text);
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="work-thinking">
      <div className={`work-thinking-content${clampable && !expanded ? " clamped" : ""}`}>
        <Markdown text={text} />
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

export function WorkGroup({
  entries,
  active,
}: {
  entries: readonly WorkItemEntry[];
  active: boolean;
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
        <span className={`work-chevron${open ? " open" : ""}`} aria-hidden="true">
          ▸
        </span>
        {active ? (
          <span className="work-spinner" aria-hidden="true" />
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
              return <ThinkingStep key={entry.id} text={entry.text} />;
            }
            if (entry.type === "tool") {
              return <ToolRow key={entry.id} entry={entry} compact />;
            }
            if (entry.type === "files" && entry.changed.length > 0) {
              return (
                <div key={entry.id} className="files-row compact">
                  <span>Modified:</span>
                  {entry.changed.map((file, idx) => (
                    <span key={idx} className="file-tag">
                      {file.split("/").pop() || file}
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
}
