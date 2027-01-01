import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatResponse,
  ChatTask,
  PanesResponse,
  PaneSummary,
  PendingQuestion,
} from "../../src/types.ts";
import { Composer } from "./Composer.tsx";
import { ArrowDownIcon, MenuIcon, MoonIcon, SunIcon } from "./Icons.tsx";
import { formatPaneDisplay, paneStatusLabel } from "./pane-display.ts";
import { SubagentView } from "./SubagentView.tsx";
import { TasksStrip } from "./TasksStrip.tsx";
import { TimelineList } from "./Timeline.tsx";

type Theme = "dark" | "light";

const DRAFT_STORAGE_PREFIX = "tunn-chat-draft:";

function parseRoute(): { paneId: string | null; embed: boolean; themeParam: Theme | null } {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  const embed = params.get("embed") === "1" || params.get("embed") === "true";
  const rawTheme = params.get("theme");
  const themeParam: Theme | null =
    rawTheme === "dark" || rawTheme === "light" ? rawTheme : null;
  const match = /^\/pane\/([^/]+)$/.exec(path);
  let paneId: string | null = null;
  if (match?.[1]) {
    try {
      paneId = decodeURIComponent(match[1]);
    } catch {
      paneId = match[1];
    }
  }
  return { paneId, embed, themeParam };
}

