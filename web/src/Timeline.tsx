import { useMemo, useState } from "react";
import type { ChatEntry, PaneStatus } from "../../src/types.ts";
import { Markdown } from "./Markdown.tsx";
import { NoteRow } from "./NoteRow.tsx";
import { WorkGroup } from "./WorkGroup.tsx";
import { groupTimelineEntries, shouldClampUserText } from "./work-groups.ts";

function UserMessage({ text, files }: { text: string; files: readonly string[] }) {
  const clampable = shouldClampUserText(text);
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="msg-user-row">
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
              <span key={idx} className="file-tag">
                {f}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function StandaloneEntry({ entry }: { entry: ChatEntry }) {
  switch (entry.type) {
    case "user":
      return <UserMessage text={entry.text} files={entry.files} />;
    case "text":
      return (
        <div className="msg-assistant">
          <Markdown text={entry.text} />
        </div>
      );
    case "files":
      if (entry.changed.length === 0) return null;
      return (
        <div className="files-row">
          <span>Modified:</span>
          {entry.changed.map((file, idx) => (
            <span key={idx} className="file-tag">
              {file.split("/").pop() || file}
            </span>
          ))}
        </div>
      );
    case "note":
      return <NoteRow entry={entry} />;
    default:
      return null;
  }
}

export function TimelineList({
  entries,
  status,
}: {
  entries: readonly ChatEntry[];
  status: PaneStatus;
}) {
  const blocks = useMemo(() => groupTimelineEntries(entries, status), [entries, status]);

  return (
    <div className="timeline-inner">
      {blocks.map((block) =>
        block.kind === "work" ? (
          <WorkGroup key={block.key} entries={block.entries} active={block.active} />
        ) : (
          <StandaloneEntry key={block.key} entry={block.entry} />
        ),
      )}
    </div>
  );
}
