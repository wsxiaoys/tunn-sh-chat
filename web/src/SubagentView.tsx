import { useCallback, useEffect, useId, useRef, useState } from "react";
import { prependOlderPage } from "../../src/chat-merge.ts";
import type { ChatResponse, ChatTask, PaneStatus } from "../../src/types.ts";
import { BackIcon, XIcon } from "./Icons.tsx";
import { TimelineList } from "./Timeline.tsx";
import { formatTokens } from "./work-groups.ts";

/**
 * Reconcile the live `task` prop (fed from parent SSE `chat.tasks`) with the
 * latest `data.task` returned by `/api/panes/:id/chat?helper=...`.
 *
 * Once the parent task transitions out of `"runs"`, reflect the terminal state
 * immediately even before the helper endpoint finishes its next poll cycle.
 */
export function resolveLiveSubagentTask(
  task: ChatTask,
  fetchedTask?: ChatTask,
): ChatTask {
  if (!fetchedTask) return task;
  if (task.state !== "runs" && fetchedTask.state === "runs") {
    return { ...fetchedTask, ...task };
  }
  return fetchedTask;
}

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
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [loadEarlierError, setLoadEarlierError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useRef<HTMLDivElement | null>(null);
  const backdropBlockedRef = useRef(false);
  const titleId = useId();

  const liveTask = resolveLiveSubagentTask(task, data?.task);
  const isRunning = liveTask.state === "runs";

  useEffect(() => {
    if (!embed) return;
    modalRef.current?.focus({ preventScroll: true });
  }, [embed]);

  useEffect(() => {
    if (!embed) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      e.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [embed, onBack]);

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
          setData((prev) => {
            if (!prev || prev.conversation !== json.conversation) return json;
            // Preserve any older entries already paginated above the newest page
            const freshIds = new Set(json.entries.map((e) => e.id));
            const olderKept = prev.entries.filter((e) => !freshIds.has(e.id));
            if (olderKept.length === 0) return json;
            return {
              ...json,
              before: prev.before,
              entries: [...olderKept, ...json.entries],
            };
          });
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

  const handleLoadEarlier = useCallback(() => {
    if (!data?.before || loadingEarlier) return;
    const beforeCursor = data.before;
    setLoadingEarlier(true);
    setLoadEarlierError(null);
    void (async () => {
      try {
        const res = await fetch(
          `/api/panes/${encodeURIComponent(paneId)}/chat?helper=${encodeURIComponent(task.id)}&before=${encodeURIComponent(beforeCursor)}`,
          { cache: "no-store" },
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          setLoadEarlierError(body.error ?? `Failed to load earlier (${res.status})`);
          setLoadingEarlier(false);
          return;
        }
        const older = (await res.json()) as ChatResponse;
        setData((prev) => (prev ? prependOlderPage(prev, older) : prev));
        setLoadingEarlier(false);
      } catch (err) {
        setLoadEarlierError(err instanceof Error ? err.message : "Failed to load earlier");
        setLoadingEarlier(false);
      }
    })();
  }, [data?.before, loadingEarlier, paneId, task.id]);

  const effectiveStatus: PaneStatus = isRunning
    ? "working"
    : liveTask.state === "failed"
      ? "error"
      : "done";

  const statusLabel = isRunning
    ? "Running"
    : liveTask.state === "failed"
      ? "Failed"
      : "Done";

  const modelName = data?.runs?.model?.name ?? liveTask.model ?? data?.task?.model;
  const tokensUsed = data?.runs?.context?.used ?? liveTask.tokens ?? data?.task?.tokens;
  const metaParts: string[] = [];
  if (modelName) metaParts.push(modelName);
  if (tokensUsed !== undefined && tokensUsed > 0) metaParts.push(`${formatTokens(tokensUsed)} tok`);

  const body = (
    <div className={embed ? "timeline subagent-modal-body" : "timeline"} ref={scrollRef}>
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
          paneId={paneId}
          conversation={data.conversation}
          helperId={task.id}
          cwd={data.pane.cwd}
          embed={embed}
          scrollContainerRef={scrollRef}
          hasMoreBefore={Boolean(data.before)}
          loadingEarlier={loadingEarlier}
          loadEarlierError={loadEarlierError}
          onLoadEarlier={handleLoadEarlier}
        />
      ) : (
        <div className="empty-state">
          <h2>No messages yet</h2>
          <p>This subagent has not recorded any entries yet.</p>
        </div>
      )}
    </div>
  );

  if (embed) {
    return (
      <div
        className="subagent-modal-backdrop"
        onPointerDown={(e) => {
          backdropBlockedRef.current = e.target !== e.currentTarget;
        }}
        onClick={(e) => {
          const blocked = backdropBlockedRef.current;
          backdropBlockedRef.current = false;
          if (!blocked && e.target === e.currentTarget) {
            onBack();
          }
        }}
      >
        <div
          ref={modalRef}
          className="subagent-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          data-task-state={liveTask.state}
          tabIndex={-1}
        >
          <div className="subagent-header subagent-modal-header">
            <div className="subagent-modal-title-wrap">
              <span
                className={`dot dot-${effectiveStatus}`}
                title={statusLabel}
                aria-label={statusLabel}
              />
              <div className="subagent-modal-heading">
                <span id={titleId} className="subagent-title" title={liveTask.title}>
                  {liveTask.title}
                </span>
                {metaParts.length > 0 && (
                  <span className="subagent-meta">{metaParts.join(" · ")}</span>
                )}
              </div>
            </div>
            <button
              type="button"
              className="subagent-close-btn"
              aria-label="Close subagent"
              title="Close"
              onClick={onBack}
            >
              <XIcon size={16} />
            </button>
          </div>

          {body}
        </div>
      </div>
    );
  }

  return (
    <div className="subagent-view" data-task-state={liveTask.state}>
      <div className="subagent-header">
        <button type="button" className="subagent-back-btn" onClick={onBack}>
          <BackIcon size={14} />
          <span>Back</span>
        </button>
        <div className="subagent-title-wrap">
          <span
            className={`dot dot-${effectiveStatus}`}
            title={statusLabel}
            aria-label={statusLabel}
          />
          <span className="subagent-title" title={liveTask.title}>
            {liveTask.title}
          </span>
          {metaParts.length > 0 && (
            <span className="subagent-meta">· {metaParts.join(" · ")}</span>
          )}
        </div>
        <span className="subagent-readonly">Read-only</span>
      </div>

      {body}
    </div>
  );
}
