import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ChatEntry,
  ChatResponse,
  ChatTask,
  CommandsResponse,
  ModelChangeRequest,
  ModelChangeResponse,
  ModelsResponse,
  PanesResponse,
  PaneSummary,
  SlashCommand,
} from "../../src/types.ts";
import { Composer } from "./Composer.tsx";
import { ArrowDownIcon, MenuIcon, MoonIcon, SpinnerIcon, SunIcon } from "./Icons.tsx";
import { formatPaneDisplay, paneStatusLabel } from "./pane-display.ts";
import {
  createPendingMessage,
  dismissPendingMessage,
  getPendingForPane,
  markPendingFailed,
  markPendingQueued,
  markPendingRetrying,
  type PendingMessage,
  reconcilePendingMessages,
} from "./pending-messages.ts";
import { PlanStrip } from "./PlanStrip.tsx";
import { QuestionBar } from "./QuestionBar.tsx";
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

function entriesSignature(entries: readonly ChatEntry[]): string {
  const last = entries.at(-1);
  if (!last) return "0";
  const tailLen =
    last.type === "text" || last.type === "thinking" || last.type === "user" || last.type === "note"
      ? last.text.length
      : last.type === "tool"
        ? `${last.ok}:${last.tool_detail?.output?.length ?? 0}`
        : last.changed.length;
  return `${entries.length}:${last.id}:${tailLen}`;
}

