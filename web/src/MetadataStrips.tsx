import { useState } from "react";
import type { ChatGoal, ChatGoalState, ChatPage } from "../../src/types.ts";
import { ChevronIcon, GlobeIcon } from "./Icons.tsx";
import { LinkedText } from "./LinkedText.tsx";
import { formatRelativeTime } from "./time-format.ts";

function goalStateLabel(state: ChatGoalState): string | null {
  switch (state) {
    case "active":
      return null;
    case "paused":
      return "Paused";
    case "blocked":
      return "Blocked";
    case "limited":
      return "Limited";
    case "done":
      return "Done";
    case "unknown":
      return null;
  }
}

function goalDotClass(state: ChatGoalState): string {
  switch (state) {
    case "active":
      return "dot-working";
    case "blocked":
      return "dot-blocked";
    case "limited":
      return "dot-working";
    case "done":
      return "dot-done";
    case "paused":
    case "unknown":
    default:
      return "dot-idle";
  }
}

export function GoalStrip({
  goal,
  embed = false,
  defaultOpen = false,
}: {
  goal: ChatGoal;
  embed?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const text = goal.text.trim();
  if (!text) return null;

  const stateLabel = goalStateLabel(goal.state);
  const expandable = text.length > 32 || text.includes("\n");

  return (
    <div className="meta-dock">
      <div className={`meta-strip goal-strip${open ? " open" : ""}`}>
        <button
          type="button"
          className="meta-strip-toggle"
          disabled={!expandable}
          aria-expanded={expandable ? open : undefined}
          onClick={() => expandable && setOpen((v) => !v)}
        >
          <span className={`dot ${goalDotClass(goal.state)}`} aria-hidden="true" />
          <span className="meta-strip-label">Goal</span>
          {stateLabel && <span className="meta-strip-state">· {stateLabel}</span>}
          {!open && <span className="meta-strip-preview">· {text}</span>}
          {expandable && (
            <span className="meta-strip-right">
              <ChevronIcon open={open} size={13} />
            </span>
          )}
        </button>
        {open && (
          <div className="goal-strip-body">
            <LinkedText text={text} embed={embed} />
          </div>
        )}
      </div>
    </div>
  );
}

function formatPageDisplayUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return rawUrl;
  }
}

export function PagesStrip({
  pages,
  embed = false,
}: {
  pages: readonly ChatPage[];
  embed?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (pages.length === 0) return null;

  const first = pages[0]!;
  const firstTitle = first.title?.trim() || formatPageDisplayUrl(first.url);
  const countLabel = pages.length === 1 ? "1 page" : `${pages.length} pages`;
  const nowMs = Date.now();

  return (
    <div className="meta-dock">
      <div className={`meta-strip pages-strip${open ? " open" : ""}`}>
        <button
          type="button"
          className="meta-strip-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <GlobeIcon size={14} className="meta-strip-icon" />
          <span className="meta-strip-label">{countLabel}</span>
          {!open && <span className="meta-strip-preview">· {firstTitle}</span>}
          <span className="meta-strip-right">
            <ChevronIcon open={open} size={13} />
          </span>
        </button>
        {open && (
          <div className="pages-list" role="list">
            {pages.map((page, idx) => {
              const title = page.title?.trim() || formatPageDisplayUrl(page.url);
              const rel = page.at !== null ? formatRelativeTime(page.at, nowMs) : "";
              return (
                <a
                  key={`${page.url}-${idx}`}
                  role="listitem"
                  className="page-item"
                  href={page.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={page.url}
                  onClick={
                    embed
                      ? (e) => {
                          // Allow native navigation/external open cleanly
                          e.stopPropagation();
                        }
                      : undefined
                  }
                >
                  <GlobeIcon size={13} className="page-item-icon" />
                  <span className="page-item-title">{title}</span>
                  {rel && <span className="page-item-time">{rel}</span>}
                </a>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