function initialTheme(param: Theme | null): Theme {
  if (param) return param;
  const fromDom = document.documentElement.dataset.theme;
  if (fromDom === "dark" || fromDom === "light") return fromDom;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function readStoredDraft(paneId: string, memory: Map<string, string>): string {
  const fromMem = memory.get(paneId);
  if (fromMem !== undefined) return fromMem;
  try {
    const saved = sessionStorage.getItem(`${DRAFT_STORAGE_PREFIX}${paneId}`);
    if (saved) {
      memory.set(paneId, saved);
      return saved;
    }
  } catch {
    // sessionStorage unavailable
  }
  return "";
}

function writeStoredDraft(paneId: string, value: string, memory: Map<string, string>): void {
  if (value) {
    memory.set(paneId, value);
  } else {
    memory.delete(paneId);
  }
  try {
    if (value) {
      sessionStorage.setItem(`${DRAFT_STORAGE_PREFIX}${paneId}`, value);
    } else {
      sessionStorage.removeItem(`${DRAFT_STORAGE_PREFIX}${paneId}`);
    }
  } catch {
    // sessionStorage unavailable
  }
}

function QuestionBar({
  question,
  busy,
  onSelect,
}: {
  question: PendingQuestion;
  busy: boolean;
  onSelect: (optionId: string) => void;
}) {
  return (
    <div className="question-dock">
      <div className="question-card" role="region" aria-label="Pending approval">
        <div className="question-head">
          <span className="dot dot-working" />
          <span>{question.topic || "Approval required"}</span>
          {question.place && <span>({question.place})</span>}
        </div>
        {question.text && <div className="question-text">{question.text}</div>}
        {(question.command || question.about) && (
          <div className="question-cmd">{question.command || question.about}</div>
        )}
        {question.options.length > 0 && (
          <div className="question-actions">
            {question.options.map((opt, idx) => (
              <button
                key={opt.id}
                type="button"
                disabled={busy}
                className={`opt-btn${idx === 0 ? " primary" : ""}`}
                title={opt.detail ?? undefined}
                onClick={() => onSelect(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function App() {
  const [route, setRoute] = useState(parseRoute);
  const [theme, setTheme] = useState<Theme>(() => initialTheme(parseRoute().themeParam));
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [panesState, setPanesState] = useState<PanesResponse | null>(null);
  const [chat, setChat] = useState<ChatResponse | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);

  const draftsRef = useRef<Map<string, string>>(new Map());
  const [draft, setDraft] = useState(() =>
    route.paneId ? readStoredDraft(route.paneId, draftsRef.current) : "",
  );
  const [activeHelper, setActiveHelper] = useState<ChatTask | null>(null);
  const [sending, setSending] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const timelineRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const [showJump, setShowJump] = useState(false);

  // Apply theme to document
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    if (!route.themeParam) {
      try {
        localStorage.setItem("tunn-chat-theme", theme);
      } catch {
        // ignore
      }
    }
  }, [theme, route.themeParam]);

  // Listen to browser navigation
  useEffect(() => {
    const onPop = () => setRoute(parseRoute());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Restore draft & reset subagent view when switching panes
  useEffect(() => {
    setActiveHelper(null);
    setSendError(null);
    if (route.paneId) {
      setDraft(readStoredDraft(route.paneId, draftsRef.current));
    } else {
      setDraft("");
    }
  }, [route.paneId]);

  const handleDraftChange = useCallback(
    (next: string) => {
      setDraft(next);
      if (route.paneId) {
        writeStoredDraft(route.paneId, next, draftsRef.current);
      }
    },
    [route.paneId],
  );

  const navigatePane = useCallback((paneId: string) => {
    const nextUrl = `/pane/${encodeURIComponent(paneId)}${window.location.search}`;
    if (window.location.pathname !== `/pane/${encodeURIComponent(paneId)}`) {
      window.history.pushState(null, "", nextUrl);
    }
    setRoute(parseRoute());
    setDrawerOpen(false);
    setSendError(null);
  }, []);

  // Poll pane list (only outside embed mode)
  useEffect(() => {
    if (route.embed) return;
    let cancelled = false;

    const loadPanes = async () => {
      try {
        const res = await fetch("/api/panes");
        if (!res.ok) return;
        const data = (await res.json()) as PanesResponse;
        if (cancelled) return;
        setPanesState(data);
        if (!route.paneId && data.panes.length > 0) {
          const preferred = data.panes.find((p) => p.active) ?? data.panes[0]!;
          const nextUrl = `/pane/${encodeURIComponent(preferred.id)}${window.location.search}`;
          window.history.replaceState(null, "", nextUrl);
          setRoute(parseRoute());
        }
      } catch {
        // retry on next interval
      }
    };

    void loadPanes();
    const timer = window.setInterval(() => void loadPanes(), 4_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [route.embed, route.paneId]);

  // Subscribe to SSE for the active pane
  useEffect(() => {
    if (!route.paneId) {
      setChat(null);
      setChatError(null);
      return;
    }

    let closed = false;
    setChatError(null);
    stickRef.current = true;
    setShowJump(false);

    const sseUrl = `/api/panes/${encodeURIComponent(route.paneId)}/events`;
    const es = new EventSource(sseUrl);

    es.addEventListener("chat", (evt) => {
      if (closed) return;
      try {
        const data = JSON.parse((evt as MessageEvent).data) as ChatResponse;
        setChat(data);
        setChatError(null);
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener("error", (evt) => {
      if (closed) return;
      const msgEvt = evt as MessageEvent;
      if (typeof msgEvt.data === "string" && msgEvt.data) {
        try {
          const parsed = JSON.parse(msgEvt.data) as { error?: string };
          if (parsed.error) setChatError(parsed.error);
        } catch {
          // ignore
        }
      }
    });

    return () => {
      closed = true;
      es.close();
    };
  }, [route.paneId]);

  // Auto-stick scroll to bottom when near bottom
  useEffect(() => {
    if (activeHelper) return;
    const el = timelineRef.current;
    if (!el) return;
    if (stickRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeHelper, chat?.updated_at, chat?.entries.length, chat?.question?.text]);

  const handleScroll = () => {
    const el = timelineRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 80;
    stickRef.current = near;
    setShowJump(!near);
  };

  const jumpToBottom = () => {
    const el = timelineRef.current;
    if (!el) return;
    stickRef.current = true;
    setShowJump(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const handleSend = async () => {
    if (!route.paneId || sending) return;
    const text = draft.trim();
    if (!text) return;

    setSending(true);
    setSendError(null);
    try {
      const res = await fetch(`/api/panes/${encodeURIComponent(route.paneId)}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setSendError(err.error ?? `Failed to send (${res.status})`);
      } else {
        setDraft("");
        writeStoredDraft(route.paneId, "", draftsRef.current);
      }
    } catch (error) {
      setSendError(error instanceof Error ? error.message : "Failed to send");
    } finally {
      setSending(false);
    }
  };

  const handleAction = async (payload: { option_id?: string; interrupt?: boolean }) => {
    if (!route.paneId || actionBusy) return;
    setActionBusy(true);
    setSendError(null);
    try {
      const res = await fetch(`/api/panes/${encodeURIComponent(route.paneId)}/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setSendError(err.error ?? `Action failed (${res.status})`);
      }
    } catch (error) {
      setSendError(error instanceof Error ? error.message : "Action failed");
    } finally {
      setActionBusy(false);
    }
  };

  // Group panes by sanitized workspace label
  const groupedPanes = useMemo(() => {
    const groups = new Map<string, Array<{ pane: PaneSummary; display: ReturnType<typeof formatPaneDisplay> }>>();
    for (const pane of panesState?.panes ?? []) {
      const display = formatPaneDisplay(pane);
      const list = groups.get(display.workspaceLabel) ?? [];
      list.push({ pane, display });
      groups.set(display.workspaceLabel, list);
    }
    return [...groups.entries()];
  }, [panesState?.panes]);

  const activePane =
    chat?.pane ?? panesState?.panes.find((p) => p.id === route.paneId) ?? null;

  const activeDisplay = useMemo(
    () => (activePane ? formatPaneDisplay(activePane) : null),
    [activePane],
  );

  const currentHelperTask = activeHelper
    ? chat?.tasks?.find((t) => t.id === activeHelper.id) ?? activeHelper
    : null;

  const renderEmptyState = () => {
    if (chatError) {
      return (
        <div className="empty-state">
          <h2>Unable to load pane</h2>
          <p>{chatError}</p>
        </div>
      );
    }
    if (panesState && !panesState.sock_connected) {
      return (
        <div className="empty-state">
          <h2>Daemon socket offline</h2>
          <p>{panesState.error || "Start tunn.sh daemon to list active panes and chat transcripts."}</p>
        </div>
      );
    }
    if (!route.paneId) {
      return (
        <div className="empty-state">
          <h2>No pane selected</h2>
          <p>Select an active pane from the sidebar to view its conversation.</p>
        </div>
      );
    }
    if (!chat) {
      return (
        <div className="empty-state">
          <p>Loading conversation…</p>
        </div>
      );
    }
    if (chat.from === "none") {
      if (chat.reason === "no_agent") {
        return (
          <div className="empty-state">
            <h2>Plain terminal pane</h2>
            <p>
              No coding agent detected in this pane. Start Claude Code, Codex, or another supported
              agent to see a structured chat stream here.
            </p>
          </div>
        );
      }
      return (
        <div className="empty-state">
          <h2>No local transcript yet</h2>
          <p>
            {activePane?.agent?.name ?? "This agent"} has no matching local session transcript for{" "}
            <code>{activePane?.cwd_label || activePane?.cwd || "this folder"}</code> yet. Send a
            message below to start one.
          </p>
        </div>
      );
    }
    return (
      <div className="empty-state">
        <h2>Conversation is empty</h2>
        <p>Send a message below to continue.</p>
      </div>
    );
  };

  return (
    <div className={`shell${route.embed ? " embed" : ""}`}>
      {!route.embed && (
        <>
          <div
            className={`drawer-backdrop${drawerOpen ? " open" : ""}`}
            onClick={() => setDrawerOpen(false)}
          />
          <aside className={`sidebar${drawerOpen ? " open" : ""}`} aria-label="Panes">
            <div className="sidebar-header">
              <div className="brand">
                <span className="brand-mark" />
                <span>tunn-chat</span>
              </div>
              <span
                className={`muxer-label${panesState && !panesState.sock_connected ? " offline" : ""}`}
              >
                {panesState
                  ? panesState.sock_connected
                    ? panesState.muxer || "connected"
                    : "offline"
                  : "…"}
              </span>
            </div>

            <div className="sidebar-list">
              {panesState && !panesState.sock_connected ? (
                <div className="sidebar-empty">
                  Waiting for <code>daemon.sock</code>…
                </div>
              ) : groupedPanes.length === 0 ? (
                <div className="sidebar-empty">No open panes found.</div>
              ) : (
                groupedPanes.map(([groupName, items]) => (
                  <div key={groupName} className="group">
                    <div className="group-label">{groupName}</div>
                    {items.map(({ pane, display }) => {
                      const selected = pane.id === route.paneId;
                      return (
                        <button
                          key={pane.id}
                          type="button"
                          className={`pane-item${selected ? " selected" : ""}`}
                          onClick={() => navigatePane(pane.id)}
                        >
                          <span className={`dot dot-${pane.status}`} />
                          <div className="pane-item-body">
                            <span className="pane-item-title">{display.title}</span>
                            {display.sidebarSubtitle && (
                              <span className="pane-item-sub">{display.sidebarSubtitle}</span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </aside>
        </>
      )}

      <main className="main">
        {!route.embed && (
          <header className="topbar">
            <div className="topbar-left">
              <button
                type="button"
                className="icon-btn menu-btn"
                aria-label="Toggle pane list"
                onClick={() => setDrawerOpen((v) => !v)}
              >
                <MenuIcon size={16} />
              </button>
              <span className="topbar-title">{activeDisplay?.title ?? "tunn-chat"}</span>
              {activeDisplay && activeDisplay.headerMeta.length > 0 && (
                <span className="topbar-meta" title={activePane?.cwd || undefined}>
                  · {activeDisplay.headerMeta.join(" · ")}
                </span>
              )}
            </div>
            <div className="topbar-right">
              {activePane && (
                <div className="topbar-status">
                  <span className={`dot dot-${activePane.status}`} />
                  <span className="topbar-status-text">
                    {activePane.status_msg || paneStatusLabel(activePane.status)}
                  </span>
                </div>
              )}
              <button
                type="button"
                className="icon-btn"
                aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
                title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
                onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
              >
                {theme === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
              </button>
            </div>
          </header>
        )}

        {currentHelperTask && route.paneId ? (
          <SubagentView
            paneId={route.paneId}
            task={currentHelperTask}
            onBack={() => setActiveHelper(null)}
          />
        ) : (
          <>
            <div className="timeline-wrap">
              <div className="timeline" ref={timelineRef} onScroll={handleScroll}>
                {chat && chat.entries.length > 0 ? (
                  <TimelineList
                    entries={chat.entries}
                    status={activePane?.status ?? "idle"}
                  />
                ) : (
                  renderEmptyState()
                )}
              </div>
              {showJump && (
                <button type="button" className="jump-btn" onClick={jumpToBottom}>
                  <ArrowDownIcon size={13} />
                  <span>Jump to latest</span>
                </button>
              )}
            </div>

            {chat?.question && (
              <QuestionBar
                question={chat.question}
                busy={actionBusy}
                onSelect={(optionId) => void handleAction({ option_id: optionId })}
              />
            )}

            {chat?.tasks && chat.tasks.length > 0 && (
              <TasksStrip
                tasks={chat.tasks}
                onInspectHelper={(task) => setActiveHelper(task)}
              />
            )}

            <Composer
              paneId={route.paneId}
              draft={draft}
              status={activePane?.status ?? null}
              runs={chat?.runs}
              sending={sending}
              actionBusy={actionBusy}
              sendError={sendError}
              embed={route.embed}
              onChangeDraft={handleDraftChange}
              onSend={() => void handleSend()}
              onInterrupt={() => void handleAction({ interrupt: true })}
            />
          </>
        )}
      </main>
    </div>
  );
}