export function App() {
  const [route, setRoute] = useState(parseRoute);
  const [theme, setTheme] = useState<Theme>(() => initialTheme(parseRoute().themeParam));
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [panesState, setPanesState] = useState<PanesResponse | null>(null);
  const [chat, setChat] = useState<ChatResponse | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  const [modelsInfo, setModelsInfo] = useState<ModelsResponse>({ supported: false, models: [] });
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [sseState, setSseState] = useState<"connecting" | "open" | "reconnecting">("connecting");

  const draftsRef = useRef<Map<string, string>>(new Map());
  const [draft, setDraft] = useState(() =>
    route.paneId ? readStoredDraft(route.paneId, draftsRef.current) : "",
  );
  const [activeHelper, setActiveHelper] = useState<ChatTask | null>(null);
  const [pendingMessages, setPendingMessages] = useState<PendingMessage[]>([]);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const activePaneIdRef = useRef<string | null>(route.paneId);
  activePaneIdRef.current = route.paneId;

  const timelineRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const lastSigRef = useRef<{ paneId: string | null; sig: string }>({
    paneId: null,
    sig: "",
  });
  const [showJump, setShowJump] = useState(false);
  const [hasNewOutput, setHasNewOutput] = useState(false);

  // Track visualViewport height and offsetTop for mobile/WebView soft-keyboard ergonomics
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    const syncViewport = () => {
      const h = Math.round(vv.height);
      const top = Math.max(0, Math.round(vv.offsetTop));
      if (h > 0) {
        root.style.setProperty("--app-height", `${h}px`);
      }
      root.style.setProperty("--app-top", `${top}px`);
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    return () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--app-top");
    };
  }, []);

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

  // Global Escape ergonomics: close drawer or exit SubagentView without clobbering SlashMenu
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (drawerOpen) {
        e.preventDefault();
        setDrawerOpen(false);
        return;
      }
      if (activeHelper) {
        e.preventDefault();
        setActiveHelper(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, activeHelper]);

  // Restore draft & reset subagent/jump state when switching panes
  useEffect(() => {
    setActiveHelper(null);
    setActionError(null);
    setModelError(null);
    setHasNewOutput(false);
    lastSigRef.current = { paneId: route.paneId, sig: "" };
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
    setActionError(null);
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

  // Lazily fetch slash commands once per active pane
  useEffect(() => {
    if (!route.paneId) {
      setSlashCommands([]);
      return;
    }
    const currentPaneId = route.paneId;
    const controller = new AbortController();
    setSlashCommands([]);

    void (async () => {
      try {
        const res = await fetch(
          `/api/panes/${encodeURIComponent(currentPaneId)}/commands`,
          { signal: controller.signal },
        );
        if (!res.ok) return;
        const data = (await res.json()) as CommandsResponse;
        if (!controller.signal.aborted && Array.isArray(data.commands)) {
          setSlashCommands(data.commands);
        }
      } catch {
        // silent fallback to []
      }
    })();

    return () => {
      controller.abort();
    };
  }, [route.paneId]);

  // Lazily fetch available models once per active pane
  useEffect(() => {
    if (!route.paneId) {
      setModelsInfo({ supported: false, models: [] });
      setModelError(null);
      return;
    }
    const currentPaneId = route.paneId;
    const controller = new AbortController();
    setModelsInfo({ supported: false, models: [] });
    setModelError(null);

    void (async () => {
      try {
        const res = await fetch(
          `/api/panes/${encodeURIComponent(currentPaneId)}/models`,
          { signal: controller.signal },
        );
        if (!res.ok) return;
        const data = (await res.json()) as ModelsResponse;
        if (!controller.signal.aborted && Array.isArray(data.models)) {
          setModelsInfo({
            supported: Boolean(data.supported),
            models: data.models,
            ...(data.keeps ? { keeps: true } : {}),
          });
        }
      } catch {
        // silent fallback to unsupported/empty
      }
    })();

    return () => {
      controller.abort();
    };
  }, [route.paneId]);

  // Subscribe to SSE for the active pane
  useEffect(() => {
    if (!route.paneId) {
      setChat(null);
      setChatError(null);
      setSseState("connecting");
      return;
    }

    const currentPaneId = route.paneId;
    let closed = false;
    let reconnectTimer: number | null = null;
    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    setChatError(null);
    setSseState("connecting");
    stickRef.current = true;
    setShowJump(false);
    setHasNewOutput(false);

    const sseUrl = `/api/panes/${encodeURIComponent(currentPaneId)}/events`;
    const es = new EventSource(sseUrl);

    es.onopen = () => {
      if (closed) return;
      clearReconnectTimer();
      setSseState("open");
    };

    es.addEventListener("ping", () => {
      if (closed) return;
      clearReconnectTimer();
      setSseState("open");
    });

    es.addEventListener("chat", (evt) => {
      if (closed) return;
      clearReconnectTimer();
      setSseState("open");
      try {
        const data = JSON.parse((evt as MessageEvent).data) as ChatResponse;
        const nextSig = entriesSignature(data.entries);
        const prev = lastSigRef.current;
        if (prev.paneId === currentPaneId && prev.sig !== "" && prev.sig !== nextSig && !stickRef.current) {
          setHasNewOutput(true);
        }
        lastSigRef.current = { paneId: currentPaneId, sig: nextSig };

        setChat(data);
        setChatError(null);
        setPendingMessages((prevPending) =>
          reconcilePendingMessages(prevPending, currentPaneId, data.entries),
        );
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
          if (parsed.error) {
            clearReconnectTimer();
            setSseState("open");
            setChatError(parsed.error);
            return;
          }
        } catch {
          // ignore
        }
      }
      if (reconnectTimer === null) {
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          if (!closed) setSseState("reconnecting");
        }, 2_500);
      }
    });

    return () => {
      closed = true;
      clearReconnectTimer();
      es.close();
    };
  }, [route.paneId]);

  const activePending = useMemo(
    () => getPendingForPane(pendingMessages, route.paneId),
    [pendingMessages, route.paneId],
  );

  // Auto-stick scroll to bottom when near bottom
  useEffect(() => {
    if (activeHelper) return;
    const el = timelineRef.current;
    if (!el) return;
    if (stickRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    activeHelper,
    chat?.updated_at,
    chat?.entries.length,
    chat?.question?.text,
    activePending.length,
  ]);

  const handleScroll = () => {
    const el = timelineRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = distance < 80;
    stickRef.current = near;
    setShowJump(!near);
    if (near) {
      setHasNewOutput(false);
    }
  };

  const jumpToBottom = () => {
    const el = timelineRef.current;
    if (!el) return;
    stickRef.current = true;
    setShowJump(false);
    setHasNewOutput(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const transmitPending = useCallback(
    async (paneId: string, pendingId: string, text: string) => {
      try {
        const res = await fetch(`/api/panes/${encodeURIComponent(paneId)}/send`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          setPendingMessages((prev) =>
            markPendingFailed(prev, pendingId, err.error ?? `Failed to send (${res.status})`),
          );
          return;
        }
        setPendingMessages((prev) => markPendingQueued(prev, pendingId));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to send";
        setPendingMessages((prev) => markPendingFailed(prev, pendingId, message));
      }
    },
    [],
  );

  const handleSend = (overrideText?: string) => {
    if (!route.paneId) return;
    const text = (overrideText ?? draft).trim();
    if (!text) return;

    const paneId = route.paneId;
    const entries = chat?.pane.id === paneId ? chat.entries : [];
    const pending = createPendingMessage(paneId, text, entries);

    setDraft("");
    writeStoredDraft(paneId, "", draftsRef.current);
    setActionError(null);
    setPendingMessages((prev) => [...prev, pending]);

    stickRef.current = true;
    setShowJump(false);
    setHasNewOutput(false);
    requestAnimationFrame(() => {
      const el = timelineRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });

    void transmitPending(paneId, pending.id, text);
  };

  const handleRetryPending = useCallback(
    (pendingId: string) => {
      const target = pendingMessages.find((m) => m.id === pendingId);
      if (!target) return;
      const entries = chat?.pane.id === target.paneId ? chat.entries : [];
      setPendingMessages((prev) => markPendingRetrying(prev, pendingId, entries));
      void transmitPending(target.paneId, target.id, target.text);
    },
    [chat, pendingMessages, transmitPending],
  );

  const handleDismissPending = useCallback((pendingId: string) => {
    setPendingMessages((prev) => dismissPendingMessage(prev, pendingId));
  }, []);

  const handleAction = async (payload: {
    option_id?: string;
    answer_text?: string;
    text?: string;
    submit?: boolean;
    interrupt?: boolean;
  }): Promise<boolean> => {
    if (!route.paneId || actionBusy) return false;
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/panes/${encodeURIComponent(route.paneId)}/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(err.error ?? `Action failed (${res.status})`);
        return false;
      }
      return true;
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Action failed");
      return false;
    } finally {
      setActionBusy(false);
    }
  };

  const handleChangeModel = useCallback(
    async (req: ModelChangeRequest): Promise<boolean> => {
      if (!route.paneId || modelBusy) return false;
      const targetPaneId = route.paneId;
      setModelBusy(true);
      setModelError(null);
      try {
        const res = await fetch(`/api/panes/${encodeURIComponent(targetPaneId)}/model`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(req),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          if (activePaneIdRef.current === targetPaneId) {
            setModelError(err.error ?? `Failed to switch model (${res.status})`);
          }
          return false;
        }
        const data = (await res.json()) as ModelChangeResponse;
        if (data.runs) {
          setChat((prev) =>
            prev && prev.pane.id === targetPaneId
              ? { ...prev, runs: { ...prev.runs, ...data.runs } }
              : prev,
          );
        }
        return true;
      } catch (error) {
        if (activePaneIdRef.current === targetPaneId) {
          setModelError(error instanceof Error ? error.message : "Failed to switch model");
        }
        return false;
      } finally {
        setModelBusy(false);
      }
    },
    [route.paneId, modelBusy],
  );

  const handleQuestionSubmitText = async (text: string): Promise<boolean> => {
    const otherOpt = chat?.question?.options.find((opt) =>
      /\b(?:other|custom|type)\b/i.test(opt.label),
    );
    if (otherOpt) {
      return handleAction({ option_id: otherOpt.id, answer_text: text });
    }
    return handleAction({ answer_text: text });
  };

  // Group panes by sanitized workspace label
  const groupedPanes = useMemo(() => {
    const groups = new Map<
      string,
      Array<{ pane: PaneSummary; display: ReturnType<typeof formatPaneDisplay> }>
    >();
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

  const hasTimelineContent =
    (chat !== null && chat.entries.length > 0) || activePending.length > 0;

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
                <div
                  className="topbar-status"
                  title={activePane.status_msg || paneStatusLabel(activePane.status)}
                >
                  <span className={`dot dot-${activePane.status}`} />
                  <span className="topbar-status-text topbar-status-full">
                    {activePane.status_msg || paneStatusLabel(activePane.status)}
                  </span>
                  <span className="topbar-status-text topbar-status-short">
                    {paneStatusLabel(activePane.status)}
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
              {sseState === "reconnecting" && (
                <div className="sse-pill" role="status" aria-live="polite">
                  <SpinnerIcon size={12} className="sse-pill-spinner" />
                  <span>Reconnecting…</span>
                </div>
              )}
              <div className="timeline" ref={timelineRef} onScroll={handleScroll}>
                {hasTimelineContent ? (
                  <TimelineList
                    entries={chat?.entries ?? []}
                    status={activePane?.status ?? "idle"}
                    statusMsg={activePane?.status_msg}
                    paneId={route.paneId}
                    cwd={activePane?.cwd}
                    scrollContainerRef={timelineRef}
                    pendingMessages={activePending}
                    onRetryPending={handleRetryPending}
                    onDismissPending={handleDismissPending}
                  />
                ) : (
                  renderEmptyState()
                )}
              </div>
              {showJump && (
                <button
                  type="button"
                  className={`jump-btn${hasNewOutput ? " has-new" : ""}`}
                  aria-label={hasNewOutput ? "Jump to new output" : "Jump to latest"}
                  onClick={jumpToBottom}
                >
                  {hasNewOutput && <span className="jump-pulse-dot" aria-hidden="true" />}
                  <ArrowDownIcon size={14} />
                  {hasNewOutput && <span>New output</span>}
                </button>
              )}
            </div>

            {chat?.plan && chat.plan.steps.length > 0 && <PlanStrip plan={chat.plan} />}

            {chat?.tasks && chat.tasks.length > 0 && (
              <TasksStrip
                tasks={chat.tasks}
                onInspectHelper={(task) => setActiveHelper(task)}
              />
            )}

            {chat?.question && (
              <QuestionBar
                question={chat.question}
                busy={actionBusy}
                onSelect={(optionId) => void handleAction({ option_id: optionId })}
                onSubmitText={handleQuestionSubmitText}
              />
            )}

            <Composer
              paneId={route.paneId}
              draft={draft}
              status={activePane?.status ?? null}
              runs={chat?.runs}
              suggestion={chat?.suggestion ?? null}
              commands={slashCommands}
              models={modelsInfo.models}
              modelsKeeps={Boolean(modelsInfo.keeps)}
              modelBusy={modelBusy}
              modelError={modelError}
              sending={false}
              actionBusy={actionBusy}
              sendError={actionError}
              embed={route.embed}
              onChangeDraft={handleDraftChange}
              onSend={handleSend}
              onInterrupt={() => void handleAction({ interrupt: true })}
              onSelectModel={(model) => handleChangeModel({ model })}
              onSelectEffort={(effort) => handleChangeModel({ effort })}
              onClearModelError={() => setModelError(null)}
            />
          </>
        )}
      </main>
    </div>
  );
}
