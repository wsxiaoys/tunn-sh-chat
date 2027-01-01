import { ArrowDownIcon, RefreshIcon, SpinnerIcon } from "./Icons.tsx";
import type { RefreshPillModel } from "./refresh-pill.ts";

export interface TimelineFloatBarProps {
  refreshPill: RefreshPillModel | null;
  refreshing: boolean;
  onRefresh: () => void;
  showJump: boolean;
  hasNewOutput: boolean;
  onJumpToBottom: () => void;
}

export function TimelineFloatBar({
  refreshPill,
  refreshing,
  onRefresh,
  showJump,
  hasNewOutput,
  onJumpToBottom,
}: TimelineFloatBarProps) {
  if (!refreshPill && !showJump) return null;

  return (
    <div className="timeline-float-bar" aria-live="polite">
      {refreshPill && (
        <button
          type="button"
          className={`refresh-pill${refreshPill.isError ? " is-error" : ""}${
            refreshPill.kind === "refreshing" ? " is-refreshing" : ""
          }`}
          aria-label={refreshPill.ariaLabel}
          title={refreshPill.title}
          disabled={refreshing}
          onClick={onRefresh}
        >
          {refreshPill.kind === "refreshing" ? (
            <SpinnerIcon size={13} className="refresh-pill-icon is-spinning" />
          ) : (
            <RefreshIcon
              size={14}
              className={`refresh-pill-icon${refreshPill.isError ? " is-error" : ""}`}
            />
          )}
          <span className="refresh-pill-status">{refreshPill.statusText}</span>
          {refreshPill.actionText && (
            <>
              <span className="refresh-pill-sep" aria-hidden="true">
                ·
              </span>
              <span className="refresh-pill-action">{refreshPill.actionText}</span>
            </>
          )}
        </button>
      )}
      {showJump && (
        <button
          type="button"
          className={`jump-btn${hasNewOutput ? " has-new" : ""}`}
          aria-label={hasNewOutput ? "Jump to new output" : "Jump to latest"}
          onClick={onJumpToBottom}
        >
          {hasNewOutput && <span className="jump-pulse-dot" aria-hidden="true" />}
          <ArrowDownIcon size={14} />
          {hasNewOutput && <span>New output</span>}
        </button>
      )}
    </div>
  );
}
