import { Dialog } from "@base-ui/react/dialog";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { prependOlderPage } from "../../src/chat-merge.ts";
import type { ChatResponse, ChatTask, PaneStatus } from "../../src/types.ts";
import { isTaskRunning } from "./Going.tsx";
import { XIcon } from "./Icons.tsx";
import { LinkCwdProvider, useLinkCwd } from "./LinkedText.tsx";
import { TimelineList } from "./Timeline.tsx";
import { isDocumentHidden, type VisibilityDocumentLike } from "./visible-clock.ts";
import { formatTokens } from "./work-groups.ts";

/**
 * Reconcile the live `task` prop (fed from parent SSE `chat.tasks`) with the
 * latest `data.task` returned by `/api/panes/:id/chat?helper=...`.
 *
 * Once the parent task transitions out of an active state, reflect the terminal
 * state immediately even before the helper endpoint finishes its next poll cycle.
 */
export function resolveLiveSubagentTask(
  task: ChatTask,
  fetchedTask?: ChatTask,
): ChatTask {
  if (!fetchedTask) return task;
  if (!isTaskRunning(task) && isTaskRunning(fetchedTask)) {
    return { ...fetchedTask, ...task };
  }
  return fetchedTask;
}

export function shouldStopSubagentPolling(status: number): boolean {
  return status === 404 || status === 410;
}

export interface SubagentPollingOptions {
  paneId: string;
  taskId: string;
  isRunning: boolean;
  intervalMs?: number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  doc?: VisibilityDocumentLike | null;
  setIntervalImpl?: (fn: () => void, ms: number) => number;
  clearIntervalImpl?: (id: number) => void;
  onData: (json: ChatResponse) => void;
  onError: (message: string) => void;
}

export function startSubagentPolling({
  paneId,
  taskId,
  isRunning,
  intervalMs = 2_000,
  fetchImpl = (input, init) => fetch(input, init),
  doc = typeof document !== "undefined" ? document : null,
  setIntervalImpl = (fn, ms) => window.setInterval(fn, ms),
  clearIntervalImpl = (id) => window.clearInterval(id),
  onData,
  onError,
}: SubagentPollingOptions): () => void {
  let cancelled = false;
  let terminalNotFound = false;
  let timer: number | null = null;
  let activeController: AbortController | null = null;

  const stopPolling = () => {
    if (timer !== null) {
      clearIntervalImpl(timer);
      timer = null;
    }
  };

  const startPolling = () => {
    if (cancelled || terminalNotFound || !isRunning || timer !== null || isDocumentHidden(doc)) {
      return;
    }
    timer = setIntervalImpl(() => {
      if (isDocumentHidden(doc)) {
        stopPolling();
        return;
      }
      void load();
    }, intervalMs);
  };

  const load = async () => {
    if (cancelled || terminalNotFound || activeController) return;
    const controller = new AbortController();
    activeController = controller;
    try {
      const res = await fetchImpl(
        `/api/panes/${encodeURIComponent(paneId)}/chat?helper=${encodeURIComponent(taskId)}`,
        { signal: controller.signal },
      );
      if (cancelled || controller.signal.aborted) return;
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (cancelled || controller.signal.aborted) return;
        if (shouldStopSubagentPolling(res.status)) {
          terminalNotFound = true;
          stopPolling();
          doc?.removeEventListener("visibilitychange", onVisibilityChange);
        }
        onError(body.error ?? `Unable to load subagent (${res.status})`);
        return;
      }
      const json = (await res.json()) as ChatResponse;
      if (cancelled || controller.signal.aborted) return;
      onData(json);
    } catch (err) {
      if (cancelled || controller.signal.aborted) return;
      onError(err instanceof Error ? err.message : "Failed to load subagent");
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
    }
  };

  const onVisibilityChange = () => {
    if (cancelled || terminalNotFound) return;
    if (isDocumentHidden(doc)) {
      stopPolling();
    } else if (isRunning) {
      void load();
      startPolling();
    }
  };

  if (isRunning) {
    startPolling();
    doc?.addEventListener("visibilitychange", onVisibilityChange);
  }
  void load();

  return () => {
    cancelled = true;
    stopPolling();
    doc?.removeEventListener("visibilitychange", onVisibilityChange);
    activeController?.abort();
    activeController = null;
  };
}

export interface SubagentViewContentProps {
  paneId: string;
  task: ChatTask;
  data?: ChatResponse | null;
  loading?: boolean;
  error?: string | null;
  loadingEarlier?: boolean;
  loadEarlierError?: string | null;
  embed?: boolean;
  scrollRef?: RefObject<HTMLDivElement | null>;
  onLoadEarlier?: () => void;
  onBack: () => void;
  titleSlot?: ReactNode;
  closeButtonSlot?: ReactNode;
}

