import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatEntry,
  ChatResponse,
  PanesResponse,
  PaneStatus,
  PaneSummary,
  PendingQuestion,
} from "../../src/types.ts";
import { Markdown } from "./Markdown.tsx";
import { ToolRow } from "./ToolRow.tsx";

type Theme = "dark" | "light";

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

function shortAgentLabel(name: string): string {
  if (name === "Claude Code") return "Claude";
  return name;
}

function statusLabel(status: PaneStatus): string {
  switch (status) {
    case "working":
      return "Working";
    case "blocked":
      return "Waiting";
    case "error":
      return "Error";
    case "done":
      return "Done";
    case "idle":
      return "Idle";
  }
}

function ThinkingRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking-row">
      <button type="button" className="thinking-toggle" onClick={() => setOpen((v) => !v)}>
        {open ? "▾" : "▸"} Thought
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

function EntryItem({ entry }: { entry: ChatEntry }) {
  switch (entry.type) {
    case "user":
      return (
        <div className="msg-user-row">
          <div className="msg-user">
            {entry.text}
            {entry.files.length > 0 && (
              <div className="msg-user-files">
                {entry.files.map((f, idx) => (
                  <span key={idx} className="file-tag">
                    {f}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    case "text":
      return (
        <div className="msg-assistant">
          <Markdown text={entry.text} />
        </div>
      );
    case "thinking":
      return <ThinkingRow text={entry.text} />;
    case "tool":
      return <ToolRow entry={entry} />;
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
      if (!entry.text) return null;
      return (
        <div className={`note-row${entry.failed ? " failed" : ""}`}>
          {entry.title ? `${entry.title}: ` : ""}
          {entry.text}
        </div>
      );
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
          <span className="dot dot-blocked" />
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

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const timelineRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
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
        // Auto-select first active pane when landing on `/`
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
    const el = timelineRef.current;
    if (!el) return;
    if (stickRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chat?.updated_at, chat?.entries.length, chat?.question?.text]);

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

  // Auto-resize composer textarea
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
  }, [draft]);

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

  const handleComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  };

  // Group panes by workspace_label || cwd_label || "Default"
  const groupedPanes = useMemo(() => {
    const groups = new Map<string, PaneSummary[]>();
    for (const pane of panesState?.panes ?? []) {
      const label = pane.workspace_label || pane.cwd_label || "Default";
      const list = groups.get(label) ?? [];
      list.push(pane);
      groups.set(label, list);
    }
    return [...groups.entries()];
  }, [panesState?.panes]);

  const activePane =
    chat?.pane ?? panesState?.panes.find((p) => p.id === route.paneId) ?? null;

  const canInterrupt =
    activePane?.status === "working" || activePane?.status === "blocked";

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
                className={`muxer-badge${panesState && !panesState.sock_connected ? " offline" : ""}`}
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
                groupedPanes.map(([groupName, panes]) => (
                  <div key={groupName} className="group">
                    <div className="group-label">{groupName}</div>
                    {panes.map((pane) => {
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
                            <div className="pane-item-top">
                              <span className="pane-item-title">{pane.title}</span>
                              {pane.agent && (
                                <span className="agent-chip">
                                  {shortAgentLabel(pane.agent.name)}
                                </span>
                              )}
                            </div>
                            {pane.cwd_label && (
                              <span className="pane-item-sub">{pane.cwd_label}</span>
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
                ☰
              </button>
              <span className="topbar-title">{activePane?.title ?? "tunn-chat"}</span>
              {activePane?.agent && (
                <span className="agent-chip">{activePane.agent.name}</span>
              )}
              {activePane?.cwd_label && (
                <span className="topbar-cwd" title={activePane.cwd}>
                  {activePane.cwd_label}
                </span>
              )}
              {chat?.runs?.model?.name && (
                <span className="topbar-model">{chat.runs.model.name}</span>
              )}
            </div>
            <div className="topbar-right">
              {activePane && (
                <div className="status-pill">
                  <span className={`dot dot-${activePane.status}`} />
                  <span className="status-pill-text">
                    {activePane.status_msg || statusLabel(activePane.status)}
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
                {theme === "dark" ? "☀" : "☾"}
              </button>
            </div>
          </header>
        )}

        <div className="timeline-wrap">
          <div className="timeline" ref={timelineRef} onScroll={handleScroll}>
            {chat && chat.entries.length > 0 ? (
              <div className="timeline-inner">
                {chat.entries.map((entry) => (
                  <EntryItem key={entry.id} entry={entry} />
                ))}
              </div>
            ) : (
              renderEmptyState()
            )}
          </div>
          {showJump && (
            <button type="button" className="jump-btn" onClick={jumpToBottom}>
              ↓ Jump to latest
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

        <div className="composer-dock">
          <div className="composer">
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              disabled={!route.paneId || sending}
              placeholder={
                route.paneId ? "Message agent… (Enter to send, Shift+Enter for newline)" : "Select a pane…"
              }
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleComposerKeyDown}
            />
            <div className="composer-btns">
              {canInterrupt && (
                <button
                  type="button"
                  className="stop-btn"
                  disabled={actionBusy}
                  title="Send Ctrl-C interrupt"
                  onClick={() => void handleAction({ interrupt: true })}
                >
                  Stop
                </button>
              )}
              <button
                type="button"
                className="send-btn"
                disabled={!route.paneId || sending || !draft.trim()}
                onClick={() => void handleSend()}
              >
                Send
              </button>
            </div>
          </div>
          {sendError && <div className="send-error">{sendError}</div>}
        </div>
      </main>
    </div>
  );
}
