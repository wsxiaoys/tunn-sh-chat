import { useEffect, useRef, useState } from "react";
import type { ChatResponse, ChatTask, PaneStatus } from "../../src/types.ts";
import { BackIcon } from "./Icons.tsx";
import { TimelineList } from "./Timeline.tsx";
import { formatTokens } from "./work-groups.ts";

export function SubagentView({
  paneId,
  task,
  embed = false,
  onBack,
}: {
  paneId: string;
  task: ChatTask;
  embed?: boolean;
  onBack: () => void;
}) {
  const [data, setData] = useState<ChatResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const liveTask = data?.task ?? task;
  const isRunning = liveTask.state === "runs";

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const res = await fetch(
          `/api/panes/${encodeURIComponent(paneId)}/chat?helper=${encodeURIComponent(task.id)}`,
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          if (!cancelled) {
            setError(body.error ?? `Unable to load subagent (${res.status})`);
            setLoading(false);
          }
          return;
        }
        const json = (await res.json()) as ChatResponse;
        if (!cancelled) {
          setData(json);
          setError(null);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load subagent");
          setLoading(false);
        }
      }
    };

    void load();
    if (!isRunning) {
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setInterval(() => void load(), 2_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [paneId, task.id, isRunning]);

  const effectiveStatus: PaneStatus = isRunning
    ? "working"
    : liveTask.state === "failed"
      ? "error"
      : "done";

  const modelName = data?.runs?.model?.name ?? liveTask.model;
  const tokensUsed = data?.runs?.context?.used ?? liveTask.tokens;
  const metaParts: string[] = [];
  if (modelName) metaParts.push(modelName);
  if (tokensUsed !== undefined && tokensUsed > 0) metaParts.push(`${formatTokens(tokensUsed)} tok`);

  return (
    <div className="subagent-view">
      <div className="subagent-header">
        <button type="button" className="subagent-back-btn" onClick={onBack}>
          <BackIcon size={14} />
          <span>Back</span>
        </button>
        <div className="subagent-title-wrap">
          <span className={`dot dot-${effectiveStatus}`} />
          <span className="subagent-title" title={liveTask.title}>
            {liveTask.title}
          </span>
          {metaParts.length > 0 && (
            <span className="subagent-meta">· {metaParts.join(" · ")}</span>
          )}
        </div>
        <span className="subagent-readonly">Read-only</span>
      </div>

      <div className="timeline" ref={scrollRef}>
        {loading ? (
          <div className="empty-state">
            <p>Loading subagent conversation…</p>
          </div>
        ) : error ? (
          <div className="empty-state">
            <h2>Subagent transcript unavailable</h2>
            <p>{error}</p>
          </div>
        ) : data && data.entries.length > 0 ? (
          <TimelineList
            entries={data.entries}
            status={effectiveStatus}
            paneId={`${paneId}:${task.id}`}
            cwd={data.pane.cwd}
            embed={embed}
            scrollContainerRef={scrollRef}
          />
        ) : (
          <div className="empty-state">
            <h2>No messages yet</h2>
            <p>This subagent has not recorded any entries yet.</p>
          </div>
        )}
      </div>
    </div>
  );
}
