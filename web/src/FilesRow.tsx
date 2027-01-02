import { useMemo, useState } from "react";
import type { ChatEntry } from "../../src/types.ts";
import { FileIcon } from "./Icons.tsx";
import { FilePathLink, useLinkCwd } from "./LinkedText.tsx";
import { formatDisplayPath } from "./work-groups.ts";

export type FilesEntry = Extract<ChatEntry, { type: "files" }>;

export const FILES_COLLAPSE_LIMIT = 6;

function areStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === 0 && (b?.length ?? 0) === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function areFilesEntriesEqual(a: FilesEntry, b: FilesEntry): boolean {
  if (a === b) return true;
  if (!areStringArraysEqual(a.changed, b.changed)) return false;
  if (!areStringArraysEqual(a.added, b.added)) return false;
  if (!areStringArraysEqual(a.deleted, b.deleted)) return false;
  if (a.lines === b.lines) return true;
  if (!a.lines || !b.lines) return false;
  if (a.lines.length !== b.lines.length) return false;
  for (let i = 0; i < a.lines.length; i++) {
    const la = a.lines[i] ?? null;
    const lb = b.lines[i] ?? null;
    if (la === lb) continue;
    if (!la || !lb) return false;
    if (la.added !== lb.added || la.removed !== lb.removed) return false;
  }
  return true;
}

export function FilesRow({
  entry,
  cwd,
  embed = false,
  compact = false,
}: {
  entry: FilesEntry;
  cwd?: string | null;
  embed?: boolean;
  compact?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const contextCwd = useLinkCwd();
  const effectiveCwd = cwd !== undefined ? cwd : contextCwd;

  const addedSet = useMemo(() => new Set(entry.added ?? []), [entry.added]);
  const deletedSet = useMemo(() => new Set(entry.deleted ?? []), [entry.deleted]);

  if (entry.changed.length === 0) return null;

  const totalCount = entry.changed.length;
  const label = totalCount === 1 ? "Edited" : `Edited ${totalCount} files`;

  let totalStats: { added: number; removed: number } | null = null;
  if (
    totalCount > 1 &&
    Array.isArray(entry.lines) &&
    entry.lines.length === totalCount &&
    entry.lines.every((item) => item !== null && item !== undefined)
  ) {
    let added = 0;
    let removed = 0;
    for (const item of entry.lines) {
      if (item) {
        added += item.added;
        removed += item.removed;
      }
    }
    if (added > 0 || removed > 0) {
      totalStats = { added, removed };
    }
  }

  const collapsible = totalCount > FILES_COLLAPSE_LIMIT;
  const visibleFiles =
    collapsible && !expanded
      ? entry.changed.slice(0, FILES_COLLAPSE_LIMIT)
      : entry.changed;
  const hiddenCount = totalCount - visibleFiles.length;

  return (
    <div className={`files-row${compact ? " compact" : ""}`}>
      <FileIcon size={13} className="files-row-icon" />
      <span className="files-row-label">{label}</span>
      {totalStats && (
        <span className="files-row-total">
          {totalStats.added > 0 && (
            <span className="file-stat-add">+{totalStats.added}</span>
          )}
          {totalStats.removed > 0 && (
            <span className="file-stat-del">-{totalStats.removed}</span>
          )}
        </span>
      )}
      {visibleFiles.map((file, idx) => {
        const isDeleted = deletedSet.has(file);
        const isAdded = !isDeleted && addedSet.has(file);
        const lineStat = entry.lines?.[idx] ?? null;
        const hasLineStat =
          lineStat !== null && (lineStat.added > 0 || lineStat.removed > 0);
        return (
          <span key={idx} className="file-tag" title={file}>
            {isAdded && (
              <span className="file-status file-status-add" aria-label="Added">
                A
              </span>
            )}
            {isDeleted && (
              <span className="file-status file-status-del" aria-label="Deleted">
                D
              </span>
            )}
            <FilePathLink
              rawPath={file}
              cwd={effectiveCwd}
              embed={embed}
              className="file-tag-path"
              title={file}
            >
              {formatDisplayPath(file, effectiveCwd)}
            </FilePathLink>
            {hasLineStat && (
              <span className="file-tag-stats">
                {lineStat.added > 0 && (
                  <span className="file-stat-add">+{lineStat.added}</span>
                )}
                {lineStat.removed > 0 && (
                  <span className="file-stat-del">-{lineStat.removed}</span>
                )}
              </span>
            )}
          </span>
        );
      })}
      {collapsible && (
        <button
          type="button"
          className="files-more-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "Show less" : `+${hiddenCount} more`}
        </button>
      )}
    </div>
  );
}