export function SubagentViewContent({
  paneId,
  task,
  data = null,
  loading = true,
  error = null,
  loadingEarlier = false,
  loadEarlierError = null,
  embed = false,
  scrollRef,
  onLoadEarlier = () => {},
  onBack,
  titleSlot,
  closeButtonSlot,
}: SubagentViewContentProps) {
  const parentCwd = useLinkCwd();
  const effectiveCwd = data?.pane?.cwd?.trim() || parentCwd;
  const liveTask = resolveLiveSubagentTask(task, data?.task);
  const isRunning = isTaskRunning(liveTask);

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

  return (
    <>
      <div className="subagent-header subagent-modal-header">
        <div className="subagent-modal-title-wrap">
          <span
            className={`dot dot-${effectiveStatus}`}
            title={statusLabel}
            aria-label={statusLabel}
          />
          <div className="subagent-modal-heading">
            {titleSlot ?? (
              <span className="subagent-title" title={liveTask.title}>
                {liveTask.title}
              </span>
            )}
            {metaParts.length > 0 && (
              <span className="subagent-meta">{metaParts.join(" · ")}</span>
            )}
          </div>
        </div>
        {closeButtonSlot ?? (
          <button
            type="button"
            className="subagent-close-btn"
            aria-label="Close subagent"
            title="Close (Esc)"
            onClick={onBack}
          >
            <XIcon size={16} />
          </button>
        )}
      </div>

      <LinkCwdProvider cwd={effectiveCwd}>
      <div className="timeline subagent-modal-body" ref={scrollRef}>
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
            cwd={effectiveCwd}
            embed={embed}
            scrollContainerRef={scrollRef}
            hasMoreBefore={Boolean(data.before)}
            loadingEarlier={loadingEarlier}
            loadEarlierError={loadEarlierError}
            onLoadEarlier={onLoadEarlier}
          />
        ) : (
          <div className="empty-state">
            <h2>No messages yet</h2>
            <p>This subagent has not recorded any entries yet.</p>
          </div>
        )}
      </div>
      </LinkCwdProvider>
    </>
  );
}

export function SubagentView({
  open = true,
  paneId,
  task,
  embed = false,
  onBack,
}: {
  open?: boolean;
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
  const loadEarlierAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const liveTask = resolveLiveSubagentTask(task, data?.task);
  const isRunning = isTaskRunning(liveTask);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadEarlierAbortRef.current?.abort();
      loadEarlierAbortRef.current = null;
      setLoadingEarlier(false);
    };
  }, [paneId, task.id]);

  useEffect(() => {
    return startSubagentPolling({
      paneId,
      taskId: task.id,
      isRunning,
      onData: (json) => {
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
      },
      onError: (message) => {
        setError(message);
        setLoading(false);
      },
    });
  }, [paneId, task.id, isRunning]);

  const handleLoadEarlier = useCallback(() => {
    if (!data?.before || loadingEarlier) return;
    const beforeCursor = data.before;
    loadEarlierAbortRef.current?.abort();
    const controller = new AbortController();
    loadEarlierAbortRef.current = controller;
    setLoadingEarlier(true);
    setLoadEarlierError(null);
    void (async () => {
      try {
        const res = await fetch(
          `/api/panes/${encodeURIComponent(paneId)}/chat?helper=${encodeURIComponent(task.id)}&before=${encodeURIComponent(beforeCursor)}`,
          { cache: "no-store", signal: controller.signal },
        );
        if (!mountedRef.current || controller.signal.aborted) return;
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          if (!mountedRef.current || controller.signal.aborted) return;
          setLoadEarlierError(body.error ?? `Failed to load earlier (${res.status})`);
          return;
        }
        const older = (await res.json()) as ChatResponse;
        if (!mountedRef.current || controller.signal.aborted) return;
        setData((prev) => (prev ? prependOlderPage(prev, older) : prev));
      } catch (err) {
        if (!mountedRef.current || controller.signal.aborted) return;
        setLoadEarlierError(err instanceof Error ? err.message : "Failed to load earlier");
      } finally {
        if (loadEarlierAbortRef.current === controller) {
          loadEarlierAbortRef.current = null;
          if (mountedRef.current) {
            setLoadingEarlier(false);
          }
        }
      }
    })();
  }, [data?.before, loadingEarlier, paneId, task.id]);

  return (
    <Dialog.Root
      open={open}
      modal
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onBack();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop
          className="subagent-modal-backdrop"
          data-embed={embed ? "true" : undefined}
        />
        <Dialog.Viewport
          className="subagent-modal-viewport"
          data-embed={embed ? "true" : undefined}
        >
          <Dialog.Popup
            ref={modalRef}
            className="subagent-modal"
            aria-modal="true"
            data-task-state={liveTask.state}
            data-embed={embed ? "true" : undefined}
            initialFocus={modalRef}
          >
            <SubagentViewContent
              paneId={paneId}
              task={task}
              data={data}
              loading={loading}
              error={error}
              loadingEarlier={loadingEarlier}
              loadEarlierError={loadEarlierError}
              embed={embed}
              scrollRef={scrollRef}
              onLoadEarlier={handleLoadEarlier}
              onBack={onBack}
              titleSlot={
                <Dialog.Title
                  render={<span />}
                  className="subagent-title"
                  title={liveTask.title}
                >
                  {liveTask.title}
                </Dialog.Title>
              }
              closeButtonSlot={
                <Dialog.Close
                  className="subagent-close-btn"
                  aria-label="Close subagent"
                  title="Close (Esc)"
                >
                  <XIcon size={16} />
                </Dialog.Close>
              }
            />
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
