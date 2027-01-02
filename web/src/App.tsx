import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  isCompactingActive,
  mergeChatDelta,
  prependOlderPage,
  shouldShowStreamingText,
} from "../../src/chat-merge.ts";
import type {
  ActionRequest,
  ApiErrorResponse,
  ChatEntry,
  ChatResponse,
  ChatTask,
  ClosePaneResponse,
  CommandsResponse,
  CreatePaneResponse,
  ModelChangeRequest,
  ModelChangeResponse,
  ModelsResponse,
  PanesResponse,
  PaneSummary,
  SendMessageResponse,
  SlashCommand,
  WritingEvent,
} from "../../src/types.ts";
import { Composer, type DraftConflictState } from "./Composer.tsx";
import {
  cycleAdjacentPaneId,
  fetchPanesWithOfflineFallback,
  flattenGroupedPaneIds,
  formatDocumentTitle,
  formatPaneTooltip,
  overlayLivePane,
  resolveDesktopPaneAfterList,
} from "./desktop-panes.ts";
import {
  MenuIcon,
  MoonIcon,
  PanelLeftIcon,
  PaperclipIcon,
  PlusIcon,
  SpinnerIcon,
  SunIcon,
  XIcon,
} from "./Icons.tsx";
import {
  advanceTouchGesture,
  blurFocusedComposerInput,
  createTouchGesture,
  isEditableElement,
  isTouchDrag,
  resolveElementFromTarget,
  shouldDismissKeyboardOnTimelineTap,
  type TouchGestureState,
} from "./keyboard-dismiss.ts";
import {
  resolveEmptyStateKind,
  useDelayedLoadingPlaceholder,
} from "./loading-placeholder.ts";
import { applyPaletteOverrides, palettesEqual } from "./palette.ts";
import { BoundedLruCache, MAX_PANE_CACHE_SIZE } from "./pane-cache.ts";
import { formatPaneDisplay, paneStatusLabel } from "./pane-display.ts";
import {
  createPendingMessage,
  dismissPaneDraftConflictPending,
  dismissPendingMessage,
  getNextPendingExpiryDelay,
  getPendingForPane,
  isPaneQueueActive,
  markPendingDraftConflict,
  markPendingFailed,
  markPendingQueued,
  markPendingRetrying,
  type PendingMessage,
  type PendingMessageDelivery,
  pruneExpiredPendingMessages,
  reconcilePendingMessages,
  SLASH_COMMAND_QUEUED_MS,
  STALE_QUEUED_MS,
} from "./pending-messages.ts";
import { QuestionBar } from "./QuestionBar.tsx";
import { TimelineFloatBar } from "./RefreshPill.tsx";
import {
  getRefreshPillModel,
  normalizeRefreshFetchError,
  type SseConnectionState,
  shouldReloadCommandsOnRefresh,
  shouldReloadModelsOnRefresh,
} from "./refresh-pill.ts";
import {
  buildHashPaneRoute,
  buildHashRootRoute,
  isHashRoute,
  type ParsedRoute,
  parseRouteFromLocation,
  type Theme,
} from "./routing.ts";
import {
  applyTimelineResizeAnchor,
  beginJumpToBottom,
  createTimelineScrollAnchorState,
  handleTimelineScroll,
  pinTimelineToBottomPending,
  type PrependScrollAnchorOutcome,
  resetOuterDocumentScroll,
  snapTimelineToBottom,
  stopScrollMomentum,
  syncTimelineBottomOnContentChange,
  type TimelineScrollAnchorState,
  type ViewportScrollTarget,
} from "./scroll-anchor.ts";
import { createPaneSseController } from "./sse-lifecycle.ts";
import { NewPaneModal } from "./NewPaneModal.tsx";
import { SubagentView } from "./SubagentView.tsx";
import {
  canManageDesktopTabs,
  filterOutPanePendingMessages,
  purgePaneImperativeState,
  requiresCloseConfirmation,
  resolveNewPaneId,
  resolvePostCloseTarget,
  resolveWorkspaceNewTabTarget,
  shouldIgnorePaneSseError,
  type WorkspaceNewTabTarget,
} from "./tab-lifecycle.ts";
import { TimelineList } from "./Timeline.tsx";
import { formatDuration } from "./work-groups.ts";

export {
  LOADING_PLACEHOLDER_DELAY_MS,
  isWaitingForInitialChat,
  resolveEmptyStateKind,
  scheduleLoadingPlaceholder,
  shouldShowLoadingPlaceholder,
  type EmptyStateKind,
  type LoadingPlaceholderInput,
  type LoadingPlaceholderTimerApi,
} from "./loading-placeholder.ts";
export {
  buildOfflinePanesState,
  cycleAdjacentPaneId,
  fetchPanesWithOfflineFallback,
  flattenGroupedPaneIds,
  formatDocumentTitle,
  formatPaneTooltip,
  overlayLivePane,
  overlayLivePaneInList,
  resolveDesktopPaneAfterList,
  type DesktopPaneDecision,
} from "./desktop-panes.ts";
export {
  buildHashPaneRoute,
  buildHashRootRoute,
  isHashRoute,
  parseRouteFromLocation,
  type PaletteOverrides,
  type ParsedRoute,
  type RouteLocation,
  type Theme,
} from "./routing.ts";

const DRAFT_STORAGE_PREFIX = "tunn-chat-draft:";
const SIDEBAR_COLLAPSED_STORAGE_KEY = "tunn-chat-sidebar-collapsed";
const EMPTY_COMMANDS: SlashCommand[] = [];
const EMPTY_MODELS: ModelsResponse = { supported: false, models: [] };

function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function hasDraggedFiles(dt: DataTransfer | null): boolean {
  return Boolean(dt && Array.from(dt.types).includes("Files"));
}

export function paneAgentCacheKey(
  paneId: string,
  agentId: string | null | undefined,
): string {
  return `${paneId}:${agentId ?? ""}`;
}

export type DraftConflictsByPane = Record<string, DraftConflictState>;

export function getPaneDraftConflict(
  map: DraftConflictsByPane,
  paneId: string | null | undefined,
): DraftConflictState | null {
  if (!paneId) return null;
  return map[paneId] ?? null;
}

export function setPaneDraftConflict(
  map: DraftConflictsByPane,
  paneId: string,
  conflict: DraftConflictState | null,
): DraftConflictsByPane {
  if (!conflict) {
    if (!(paneId in map)) return map;
    const next = { ...map };
    delete next[paneId];
    return next;
  }
  return { ...map, [paneId]: conflict };
}

export function clearPaneDraftConflictByPendingId(
  map: DraftConflictsByPane,
  pendingId: string,
  paneId?: string | null,
): DraftConflictsByPane {
  if (paneId) {
    const existing = map[paneId];
    if (!existing || existing.pendingId !== pendingId) return map;
    const next = { ...map };
    delete next[paneId];
    return next;
  }
  let next: DraftConflictsByPane | null = null;
  for (const [id, conflict] of Object.entries(map)) {
    if (conflict.pendingId === pendingId) {
      if (!next) next = { ...map };
      delete next[id];
    }
  }
  return next ?? map;
}

export function reconcileDraftConflictsOnSnapshot(
  map: DraftConflictsByPane,
  paneId: string,
  options: { conversationChanged: boolean; freshEmpty: boolean },
): DraftConflictsByPane {
  if (!options.conversationChanged && !options.freshEmpty) return map;
  return setPaneDraftConflict(map, paneId, null);
}

export function resolveDismissDraftConflict(params: {
  conflict: DraftConflictState | null;
  pendingMessages: readonly PendingMessage[];
  currentDraft: string;
}): {
  nextPending: PendingMessage[];
  restoredDraft: string | null;
} {
  const { conflict, pendingMessages, currentDraft } = params;
  if (!conflict) {
    return { nextPending: [...pendingMessages], restoredDraft: null };
  }
  const nextPending = conflict.pendingId
    ? dismissPendingMessage(pendingMessages, conflict.pendingId)
    : [...pendingMessages];
  const restoredDraft =
    currentDraft.trim().length === 0 && conflict.text.length > 0
      ? conflict.text
      : null;
  return { nextPending, restoredDraft };
}

function parseRoute(): ParsedRoute {
  return parseRouteFromLocation({
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
  });
}

export function shouldFetchPaneMetadata(params: {
  paneId: string | null;
  chatError: string | null;
  paneHasAgent: boolean;
}): boolean {
  return Boolean(params.paneId) && params.chatError === null && params.paneHasAgent;
}

export function reconcileRouteUpdate(prev: ParsedRoute, next: ParsedRoute): ParsedRoute {
  const samePalette = palettesEqual(prev.palette, next.palette);
  if (
    prev.paneId === next.paneId &&
    prev.embed === next.embed &&
    prev.themeParam === next.themeParam &&
    prev.tabCount === next.tabCount &&
    samePalette
  ) {
    return prev;
  }
  return samePalette ? { ...next, palette: prev.palette } : next;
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

export interface EntriesBaseline {
  paneId: string | null;
  sig: string;
}

export function entriesSignature(entries: readonly ChatEntry[]): string {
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

export function hasConversationAdvanced(
  prev: EntriesBaseline,
  paneId: string,
  nextSig: string,
): boolean {
  return prev.paneId === paneId && prev.sig !== "" && prev.sig !== nextSig;
}

export function resolveActionErrorOnSnapshot(
  currentError: string | null,
  prev: EntriesBaseline,
  paneId: string,
  nextSig: string,
): string | null {
  if (currentError === null) return null;
  return hasConversationAdvanced(prev, paneId, nextSig) ? null : currentError;
}

export interface ViewportStyleTarget extends ViewportScrollTarget {
  style: {
    setProperty(property: string, value: string): void;
    removeProperty(property: string): string | void;
  };
}

export interface ViewportMetricsWindow {
  innerHeight: number;
  scrollX?: number;
  scrollY?: number;
  scrollTo?: (x: number, y: number) => void;
  visualViewport?: {
    height: number;
    offsetTop: number;
  } | null;
}

export function syncViewportHeight(
  root: ViewportStyleTarget,
  win: ViewportMetricsWindow,
  body?: ViewportScrollTarget | null,
): void {
  resetOuterDocumentScroll(root, win, body);
  const vv = win.visualViewport;
  const rawHeight = vv && vv.height > 0 ? vv.height : win.innerHeight;
  const h = Math.round(Number.isFinite(rawHeight) ? rawHeight : 0);
  const rawTop = vv?.offsetTop ?? 0;
  const top = Math.max(0, Math.round(Number.isFinite(rawTop) ? rawTop : 0));
  if (h > 0) {
    root.style.setProperty("--app-height", `${h}px`);
  } else {
    root.style.removeProperty("--app-height");
  }
  root.style.setProperty("--app-top", `${top}px`);
}

export function SidebarGroupHeader({
  groupName,
  canManageTabs,
  onNewTab,
}: {
  groupName: string;
  canManageTabs: boolean;
  onNewTab: () => void;
}) {
  return (
    <div className="group-header">
      <div className="group-label" title={groupName}>
        {groupName}
      </div>
      {canManageTabs && (
        <button
          type="button"
          className="group-new-btn"
          aria-label={`New tab in ${groupName}`}
          title={`New tab in ${groupName}`}
          onClick={onNewTab}
        >
          <PlusIcon size={13} />
        </button>
      )}
    </div>
  );
}

export function App() {
  const chatCacheRef = useRef<BoundedLruCache<string, ChatResponse> | null>(null);
  if (chatCacheRef.current === null) {
    chatCacheRef.current = new BoundedLruCache(MAX_PANE_CACHE_SIZE);
  }
  const chatCache = chatCacheRef.current;

  const commandsCacheRef = useRef<BoundedLruCache<string, SlashCommand[]> | null>(null);
  if (commandsCacheRef.current === null) {
    commandsCacheRef.current = new BoundedLruCache(MAX_PANE_CACHE_SIZE);
  }
  const commandsCache = commandsCacheRef.current;

  const modelsCacheRef = useRef<BoundedLruCache<string, ModelsResponse> | null>(null);
  if (modelsCacheRef.current === null) {
    modelsCacheRef.current = new BoundedLruCache(MAX_PANE_CACHE_SIZE);
  }
  const modelsCache = modelsCacheRef.current;

  const [route, setRoute] = useState<ParsedRoute>(parseRoute);
  const [theme, setTheme] = useState<Theme>(() => initialTheme(route.themeParam));
  const [trackedThemeParam, setTrackedThemeParam] = useState<Theme | null>(route.themeParam);
  const [trackedPaneId, setTrackedPaneId] = useState<string | null>(route.paneId);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readSidebarCollapsed);
  const [mainDragging, setMainDragging] = useState(false);
  const [newPaneOpen, setNewPaneOpen] = useState(false);
  const [newPaneTarget, setNewPaneTarget] = useState<WorkspaceNewTabTarget | null>(null);
  const [confirmClosePaneId, setConfirmClosePaneId] = useState<string | null>(null);
  const [closingPaneId, setClosingPaneId] = useState<string | null>(null);
  const [sidebarError, setSidebarError] = useState<string | null>(null);
  const [tabManagementUnsupported, setTabManagementUnsupported] = useState(false);

  const [panesState, setPanesState] = useState<PanesResponse | null>(null);
  const [chat, setChat] = useState<ChatResponse | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [writing, setWriting] = useState<WritingEvent | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [loadEarlierError, setLoadEarlierError] = useState<string | null>(null);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>(EMPTY_COMMANDS);
  const [modelsInfo, setModelsInfo] = useState<ModelsResponse>(EMPTY_MODELS);
  const [modelBusyPaneId, setModelBusyPaneId] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [sseState, setSseState] = useState<SseConnectionState>("connecting");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshReq, setRefreshReq] = useState<{ paneId: string; seq: number } | null>(null);
  const [commandsRefreshSeq, setCommandsRefreshSeq] = useState(0);
  const [modelsRefreshSeq, setModelsRefreshSeq] = useState(0);

  const draftsRef = useRef<Map<string, string>>(new Map());
  const [draft, setDraft] = useState(() =>
    route.paneId ? readStoredDraft(route.paneId, draftsRef.current) : "",
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const sendTickGuardRef = useRef<{ paneId: string; text: string } | null>(null);
  const [activeHelper, setActiveHelper] = useState<ChatTask | null>(null);
  const [pendingMessages, setPendingMessages] = useState<PendingMessage[]>([]);
  const [actionBusyPaneId, setActionBusyPaneId] = useState<string | null>(null);
  const [readNowBusyPaneId, setReadNowBusyPaneId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [draftConflictsByPane, setDraftConflictsByPane] = useState<DraftConflictsByPane>({});
  const activeDraftConflict = getPaneDraftConflict(draftConflictsByPane, route.paneId);
  const [showJump, setShowJump] = useState(false);
  const [hasNewOutput, setHasNewOutput] = useState(false);

  // Sync theme immediately when route.themeParam changes (e.g., hashchange) so frame 0 paints the right theme
  if (trackedThemeParam !== route.themeParam) {
    setTrackedThemeParam(route.themeParam);
    if (route.themeParam) {
      setTheme(route.themeParam);
    }
  }

  // Hydrate cached pane state synchronously on pane switch so visited panes paint on frame 0 with zero loading flash
  if (trackedPaneId !== route.paneId) {
    setTrackedPaneId(route.paneId);
    const nextId = route.paneId;
    const nextCachedChat = nextId ? (chatCache.peek(nextId) ?? null) : null;
    const nextAgentId = nextCachedChat?.pane?.agent?.id ?? null;
    const nextMetaKey = nextId ? paneAgentCacheKey(nextId, nextAgentId) : null;
    setChat(nextCachedChat);
    setChatError(null);
    setWriting(null);
    setLoadingEarlier(false);
    setLoadEarlierError(null);
    setRefreshing(false);
    setRefreshReq(null);
    setSlashCommands(
      nextMetaKey ? (commandsCache.peek(nextMetaKey) ?? EMPTY_COMMANDS) : EMPTY_COMMANDS,
    );
    setModelsInfo(
      nextMetaKey ? (modelsCache.peek(nextMetaKey) ?? EMPTY_MODELS) : EMPTY_MODELS,
    );
    setActiveHelper(null);
    setActionError(null);
    setModelError(null);
    setShowJump(false);
    setHasNewOutput(false);
    const nextDraft = nextId ? readStoredDraft(nextId, draftsRef.current) : "";
    draftRef.current = nextDraft;
    sendTickGuardRef.current = null;
    setDraft(nextDraft);
  }

  const modelBusy = Boolean(route.paneId) && modelBusyPaneId === route.paneId;
  const actionBusy = Boolean(route.paneId) && actionBusyPaneId === route.paneId;
  const readNowBusy = Boolean(route.paneId) && readNowBusyPaneId === route.paneId;

  const liveChat = chat && chat.pane.id === route.paneId ? chat : null;
  const liveChatPane = liveChat?.pane ?? null;
  const activePane =
    liveChatPane ??
    panesState?.panes.find((p) => p.id === route.paneId) ??
    null;
  const paneHasAgent = !(
    (liveChat?.from === "none" && liveChat.reason === "no_agent") ||
    (activePane !== null && activePane.agent === null)
  );
  const canFetchPaneMetadata = shouldFetchPaneMetadata({
    paneId: route.paneId,
    chatError,
    paneHasAgent,
  });

  const activeAgentId = liveChatPane?.agent?.id ?? null;
  const activePaneIdRef = useRef<string | null>(route.paneId);
  activePaneIdRef.current = route.paneId;
  const activeAgentIdRef = useRef<string | null>(activeAgentId);
  activeAgentIdRef.current = activeAgentId;
  const closingPaneIdRef = useRef<string | null>(closingPaneId);
  closingPaneIdRef.current = closingPaneId;
  const panesStateRef = useRef<PanesResponse | null>(panesState);
  panesStateRef.current = panesState;
  const loadPanesRef = useRef<(() => void) | null>(null);
  const loadPanesSeqRef = useRef(0);
  const refreshPanesOnlyRef = useRef<(() => Promise<PanesResponse>) | null>(null);
  const prevCommandsPaneAgentRef = useRef<{ paneId: string; agentId: string | null } | null>(null);
  const prevModelsPaneAgentRef = useRef<{ paneId: string; agentId: string | null } | null>(null);
  const loadEarlierAbortRef = useRef<AbortController | null>(null);

  const mainRef = useRef<HTMLElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const composerUploadRef = useRef<((files: readonly File[]) => void) | null>(null);
  const composerFocusRef = useRef<(() => void) | null>(null);
  const composerClearAttachmentsRef = useRef<((paneId: string) => void) | null>(null);
  const mainDragDepthRef = useRef(0);
  const timelineTouchRef = useRef<TouchGestureState | null>(null);
  const timelineMouseDownRef = useRef<{ x: number; y: number; at: number } | null>(null);
  const suppressCompatClickRef = useRef<{ x: number; y: number; expiresAt: number } | null>(null);
  const scrollAnchorRef = useRef<TimelineScrollAnchorState>(
    createTimelineScrollAnchorState(true),
  );
  const lastSigRef = useRef<{ paneId: string | null; sig: string }>({
    paneId: null,
    sig: "",
  });

  const anchorTimelineResize = useCallback((el: HTMLDivElement) => {
    const prevHeight = scrollAnchorRef.current.lastClientHeight;
    if (prevHeight !== null && el.clientHeight > 0 && prevHeight - el.clientHeight > 100) {
      stopScrollMomentum(el);
    }
    const outcome = applyTimelineResizeAnchor(el, scrollAnchorRef.current);
    if (outcome.resized) {
      setShowJump(outcome.showJump);
      if (outcome.nextStuck) {
        setHasNewOutput(false);
      }
    } else if (outcome.snapToBottom) {
      setShowJump(false);
    }
  }, []);

  const handlePrependAnchored = useCallback((outcome: PrependScrollAnchorOutcome) => {
    setShowJump(outcome.showJump);
    if (outcome.nextStuck) {
      setHasNewOutput(false);
    }
  }, []);

  // Track visualViewport, window resize, outer scroll drift, and documentElement ResizeObserver for mobile/WebView ergonomics
  useEffect(() => {
    const root = document.documentElement;
    const vv = window.visualViewport;
    let focusRaf: number | null = null;
    const syncViewport = () => syncViewportHeight(root, window, document.body);
    const onWindowScroll = () => {
      resetOuterDocumentScroll(root, window, document.body);
    };
    const onFocusIn = (e: FocusEvent) => {
      if (!isEditableElement(resolveElementFromTarget(e.target))) return;
      syncViewport();
      if (focusRaf !== null) {
        window.cancelAnimationFrame(focusRaf);
      }
      focusRaf = window.requestAnimationFrame(() => {
        focusRaf = null;
        syncViewport();
      });
    };
    syncViewport();
    window.addEventListener("resize", syncViewport);
    window.addEventListener("scroll", onWindowScroll, { passive: true });
    document.addEventListener("focusin", onFocusIn);
    vv?.addEventListener("resize", syncViewport);
    vv?.addEventListener("scroll", syncViewport);
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncViewport) : null;
    ro?.observe(root);
    return () => {
      if (focusRaf !== null) {
        window.cancelAnimationFrame(focusRaf);
      }
      window.removeEventListener("resize", syncViewport);
      window.removeEventListener("scroll", onWindowScroll);
      document.removeEventListener("focusin", onFocusIn);
      vv?.removeEventListener("resize", syncViewport);
      vv?.removeEventListener("scroll", syncViewport);
      ro?.disconnect();
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--app-top");
      root.style.removeProperty("--scrollbar-gutter");
    };
  }, []);

  const syncTimelineScrollbarGutter = useCallback(() => {
    const mainEl = mainRef.current;
    const timelineEl = timelineRef.current;
    if (!mainEl || !timelineEl) return;
    const gutter = Math.max(0, Math.round(timelineEl.offsetWidth - timelineEl.clientWidth));
    const value = `${gutter}px`;
    mainEl.style.setProperty("--scrollbar-gutter", value);
    document.documentElement.style.setProperty("--scrollbar-gutter", value);
  }, []);

  // Measure timeline scrollbar gutter synchronously before paint so desktop docks align pixel-for-pixel
  useLayoutEffect(() => {
    syncTimelineScrollbarGutter();
  }, [syncTimelineScrollbarGutter, route.embed, sidebarCollapsed]);

  // Persist desktop sidebar collapsed state
  useEffect(() => {
    if (route.embed) return;
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, sidebarCollapsed ? "1" : "0");
    } catch {
      // ignore
    }
  }, [sidebarCollapsed, route.embed]);

  // Anchor .timeline scroll position whenever clientHeight changes (keyboard open/close,
  // composer growth, QuestionBar mount/unmount, window resize).
  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    anchorTimelineResize(el);
    syncTimelineScrollbarGutter();
    const onResize = () => syncTimelineScrollbarGutter();
    window.addEventListener("resize", onResize);
    if (typeof ResizeObserver === "undefined") {
      return () => {
        window.removeEventListener("resize", onResize);
        scrollAnchorRef.current.lastClientHeight = null;
        scrollAnchorRef.current.lastScrollTop = null;
      };
    }
    let observedChild: Element | null = el.firstElementChild;
    const ro = new ResizeObserver((entries) => {
      let containerChanged = false;
      let contentChanged = false;
      for (const entry of entries) {
        if (entry.target === el) {
          containerChanged = true;
        } else {
          contentChanged = true;
        }
      }
      if (containerChanged) {
        anchorTimelineResize(el);
        syncTimelineScrollbarGutter();
      }
      if (contentChanged) {
        const res = syncTimelineBottomOnContentChange(el, scrollAnchorRef.current);
        setShowJump(res.showJump);
        if (res.clearNewOutput) {
          setHasNewOutput(false);
        }
      }
    });
    ro.observe(el);
    if (observedChild) {
      ro.observe(observedChild);
    }
    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            const nextChild = el.firstElementChild;
            if (nextChild !== observedChild) {
              if (observedChild) ro.unobserve(observedChild);
              observedChild = nextChild;
              if (observedChild) ro.observe(observedChild);
            }
          })
        : null;
    mo?.observe(el, { childList: true });
    return () => {
      window.removeEventListener("resize", onResize);
      ro.disconnect();
      mo?.disconnect();
      scrollAnchorRef.current.lastClientHeight = null;
      scrollAnchorRef.current.lastScrollTop = null;
      scrollAnchorRef.current.lastScrollHeight = null;
    };
  }, [anchorTimelineResize, syncTimelineScrollbarGutter]);

  // Apply theme to document synchronously before paint
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    if (!route.themeParam) {
      try {
        localStorage.setItem("tunn-chat-theme", theme);
      } catch {
        // ignore
      }
    }
  }, [theme, route.themeParam]);

  // Apply optional URL palette CSS variable overrides synchronously before paint (never persisted)
  useLayoutEffect(() => {
    applyPaletteOverrides(route.palette);
  }, [route.palette]);

  const syncRoute = useCallback(() => {
    const next = parseRoute();
    setRoute((prev) => reconcileRouteUpdate(prev, next));
  }, []);

  // Listen to both browser history navigation and hash navigation
  useEffect(() => {
    window.addEventListener("popstate", syncRoute);
    window.addEventListener("hashchange", syncRoute);
    return () => {
      window.removeEventListener("popstate", syncRoute);
      window.removeEventListener("hashchange", syncRoute);
    };
  }, [syncRoute]);

  // Global Escape ergonomics: close confirm row or drawer when no Base UI overlay or composer menu handled Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (confirmClosePaneId && closingPaneId !== confirmClosePaneId) {
        e.preventDefault();
        setConfirmClosePaneId(null);
        return;
      }
      if (drawerOpen) {
        e.preventDefault();
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmClosePaneId, closingPaneId, drawerOpen]);

  // Reset stickiness, signature baseline, and snap scroll to bottom synchronously before paint on pane switch
  useLayoutEffect(() => {
    timelineTouchRef.current = null;
    timelineMouseDownRef.current = null;
    suppressCompatClickRef.current = null;
    const cached = route.paneId ? chatCache.peek(route.paneId) : undefined;
    lastSigRef.current = {
      paneId: route.paneId,
      sig: cached ? entriesSignature(cached.entries) : "",
    };
    const el = timelineRef.current;
    if (el) {
      snapTimelineToBottom(el, scrollAnchorRef.current);
      if (el.clientHeight <= 0) {
        scrollAnchorRef.current.lastClientHeight = null;
      }
    } else {
      pinTimelineToBottomPending(scrollAnchorRef.current);
      scrollAnchorRef.current.lastClientHeight = null;
    }
  }, [route.paneId, chatCache]);

  useLayoutEffect(() => {
    sendTickGuardRef.current = null;
  }, [draft, route.paneId, pendingMessages]);

  const handleDraftChange = useCallback(
    (next: string) => {
      draftRef.current = next;
      sendTickGuardRef.current = null;
      setDraft(next);
      setActionError(null);
      if (route.paneId) {
        writeStoredDraft(route.paneId, next, draftsRef.current);
      }
    },
    [route.paneId],
  );

  const navigatePane = useCallback(
    (paneId: string) => {
      if (isHashRoute(window.location.hash)) {
        const nextHash = buildHashPaneRoute(paneId, window.location.hash);
        if (window.location.hash !== nextHash) {
          window.location.hash = nextHash;
        }
      } else {
        const nextPath = `/pane/${encodeURIComponent(paneId)}`;
        const nextUrl = `${nextPath}${window.location.search}`;
        if (window.location.pathname !== nextPath) {
          window.history.pushState(null, "", nextUrl);
        }
      }
      syncRoute();
      setDrawerOpen(false);
      setActionError(null);
    },
    [syncRoute],
  );

  const replacePaneRoute = useCallback(
    (paneId: string | null) => {
      if (paneId) {
        if (isHashRoute(window.location.hash)) {
          const nextHash = buildHashPaneRoute(paneId, window.location.hash);
          window.history.replaceState(
            null,
            "",
            `${window.location.pathname}${window.location.search}${nextHash}`,
          );
        } else {
          const nextUrl = `/pane/${encodeURIComponent(paneId)}${window.location.search}`;
          window.history.replaceState(null, "", nextUrl);
        }
      } else if (isHashRoute(window.location.hash)) {
        const nextHash = buildHashRootRoute(window.location.hash);
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}${nextHash}`,
        );
      } else {
        const nextUrl = `/${window.location.search}`;
        window.history.replaceState(null, "", nextUrl);
      }
      syncRoute();
    },
    [syncRoute],
  );

  const purgeClosedPaneState = useCallback(
    (paneId: string) => {
      purgePaneImperativeState(paneId, {
        draftsMemory: draftsRef.current,
        storage: typeof sessionStorage !== "undefined" ? sessionStorage : null,
        draftStoragePrefix: DRAFT_STORAGE_PREFIX,
        chatCache,
        commandsCache,
        modelsCache,
        clearAttachments: composerClearAttachmentsRef.current,
      });
      setDraftConflictsByPane((prev) => setPaneDraftConflict(prev, paneId, null));
      setPendingMessages((prev) => filterOutPanePendingMessages(prev, paneId));
    },
    [chatCache, commandsCache, modelsCache],
  );

  // Poll pane list (only outside embed mode)
  useEffect(() => {
    if (route.embed) {
      loadPanesRef.current = null;
      refreshPanesOnlyRef.current = null;
      return;
    }
    let cancelled = false;

    const fetchPanesListOnly = async (): Promise<PanesResponse> => {
      const seq = ++loadPanesSeqRef.current;
      const data = await fetchPanesWithOfflineFallback(
        fetch,
        () => panesStateRef.current,
      );
      if (!cancelled && seq === loadPanesSeqRef.current) {
        panesStateRef.current = data;
        setPanesState(data);
        if (!data.sock_connected) {
          setTabManagementUnsupported(false);
        }
      }
      return data;
    };

    const loadPanes = async () => {
      const prevState = panesStateRef.current;
      const seqBefore = loadPanesSeqRef.current + 1;
      const data = await fetchPanesListOnly();
      if (cancelled || seqBefore !== loadPanesSeqRef.current) return;

      if (prevState?.sock_connected && data.sock_connected) {
        const nextIds = new Set(data.panes.map((p) => p.id));
        for (const prevPane of prevState.panes) {
          if (!nextIds.has(prevPane.id)) {
            purgeClosedPaneState(prevPane.id);
          }
        }
      }

      const currentPaneId = activePaneIdRef.current;
      const decision = resolveDesktopPaneAfterList(
        currentPaneId,
        data.panes,
        data.sock_connected,
      );

      if (decision.action === "select") {
        if (currentPaneId && currentPaneId !== decision.paneId) {
          purgeClosedPaneState(currentPaneId);
        }
        setChatError(null);
        setActiveHelper(null);
        replacePaneRoute(decision.paneId);
      } else if (decision.action === "clear") {
        if (currentPaneId) {
          purgeClosedPaneState(currentPaneId);
        }
        setChat(null);
        setChatError(null);
        setActiveHelper(null);
        replacePaneRoute(null);
      }
    };

    const triggerLoadPanes = () => {
      void loadPanes();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerLoadPanes();
      }
    };
    const onOnline = () => {
      triggerLoadPanes();
    };

    loadPanesRef.current = triggerLoadPanes;
    refreshPanesOnlyRef.current = fetchPanesListOnly;
    triggerLoadPanes();
    const timer = window.setInterval(triggerLoadPanes, 4_000);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      loadPanesRef.current = null;
      refreshPanesOnlyRef.current = null;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
    };
  }, [route.embed, purgeClosedPaneState, replacePaneRoute]);

  // Lazily fetch slash commands per active pane + agent (SWR over bounded cache)
  useEffect(() => {
    if (!canFetchPaneMetadata || !route.paneId) {
      prevCommandsPaneAgentRef.current = null;
      setSlashCommands((prev) => (prev === EMPTY_COMMANDS ? prev : EMPTY_COMMANDS));
      return;
    }
    const currentPaneId = route.paneId;
    const currentAgentId = activeAgentId;
    const cacheKey = paneAgentCacheKey(currentPaneId, currentAgentId);
    const prevKey = prevCommandsPaneAgentRef.current;
    prevCommandsPaneAgentRef.current = { paneId: currentPaneId, agentId: currentAgentId };
    const isColdStartUpgrade =
      prevKey !== null &&
      prevKey.paneId === currentPaneId &&
      prevKey.agentId === null &&
      currentAgentId !== null;
    const cached = commandsCache.get(cacheKey);
    if (cached !== undefined) {
      setSlashCommands((prev) => (prev === cached ? prev : cached));
    } else if (!isColdStartUpgrade) {
      setSlashCommands((prev) => (prev === EMPTY_COMMANDS ? prev : EMPTY_COMMANDS));
    }
    const controller = new AbortController();

    void (async () => {
      try {
        const res = await fetch(
          `/api/panes/${encodeURIComponent(currentPaneId)}/commands`,
          { signal: controller.signal },
        );
        if (!res.ok) return;
        const data = (await res.json()) as CommandsResponse;
        if (
          controller.signal.aborted ||
          activePaneIdRef.current !== currentPaneId ||
          activeAgentIdRef.current !== currentAgentId ||
          !Array.isArray(data.commands)
        ) {
          return;
        }
        if (currentAgentId !== null || data.commands.length > 0) {
          commandsCache.set(cacheKey, data.commands);
        }
        setSlashCommands(data.commands);
      } catch {
        // silent fallback
      }
    })();

    return () => {
      controller.abort();
    };
  }, [route.paneId, activeAgentId, canFetchPaneMetadata, commandsCache, commandsRefreshSeq]);

  // Lazily fetch available models per active pane + agent (SWR over bounded cache)
  useEffect(() => {
    if (!canFetchPaneMetadata || !route.paneId) {
      prevModelsPaneAgentRef.current = null;
      setModelsInfo((prev) => (prev === EMPTY_MODELS ? prev : EMPTY_MODELS));
      setModelError(null);
      return;
    }
    const currentPaneId = route.paneId;
    const currentAgentId = activeAgentId;
    const cacheKey = paneAgentCacheKey(currentPaneId, currentAgentId);
    const prevKey = prevModelsPaneAgentRef.current;
    prevModelsPaneAgentRef.current = { paneId: currentPaneId, agentId: currentAgentId };
    const isColdStartUpgrade =
      prevKey !== null &&
      prevKey.paneId === currentPaneId &&
      prevKey.agentId === null &&
      currentAgentId !== null;
    const cached = modelsCache.get(cacheKey);
    if (cached !== undefined) {
      setModelsInfo((prev) => (prev === cached ? prev : cached));
    } else if (!isColdStartUpgrade) {
      setModelsInfo((prev) => (prev === EMPTY_MODELS ? prev : EMPTY_MODELS));
    }
    setModelError(null);
    const controller = new AbortController();

    void (async () => {
      try {
        const res = await fetch(
          `/api/panes/${encodeURIComponent(currentPaneId)}/models`,
          { signal: controller.signal },
        );
        if (!res.ok) return;
        const data = (await res.json()) as ModelsResponse;
        if (
          controller.signal.aborted ||
          activePaneIdRef.current !== currentPaneId ||
          activeAgentIdRef.current !== currentAgentId ||
          !Array.isArray(data.models)
        ) {
          return;
        }
        const normalized: ModelsResponse = {
          supported: Boolean(data.supported),
          models: data.models,
          ...(data.keeps ? { keeps: true } : {}),
        };
        if (
          currentAgentId !== null ||
          (normalized.supported && normalized.models.length > 0)
        ) {
          modelsCache.set(cacheKey, normalized);
        }
        setModelsInfo(normalized);
      } catch {
        // silent fallback
      }
    })();

    return () => {
      controller.abort();
    };
  }, [route.paneId, activeAgentId, canFetchPaneMetadata, modelsCache, modelsRefreshSeq]);

  // Subscribe to SSE for the active pane (SWR over bounded per-pane cache)
  useEffect(() => {
    if (!route.paneId) {
      setChat(null);
      setChatError(null);
      setSseState("connecting");
      setRefreshing(false);
      return;
    }

    const currentPaneId = route.paneId;
    const isManualRefresh = refreshReq !== null && refreshReq.paneId === currentPaneId;
    let closed = false;
    let receivedFreshChat = false;
    let refreshTimeout: number | null = null;
    const fetchController = new AbortController();

    const clearRefreshTimeout = () => {
      if (refreshTimeout !== null) {
        window.clearTimeout(refreshTimeout);
        refreshTimeout = null;
      }
    };

    const applyChatSnapshot = (incoming: ChatResponse) => {
      if (incoming.pane?.id && incoming.pane.id !== currentPaneId) return;
      receivedFreshChat = true;

      const existing = chatCache.peek(currentPaneId) ?? null;
      const merged = mergeChatDelta(existing, incoming);

      const conversationChanged =
        existing !== null && existing.conversation !== merged.conversation;
      const freshEmpty = Boolean(incoming.fresh) && merged.entries.length === 0;

      const nextSig = entriesSignature(merged.entries);
      const prev = lastSigRef.current;
      if (conversationChanged || freshEmpty) {
        scrollAnchorRef.current.stuck = true;
        pinTimelineToBottomPending(scrollAnchorRef.current);
        setShowJump(false);
        setHasNewOutput(false);
      } else if (
        hasConversationAdvanced(prev, currentPaneId, nextSig) &&
        !scrollAnchorRef.current.stuck
      ) {
        setHasNewOutput(true);
      }
      setActionError((prevErr) =>
        resolveActionErrorOnSnapshot(prevErr, prev, currentPaneId, nextSig),
      );
      lastSigRef.current = { paneId: currentPaneId, sig: nextSig };

      if (conversationChanged) {
        loadEarlierAbortRef.current?.abort();
        loadEarlierAbortRef.current = null;
        setLoadingEarlier(false);
        setWriting(null);
        setLoadEarlierError(null);
        setActiveHelper(null);
      }
      if (conversationChanged || freshEmpty) {
        setDraftConflictsByPane((prevConflicts) =>
          reconcileDraftConflictsOnSnapshot(prevConflicts, currentPaneId, {
            conversationChanged,
            freshEmpty,
          }),
        );
      }

      chatCache.set(currentPaneId, merged);
      setChat(merged);
      setChatError(null);
      setRefreshing(false);
      setPendingMessages((prevPending) =>
        reconcilePendingMessages(prevPending, currentPaneId, merged.entries, Date.now(), {
          fresh: Boolean(incoming.fresh),
          conversationChanged,
          status: merged.pane.status,
          queue: merged.queue,
          queuedCount: merged.queued_count,
        }),
      );
    };

    const cached = chatCache.get(currentPaneId) ?? null;
    setChat((prev) => (prev === cached ? prev : cached));
    if (!isManualRefresh) {
      setChatError(null);
    }

    const sseUrl = `/api/panes/${encodeURIComponent(currentPaneId)}/events`;
    const sseController = createPaneSseController({
      url: sseUrl,
      isActive: () => !closed && activePaneIdRef.current === currentPaneId,
      onStateChange: (nextState) => {
        if (closed || activePaneIdRef.current !== currentPaneId) return;
        setSseState(nextState);
      },
      onChatData: (rawData) => {
        if (closed || activePaneIdRef.current !== currentPaneId) return;
        try {
          const data = JSON.parse(rawData) as ChatResponse;
          if (closed || activePaneIdRef.current !== currentPaneId) return;
          applyChatSnapshot(data);
        } catch {
          // ignore malformed event
        }
      },
      onWritingData: (rawData) => {
        if (closed || activePaneIdRef.current !== currentPaneId) return;
        try {
          const evt = JSON.parse(rawData) as WritingEvent;
          if (closed || activePaneIdRef.current !== currentPaneId) return;
          if (typeof evt.text === "string") {
            setWriting(evt);
          }
        } catch {
          // ignore malformed writing event
        }
      },
      onServerError: (parsed) => {
        if (closed || activePaneIdRef.current !== currentPaneId) return;
        if (
          shouldIgnorePaneSseError({
            status: parsed.status,
            paneId: currentPaneId,
            closingPaneId: closingPaneIdRef.current,
          })
        ) {
          return;
        }
        if (parsed.status === 404) {
          chatCache.delete(currentPaneId);
          setChat(null);
          if (!route.embed) {
            loadPanesRef.current?.();
          }
        }
        setChatError(parsed.error);
        setRefreshing(false);
      },
    });

    if (isManualRefresh) {
      let timedOut = false;
      refreshTimeout = window.setTimeout(() => {
        timedOut = true;
        refreshTimeout = null;
        fetchController.abort();
      }, 10_000);

      void (async () => {
        try {
          const res = await fetch(
            `/api/panes/${encodeURIComponent(currentPaneId)}/chat`,
            { signal: fetchController.signal, cache: "no-store" },
          );
          if (
            closed ||
            fetchController.signal.aborted ||
            activePaneIdRef.current !== currentPaneId
          ) {
            return;
          }
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            if (
              closed ||
              fetchController.signal.aborted ||
              activePaneIdRef.current !== currentPaneId
            ) {
              return;
            }
            if (!receivedFreshChat) {
              if (res.status === 404) {
                chatCache.delete(currentPaneId);
                setChat(null);
              }
              setChatError(err.error ?? `Failed to load pane (${res.status})`);
            }
            setRefreshing(false);
            return;
          }
          const data = (await res.json()) as ChatResponse;
          if (
            closed ||
            fetchController.signal.aborted ||
            activePaneIdRef.current !== currentPaneId
          ) {
            return;
          }
          applyChatSnapshot(data);
        } catch (error) {
          if (closed || activePaneIdRef.current !== currentPaneId) return;
          if (fetchController.signal.aborted && !timedOut) return;
          if (!receivedFreshChat) {
            setChatError(timedOut ? "Request timed out" : normalizeRefreshFetchError(error));
          }
          setRefreshing(false);
        } finally {
          clearRefreshTimeout();
        }
      })();
    }

    return () => {
      closed = true;
      clearRefreshTimeout();
      fetchController.abort();
      loadEarlierAbortRef.current?.abort();
      loadEarlierAbortRef.current = null;
      setLoadingEarlier(false);
      sseController.dispose();
    };
  }, [route.paneId, chatCache, refreshReq]);

  const handleLoadEarlier = useCallback(() => {
    const currentPaneId = route.paneId;
    const beforeCursor = chat?.before;
    const currentConversation = chat?.conversation;
    if (!currentPaneId || !beforeCursor || loadingEarlier) return;

    loadEarlierAbortRef.current?.abort();
    const controller = new AbortController();
    loadEarlierAbortRef.current = controller;
    scrollAnchorRef.current.stuck = false;
    setLoadingEarlier(true);
    setLoadEarlierError(null);

    void (async () => {
      try {
        const params = new URLSearchParams({ before: beforeCursor });
        if (currentConversation) params.set("conversation", currentConversation);
        const res = await fetch(
          `/api/panes/${encodeURIComponent(currentPaneId)}/chat?${params.toString()}`,
          { signal: controller.signal, cache: "no-store" },
        );
        if (controller.signal.aborted || activePaneIdRef.current !== currentPaneId) return;
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          if (controller.signal.aborted || activePaneIdRef.current !== currentPaneId) return;
          setLoadEarlierError(err.error ?? `Failed to load earlier messages (${res.status})`);
          return;
        }
        const older = (await res.json()) as ChatResponse;
        if (controller.signal.aborted || activePaneIdRef.current !== currentPaneId) return;
        const existing = chatCache.peek(currentPaneId) ?? chat;
        if (existing) {
          const combined = prependOlderPage(existing, older);
          chatCache.set(currentPaneId, combined);
          setChat(combined);
        }
      } catch (error) {
        if (controller.signal.aborted || activePaneIdRef.current !== currentPaneId) return;
        setLoadEarlierError(
          error instanceof Error ? error.message : "Failed to load earlier messages",
        );
      } finally {
        if (loadEarlierAbortRef.current === controller) {
          loadEarlierAbortRef.current = null;
          setLoadingEarlier(false);
        }
      }
    })();
  }, [route.paneId, chat, loadingEarlier, chatCache]);

  const handleRefresh = useCallback(() => {
    const currentPaneId = route.paneId;
    if (!currentPaneId || refreshing) return;
    setRefreshing(true);
    setRefreshReq((prev) => ({
      paneId: currentPaneId,
      seq: (prev?.seq ?? 0) + 1,
    }));
    const activeMetaKey = paneAgentCacheKey(currentPaneId, activeAgentId);
    if (shouldReloadCommandsOnRefresh(slashCommands, commandsCache.peek(activeMetaKey))) {
      setCommandsRefreshSeq((n) => n + 1);
    }
    if (shouldReloadModelsOnRefresh(modelsInfo, modelsCache.peek(activeMetaKey), modelError)) {
      setModelsRefreshSeq((n) => n + 1);
    }
  }, [
    route.paneId,
    activeAgentId,
    refreshing,
    slashCommands,
    commandsCache,
    modelsInfo,
    modelsCache,
    modelError,
  ]);

  const isPaneQueueActiveById = useCallback(
    (paneId: string): boolean => {
      if (chat && chat.pane.id === paneId) {
        return isPaneQueueActive({
          status: chat.pane.status,
          queue: chat.queue,
          queuedCount: chat.queued_count,
        });
      }
      const summary = panesState?.panes.find((p) => p.id === paneId);
      if (summary) {
        return isPaneQueueActive({ status: summary.status });
      }
      const cached = chatCache.peek(paneId);
      if (cached) {
        return isPaneQueueActive({
          status: cached.pane.status,
          queue: cached.queue,
          queuedCount: cached.queued_count,
        });
      }
      return false;
    },
    [chat, panesState, chatCache],
  );
  const isPaneQueueActiveRef = useRef(isPaneQueueActiveById);
  isPaneQueueActiveRef.current = isPaneQueueActiveById;

  // Arm a cleanup timer whenever any pending message is in "queued" state so delivered
  // slash commands (/clear, /status, /cost) or orphaned prompts never stay stuck once SSE goes quiet,
  // while pausing expiry for queued-delivery messages on panes that are still working or reporting a queue.
  useEffect(() => {
    const delay = getNextPendingExpiryDelay(
      pendingMessages,
      Date.now(),
      STALE_QUEUED_MS,
      SLASH_COMMAND_QUEUED_MS,
      isPaneQueueActiveById,
    );
    if (delay === null) return;
    const timer = window.setTimeout(() => {
      setPendingMessages((prev) =>
        pruneExpiredPendingMessages(
          prev,
          Date.now(),
          STALE_QUEUED_MS,
          SLASH_COMMAND_QUEUED_MS,
          (paneId) => isPaneQueueActiveRef.current(paneId),
        ),
      );
    }, delay);
    return () => {
      window.clearTimeout(timer);
    };
  }, [pendingMessages, isPaneQueueActiveById]);

  const activePending = useMemo(
    () => getPendingForPane(pendingMessages, route.paneId),
    [pendingMessages, route.paneId],
  );
  const timelinePending = useMemo(
    () => activePending.filter((msg) => msg.delivery !== "queue"),
    [activePending],
  );
  const queuedPending = useMemo(
    () => activePending.filter((msg) => msg.delivery === "queue"),
    [activePending],
  );

  const refreshPill = useMemo(
    () =>
      getRefreshPillModel({
        paneId: route.paneId,
        sseState,
        chatError,
        refreshing,
      }),
    [route.paneId, sseState, chatError, refreshing],
  );
  const hasRefreshPill = refreshPill !== null;

  const streamingText = useMemo(
    () => shouldShowStreamingText(writing, chat),
    [writing, chat],
  );
  const compacting = useMemo(
    () => isCompactingActive(writing, chat),
    [writing, chat],
  );

  // Auto-stick scroll to bottom synchronously before paint when near bottom,
  // and anchor synchronously if dock strips changed timeline height in the same commit.
  useLayoutEffect(() => {
    if (activeHelper) return;
    const el = timelineRef.current;
    if (!el) return;
    const res = syncTimelineBottomOnContentChange(el, scrollAnchorRef.current);
    setShowJump(res.showJump);
    if (res.clearNewOutput) {
      setHasNewOutput(false);
    }
  }, [
    activeHelper,
    route.paneId,
    chat,
    activePending.length,
    hasRefreshPill,
    streamingText,
    compacting,
  ]);

  const handleScroll = () => {
    const el = timelineRef.current;
    if (!el) return;
    const res = handleTimelineScroll(el, scrollAnchorRef.current);
    setShowJump(res.showJump);
    if (res.clearNewOutput) {
      setHasNewOutput(false);
    }
  };

  const handleTimelineTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    suppressCompatClickRef.current = null;
    timelineMouseDownRef.current = null;
    if (e.touches.length !== 1) {
      timelineTouchRef.current = {
        touchId: -1,
        startX: 0,
        startY: 0,
        moved: true,
        blurred: false,
        multiTouch: true,
      };
      return;
    }
    const touch = e.touches[0];
    if (!touch) return;
    timelineTouchRef.current = createTouchGesture(
      touch.identifier,
      touch.clientX,
      touch.clientY,
    );
  };

  const handleTimelineTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const gesture = timelineTouchRef.current;
    if (!gesture) return;
    if (e.touches.length !== 1 || gesture.multiTouch) {
      timelineTouchRef.current = { ...gesture, multiTouch: true, moved: true };
      return;
    }
    const touch =
      Array.from(e.touches).find((t) => t.identifier === gesture.touchId) ?? e.touches[0];
    if (!touch) return;
    const { gesture: nextGesture, shouldBlurForScroll } = advanceTouchGesture(
      gesture,
      touch.clientX,
      touch.clientY,
    );
    timelineTouchRef.current = nextGesture;
    if (shouldBlurForScroll) {
      blurFocusedComposerInput(document.activeElement);
    }
  };

  const handleTimelineTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const gesture = timelineTouchRef.current;
    if (!gesture) return;
    if (e.touches.length > 0) {
      timelineTouchRef.current = { ...gesture, multiTouch: true, moved: true };
      return;
    }

    const endTouch =
      Array.from(e.changedTouches).find((t) => t.identifier === gesture.touchId) ??
      e.changedTouches[0];
    let finalGesture = gesture;
    if (endTouch && !gesture.multiTouch) {
      const { gesture: nextGesture, shouldBlurForScroll } = advanceTouchGesture(
        gesture,
        endTouch.clientX,
        endTouch.clientY,
      );
      finalGesture = nextGesture;
      if (shouldBlurForScroll) {
        blurFocusedComposerInput(document.activeElement);
      }
    }

    const didDrag = finalGesture.moved || finalGesture.multiTouch;
    const selectionText = window.getSelection?.()?.toString() ?? "";
    const hadSelection = selectionText.trim().length > 0;
    if (!finalGesture.blurred && !didDrag) {
      if (
        shouldDismissKeyboardOnTimelineTap({
          activeElement: document.activeElement,
          target: e.target,
          selectionText,
          didDrag: false,
          boundary: timelineRef.current,
        })
      ) {
        blurFocusedComposerInput(document.activeElement);
      }
    }

    if (didDrag || hadSelection) {
      suppressCompatClickRef.current = {
        x: endTouch ? endTouch.clientX : finalGesture.startX,
        y: endTouch ? endTouch.clientY : finalGesture.startY,
        expiresAt: Date.now() + 400,
      };
    }
    timelineTouchRef.current = null;
  };

  const handleTimelineTouchCancel = () => {
    const gesture = timelineTouchRef.current;
    if (gesture) {
      suppressCompatClickRef.current = {
        x: gesture.startX,
        y: gesture.startY,
        expiresAt: Date.now() + 400,
      };
    }
    timelineTouchRef.current = null;
  };

  const handleTimelineMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    timelineMouseDownRef.current = {
      x: e.clientX,
      y: e.clientY,
      at: Date.now(),
    };
  };

  const handleTimelineClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const now = Date.now();
    const suppress = suppressCompatClickRef.current;
    if (suppress) {
      suppressCompatClickRef.current = null;
      if (
        now <= suppress.expiresAt &&
        Math.hypot(e.clientX - suppress.x, e.clientY - suppress.y) <= 24
      ) {
        timelineMouseDownRef.current = null;
        return;
      }
    }

    const down = timelineMouseDownRef.current;
    timelineMouseDownRef.current = null;
    const didMouseDrag =
      down !== null &&
      now - down.at < 5_000 &&
      isTouchDrag(e.clientX - down.x, e.clientY - down.y);
    const selectionText = window.getSelection?.()?.toString() ?? "";

    if (
      shouldDismissKeyboardOnTimelineTap({
        activeElement: document.activeElement,
        target: e.target,
        selectionText,
        didDrag: didMouseDrag,
        boundary: timelineRef.current,
      })
    ) {
      blurFocusedComposerInput(document.activeElement);
    }
  };

  const jumpToBottom = () => {
    const el = timelineRef.current;
    if (!el) return;
    stopScrollMomentum(el);
    beginJumpToBottom(el, scrollAnchorRef.current);
    setShowJump(false);
    setHasNewOutput(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const transmitPending = useCallback(
    async (
      paneId: string,
      pendingId: string,
      text: string,
      opts?: { conversation?: string | null; over?: string | boolean },
    ) => {
      try {
        const payload: Record<string, unknown> = { text };
        if (opts?.conversation) payload.conversation = opts.conversation;
        if (opts?.over !== undefined) payload.over = opts.over;
        const res = await fetch(`/api/panes/${encodeURIComponent(paneId)}/send`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as Partial<ApiErrorResponse>;
          const errMsg = err.error ?? `Failed to send (${res.status})`;
          if (err.code === "draft") {
            setDraftConflictsByPane((prev) =>
              setPaneDraftConflict(prev, paneId, {
                pendingId,
                text,
                terminalDraft: err.draft ?? "",
              }),
            );
            setPendingMessages((prev) =>
              markPendingDraftConflict(prev, paneId, pendingId, errMsg),
            );
            return;
          }
          setPendingMessages((prev) =>
            markPendingFailed(prev, pendingId, errMsg, err.code),
          );
          return;
        }
        const data = (await res.json().catch(() => ({}))) as Partial<SendMessageResponse>;
        setDraftConflictsByPane((prev) =>
          clearPaneDraftConflictByPendingId(prev, pendingId, paneId),
        );
        const latestChat = chatCache.peek(paneId);
        const latestActiveQueue = isPaneQueueActive(
          latestChat
            ? {
                status: latestChat.pane.status,
                queue: latestChat.queue,
                queuedCount: latestChat.queued_count,
              }
            : null,
        );
        const nextDelivery: PendingMessageDelivery | undefined =
          data.queued === true
            ? "queue"
            : !latestActiveQueue
              ? "direct"
              : undefined;
        setPendingMessages((prev) =>
          markPendingQueued(prev, pendingId, Date.now(), nextDelivery),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to send";
        setPendingMessages((prev) => markPendingFailed(prev, pendingId, message));
      }
    },
    [chatCache],
  );

  const handleSend = (overrideText?: string) => {
    const paneId = route.paneId;
    if (!paneId || !paneHasAgent) return;
    const text = (overrideText ?? draftRef.current).trim();
    if (!text) return;
    if (
      sendTickGuardRef.current &&
      sendTickGuardRef.current.paneId === paneId &&
      sendTickGuardRef.current.text === text
    ) {
      return;
    }
    sendTickGuardRef.current = { paneId, text };

    const entries = chat?.pane.id === paneId ? chat.entries : [];
    const conversation = chat?.pane.id === paneId ? chat.conversation : null;
    const paneStatus =
      (chat?.pane.id === paneId ? chat.pane.status : null) ??
      panesState?.panes.find((p) => p.id === paneId)?.status ??
      null;
    const hasReplyTo = Boolean(chat?.pane.id === paneId && chat.reply_to?.trim());
    const delivery: PendingMessageDelivery =
      paneStatus === "working" && !hasReplyTo ? "queue" : "direct";
    const pending = createPendingMessage(paneId, text, entries, Date.now(), undefined, delivery);

    draftRef.current = "";
    setDraft("");
    writeStoredDraft(paneId, "", draftsRef.current);
    const prevConflictPendingId =
      getPaneDraftConflict(draftConflictsByPane, paneId)?.pendingId ?? null;
    setActionError(null);
    setDraftConflictsByPane((prev) => setPaneDraftConflict(prev, paneId, null));
    setPendingMessages((prev) => [
      ...dismissPaneDraftConflictPending(prev, paneId, prevConflictPendingId),
      pending,
    ]);

    pinTimelineToBottomPending(scrollAnchorRef.current);
    setShowJump(false);
    setHasNewOutput(false);
    requestAnimationFrame(() => {
      const el = timelineRef.current;
      if (el) {
        snapTimelineToBottom(el, scrollAnchorRef.current);
      }
    });

    void transmitPending(paneId, pending.id, text, { conversation });
  };

  const handleRetryPending = useCallback(
    (pendingId: string) => {
      const target = pendingMessages.find((m) => m.id === pendingId);
      if (!target) return;
      const entries = chat?.pane.id === target.paneId ? chat.entries : [];
      const conversation = chat?.pane.id === target.paneId ? chat.conversation : null;
      setActionError(null);
      setDraftConflictsByPane((prev) =>
        clearPaneDraftConflictByPendingId(prev, pendingId, target.paneId),
      );
      setPendingMessages((prev) => markPendingRetrying(prev, pendingId, entries));
      void transmitPending(target.paneId, target.id, target.text, { conversation });
    },
    [chat, pendingMessages, transmitPending],
  );

  const handleOverrideDraft = useCallback(() => {
    const conflict = activeDraftConflict;
    const paneId = route.paneId;
    if (!conflict || !paneId) return;
    const entries = chat?.pane.id === paneId ? chat.entries : [];
    const conversation = chat?.pane.id === paneId ? chat.conversation : null;
    const overValue = conflict.terminalDraft || true;
    setDraftConflictsByPane((prev) => setPaneDraftConflict(prev, paneId, null));
    setActionError(null);
    if (conflict.pendingId && pendingMessages.some((m) => m.id === conflict.pendingId)) {
      setPendingMessages((prev) => markPendingRetrying(prev, conflict.pendingId!, entries));
      void transmitPending(paneId, conflict.pendingId, conflict.text, {
        conversation,
        over: overValue,
      });
    } else {
      const paneStatus =
        (chat?.pane.id === paneId ? chat.pane.status : null) ??
        panesState?.panes.find((p) => p.id === paneId)?.status ??
        null;
      const hasReplyTo = Boolean(chat?.pane.id === paneId && chat.reply_to?.trim());
      const delivery: PendingMessageDelivery =
        paneStatus === "working" && !hasReplyTo ? "queue" : "direct";
      const pending = createPendingMessage(
        paneId,
        conflict.text,
        entries,
        Date.now(),
        undefined,
        delivery,
      );
      setPendingMessages((prev) => [...prev, pending]);
      void transmitPending(paneId, pending.id, conflict.text, {
        conversation,
        over: overValue,
      });
    }
  }, [activeDraftConflict, route.paneId, chat, panesState, pendingMessages, transmitPending]);

  const handleDismissPending = useCallback((pendingId: string) => {
    setDraftConflictsByPane((prev) => clearPaneDraftConflictByPendingId(prev, pendingId));
    setPendingMessages((prev) => dismissPendingMessage(prev, pendingId));
  }, []);

  const handleDismissDraftConflict = useCallback(() => {
    const conflict = activeDraftConflict;
    const paneId = route.paneId;
    if (!conflict || !paneId) return;
    setDraftConflictsByPane((prev) => setPaneDraftConflict(prev, paneId, null));
    if (conflict.pendingId) {
      setPendingMessages((prev) => dismissPendingMessage(prev, conflict.pendingId!));
    }
    if (draftRef.current.trim().length === 0 && conflict.text.length > 0) {
      draftRef.current = conflict.text;
      sendTickGuardRef.current = null;
      setDraft(conflict.text);
      writeStoredDraft(paneId, conflict.text, draftsRef.current);
    }
  }, [activeDraftConflict, route.paneId]);

  const handleReadNow = useCallback(async () => {
    const targetPaneId = route.paneId;
    if (!targetPaneId || readNowBusy) return;
    setReadNowBusyPaneId(targetPaneId);
    setActionError(null);
    try {
      const conversation = chat?.pane.id === targetPaneId ? chat.conversation : null;
      const res = await fetch(`/api/panes/${encodeURIComponent(targetPaneId)}/now`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(conversation ? { conversation } : {}),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        if (activePaneIdRef.current === targetPaneId) {
          setActionError(err.error ?? `Failed to read queued messages (${res.status})`);
        }
      }
    } catch (error) {
      if (activePaneIdRef.current === targetPaneId) {
        setActionError(error instanceof Error ? error.message : "Failed to read queued messages");
      }
    } finally {
      setReadNowBusyPaneId((prev) => (prev === targetPaneId ? null : prev));
    }
  }, [route.paneId, readNowBusy, chat]);

  const handleAction = async (payload: ActionRequest): Promise<boolean> => {
    const targetPaneId = route.paneId;
    if (!targetPaneId || actionBusy) return false;
    setActionBusyPaneId(targetPaneId);
    setActionError(null);
    try {
      const conversation = chat?.pane.id === targetPaneId ? chat.conversation : null;
      const bodyPayload: ActionRequest = {
        ...payload,
        ...(conversation && !payload.conversation ? { conversation } : {}),
      };
      const res = await fetch(`/api/panes/${encodeURIComponent(targetPaneId)}/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bodyPayload),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        if (activePaneIdRef.current === targetPaneId) {
          setActionError(err.error ?? `Action failed (${res.status})`);
        }
        return false;
      }
      return true;
    } catch (error) {
      if (activePaneIdRef.current === targetPaneId) {
        setActionError(error instanceof Error ? error.message : "Action failed");
      }
      return false;
    } finally {
      setActionBusyPaneId((prev) => (prev === targetPaneId ? null : prev));
    }
  };

  const handleChangeModel = useCallback(
    async (req: ModelChangeRequest): Promise<boolean> => {
      const targetPaneId = route.paneId;
      if (!targetPaneId || modelBusy) return false;
      setModelBusyPaneId(targetPaneId);
      setModelError(null);
      try {
        const cachedForConv = chatCache.peek(targetPaneId);
        const conversation = cachedForConv?.conversation ?? undefined;
        const bodyReq: ModelChangeRequest = {
          ...req,
          ...(conversation && !req.conversation ? { conversation } : {}),
        };
        const res = await fetch(`/api/panes/${encodeURIComponent(targetPaneId)}/model`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(bodyReq),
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
          const cached = chatCache.peek(targetPaneId);
          if (cached) {
            chatCache.set(targetPaneId, {
              ...cached,
              runs: { ...cached.runs, ...data.runs },
            });
          }
          if (activePaneIdRef.current === targetPaneId) {
            setChat((prev) =>
              prev && prev.pane.id === targetPaneId
                ? { ...prev, runs: { ...prev.runs, ...data.runs } }
                : prev,
            );
          }
        }
        return true;
      } catch (error) {
        if (activePaneIdRef.current === targetPaneId) {
          setModelError(error instanceof Error ? error.message : "Failed to switch model");
        }
        return false;
      } finally {
        setModelBusyPaneId((prev) => (prev === targetPaneId ? null : prev));
      }
    },
    [route.paneId, modelBusy, chatCache],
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

  // Group panes by sanitized workspace label, overlaying live SSE fields on the active pane
  const groupedPanes = useMemo(() => {
    const groups = new Map<
      string,
      Array<{ pane: PaneSummary; display: ReturnType<typeof formatPaneDisplay> }>
    >();
    for (const rawPane of panesState?.panes ?? []) {
      const pane = overlayLivePane(rawPane, liveChatPane);
      const display = formatPaneDisplay(pane);
      const list = groups.get(display.workspaceLabel) ?? [];
      list.push({ pane, display });
      groups.set(display.workspaceLabel, list);
    }
    return [...groups.entries()];
  }, [panesState?.panes, liveChatPane]);

  const activeDisplay = useMemo(
    () => (activePane ? formatPaneDisplay(activePane) : null),
    [activePane],
  );

  const orderedPaneIds = useMemo(
    () => flattenGroupedPaneIds(groupedPanes),
    [groupedPanes],
  );

  const canManageTabs = canManageDesktopTabs({
    embed: route.embed,
    panesState,
    unsupported: tabManagementUnsupported,
  });

  useEffect(() => {
    if (!canManageTabs) {
      setNewPaneOpen(false);
      setNewPaneTarget(null);
      setConfirmClosePaneId(null);
    }
  }, [canManageTabs]);

  useEffect(() => {
    if (
      confirmClosePaneId &&
      !(panesState?.panes ?? []).some((p) => p.id === confirmClosePaneId)
    ) {
      setConfirmClosePaneId(null);
    }
  }, [confirmClosePaneId, panesState?.panes]);

  const handleCloseNewPaneModal = useCallback(() => {
    setNewPaneOpen(false);
    setNewPaneTarget(null);
  }, []);

  const handleOpenNewPaneModal = useCallback(() => {
    if (!canManageTabs) return;
    setDrawerOpen(false);
    setActiveHelper(null);
    setConfirmClosePaneId(null);
    setSidebarError(null);
    setNewPaneTarget(null);
    setNewPaneOpen(true);
  }, [canManageTabs]);

  const handleOpenWorkspaceNewPaneModal = useCallback(
    (target: WorkspaceNewTabTarget) => {
      if (!canManageTabs) return;
      setDrawerOpen(false);
      setActiveHelper(null);
      setConfirmClosePaneId(null);
      setSidebarError(null);
      setNewPaneTarget(target);
      setNewPaneOpen(true);
    },
    [canManageTabs],
  );

  const handlePaneCreated = useCallback(
    async (res: CreatePaneResponse, previousPaneIds?: ReadonlySet<string>) => {
      const baselinePaneIds =
        previousPaneIds ??
        new Set((panesStateRef.current?.panes ?? []).map((p) => p.id));
      const freshData = refreshPanesOnlyRef.current
        ? await refreshPanesOnlyRef.current()
        : await fetchPanesWithOfflineFallback(fetch, () => panesStateRef.current);
      const targetId = resolveNewPaneId({
        createdId: res.id,
        previousPaneIds: baselinePaneIds,
        nextPanes: freshData.panes,
      });
      setNewPaneOpen(false);
      setNewPaneTarget(null);
      setSidebarError(null);
      setConfirmClosePaneId(null);
      if (targetId) {
        navigatePane(targetId);
        window.requestAnimationFrame(() => {
          composerFocusRef.current?.();
        });
      }
    },
    [navigatePane],
  );

  const handleConfirmClosePane = useCallback(
    async (paneId: string) => {
      if (closingPaneIdRef.current) return;
      const prevOrderedIds = [...orderedPaneIds];

      closingPaneIdRef.current = paneId;
      setClosingPaneId(paneId);
      setSidebarError(null);
      try {
        const res = await fetch(`/api/panes/${encodeURIComponent(paneId)}`, {
          method: "DELETE",
        });
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { error?: string };
          if (res.status === 501) {
            setTabManagementUnsupported(true);
          }
          setSidebarError(errBody.error ?? `Failed to close tab (${res.status})`);
          setConfirmClosePaneId(null);
          return;
        }
        const data = (await res.json().catch(() => ({ ok: true, fallback_id: "" }))) as Partial<ClosePaneResponse>;

        purgeClosedPaneState(paneId);
        setConfirmClosePaneId((prev) => (prev === paneId ? null : prev));

        if (activePaneIdRef.current === paneId) {
          draftRef.current = "";
          sendTickGuardRef.current = null;
          setDraft("");
          setActiveHelper(null);
        }

        const freshData = refreshPanesOnlyRef.current
          ? await refreshPanesOnlyRef.current()
          : await fetchPanesWithOfflineFallback(fetch, () => panesStateRef.current);

        const nav = resolvePostCloseTarget({
          closedPaneId: paneId,
          activePaneId: activePaneIdRef.current,
          fallbackId: data.fallback_id ?? "",
          previousOrderedIds: prevOrderedIds,
          nextPanes: freshData.panes,
        });
        if (nav.action === "select") {
          setChatError(null);
          setActiveHelper(null);
          replacePaneRoute(nav.paneId);
        } else if (nav.action === "clear") {
          setChat(null);
          setChatError(null);
          setActiveHelper(null);
          replacePaneRoute(null);
        }
      } catch (err) {
        setSidebarError(err instanceof Error ? err.message : "Failed to close tab");
        setConfirmClosePaneId(null);
      } finally {
        if (closingPaneIdRef.current === paneId) {
          closingPaneIdRef.current = null;
        }
        setClosingPaneId((prev) => (prev === paneId ? null : prev));
      }
    },
    [orderedPaneIds, purgeClosedPaneState, replacePaneRoute],
  );

  const handleRequestClosePane = useCallback(
    (pane: PaneSummary) => {
      if (closingPaneId) return;
      setSidebarError(null);
      if (requiresCloseConfirmation(pane.status)) {
        setConfirmClosePaneId(pane.id);
        return;
      }
      setConfirmClosePaneId(null);
      void handleConfirmClosePane(pane.id);
    },
    [closingPaneId, handleConfirmClosePane],
  );

  const hasBlockedPane = useMemo(() => {
    if (activePane?.status === "blocked") return true;
    return Boolean(
      panesState?.panes.some((pane) => overlayLivePane(pane, liveChatPane).status === "blocked"),
    );
  }, [activePane?.status, panesState?.panes, liveChatPane]);

  const currentHelperTask = activeHelper
    ? chat?.tasks?.find((t) => t.id === activeHelper.id) ?? activeHelper
    : null;

  const mainDropDisabled =
    !route.paneId || !paneHasAgent || Boolean(currentHelperTask) || newPaneOpen;

  // Dynamic desktop document.title: blocked indicator + active pane title + node name
  useEffect(() => {
    if (route.embed) return;
    document.title = formatDocumentTitle({
      activeTitle: activeDisplay?.title ?? null,
      node: panesState?.node ?? null,
      hasBlockedPane,
    });
  }, [route.embed, activeDisplay?.title, panesState?.node, hasBlockedPane]);

  // Desktop keyboard shortcuts: Cmd/Ctrl+B (sidebar toggle), Alt+N (new tab), Alt+ArrowUp/Down (pane switching)
  useEffect(() => {
    if (route.embed) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const keyCode = (e as KeyboardEvent & { keyCode?: number }).keyCode;
      if (e.defaultPrevented || e.isComposing || keyCode === 229 || e.key === "Process") {
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        if (window.innerWidth > 768) {
          setSidebarCollapsed((prev) => !prev);
        } else {
          setDrawerOpen((prev) => !prev);
        }
        return;
      }

      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key.toLowerCase() === "n" || e.code === "KeyN")
      ) {
        if (!canManageTabs || newPaneOpen || activeHelper) return;
        if (isEditableElement(resolveElementFromTarget(e.target))) return;
        if (document.querySelector('[role="dialog"], [role="listbox"]') !== null) return;
        e.preventDefault();
        handleOpenNewPaneModal();
        return;
      }

      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key === "ArrowUp" || e.key === "ArrowDown")
      ) {
        if (activeHelper || drawerOpen || newPaneOpen || orderedPaneIds.length <= 1) return;
        if (document.querySelector('[role="dialog"], [role="listbox"]') !== null) return;
        const direction = e.key === "ArrowUp" ? -1 : 1;
        const nextId = cycleAdjacentPaneId(orderedPaneIds, route.paneId, direction);
        if (nextId && nextId !== route.paneId) {
          e.preventDefault();
          navigatePane(nextId);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    route.embed,
    route.paneId,
    canManageTabs,
    newPaneOpen,
    activeHelper,
    drawerOpen,
    orderedPaneIds,
    navigatePane,
    handleOpenNewPaneModal,
  ]);

  // Reset desktop main drop state on pane change, disabled state, or canceled drag
  useEffect(() => {
    mainDragDepthRef.current = 0;
    setMainDragging(false);
  }, [route.paneId, mainDropDisabled, route.embed]);

  useEffect(() => {
    if (route.embed) return;
    const resetDrag = () => {
      mainDragDepthRef.current = 0;
      setMainDragging(false);
    };
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("blur", resetDrag);
    return () => {
      window.removeEventListener("dragend", resetDrag);
      window.removeEventListener("blur", resetDrag);
    };
  }, [route.embed]);

  const handleShellDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (route.embed || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
  };

  const handleShellDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (route.embed || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    mainDragDepthRef.current = 0;
    setMainDragging(false);
  };

  const handleMainDragEnter = (e: React.DragEvent<HTMLElement>) => {
    if (route.embed || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (mainDropDisabled) return;
    mainDragDepthRef.current += 1;
    setMainDragging(true);
  };

  const handleMainDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (route.embed || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = mainDropDisabled ? "none" : "copy";
  };

  const handleMainDragLeave = (e: React.DragEvent<HTMLElement>) => {
    if (route.embed || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (mainDropDisabled) return;
    mainDragDepthRef.current = Math.max(0, mainDragDepthRef.current - 1);
    if (mainDragDepthRef.current === 0) {
      setMainDragging(false);
    }
  };

  const handleMainDrop = (e: React.DragEvent<HTMLElement>) => {
    if (route.embed) return;
    const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (files.length === 0 && !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    mainDragDepthRef.current = 0;
    setMainDragging(false);
    if (!mainDropDisabled && files.length > 0) {
      composerUploadRef.current?.(files);
    }
  };

  const daemonOffline = Boolean(panesState && !panesState.sock_connected);
  const showLoadingPlaceholder = useDelayedLoadingPlaceholder({
    paneId: route.paneId,
    hasChat: chat !== null,
    chatError,
    daemonOffline,
  });

  const hasTimelineContent =
    (chat !== null && chat.entries.length > 0) ||
    timelinePending.length > 0 ||
    Boolean(streamingText) ||
    compacting ||
    Boolean(chat?.runs?.recap);

  const renderEmptyState = () => {
    const kind = resolveEmptyStateKind({
      paneId: route.paneId,
      chat,
      chatError,
      daemonOffline,
      showLoadingPlaceholder,
    });
    switch (kind) {
      case "error":
        return (
          <div className="empty-state">
            <h2>Unable to load pane</h2>
            <p>{chatError}</p>
          </div>
        );
      case "daemon-offline":
        return (
          <div className="empty-state">
            <h2>Daemon socket offline</h2>
            <p>
              {panesState?.error ||
                "Start tunn.sh daemon to list active panes and chat transcripts."}
            </p>
          </div>
        );
      case "no-pane":
        return (
          <div className="empty-state">
            <h2>No pane selected</h2>
            <p>Select an active pane from the sidebar to view its conversation.</p>
          </div>
        );
      case "loading-hidden":
        return null;
      case "loading":
        return (
          <div className="empty-state">
            <p>Loading conversation…</p>
          </div>
        );
      case "no-agent":
        return (
          <div className="empty-state">
            <h2>Plain terminal pane</h2>
            <p>
              No coding agent detected in this pane. Start Claude Code, Codex, or another supported
              agent to see a structured chat stream here.
            </p>
          </div>
        );
      case "cloud":
        return (
          <div className="empty-state">
            <h2>Cloud session</h2>
            <p>
              {activePane?.agent?.name ?? "This agent"} is running a remote cloud session with no
              local transcript on this machine.
            </p>
          </div>
        );
      case "no-transcript":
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
      case "empty-conversation":
        return (
          <div className="empty-state">
            <h2>Conversation is empty</h2>
            <p>Send a message below to continue.</p>
          </div>
        );
    }
  };

  const brandLabel = panesState?.node || "tunn-chat";

  return (
    <div
      className={`shell${route.embed ? " embed" : ""}${!route.embed && sidebarCollapsed ? " sidebar-collapsed" : ""}`}
      onDragOver={route.embed ? undefined : handleShellDragOver}
      onDrop={route.embed ? undefined : handleShellDrop}
    >
      {!route.embed && (
        <>
          <div
            className={`drawer-backdrop${drawerOpen ? " open" : ""}`}
            onClick={() => setDrawerOpen(false)}
          />
          <aside
            className={`sidebar${drawerOpen ? " open" : ""}${sidebarCollapsed ? " collapsed" : ""}`}
            aria-label="Panes"
          >
            <div className="sidebar-header">
              <div
                className="brand"
                title={panesState?.node ? `${panesState.node} · tunn-chat` : "tunn-chat"}
              >
                <span className="brand-mark" />
                <span className="brand-name">{brandLabel}</span>
              </div>
              <div className="sidebar-header-right">
                <span
                  className={`muxer-label${panesState && !panesState.sock_connected ? " offline" : ""}`}
                >
                  {panesState
                    ? panesState.sock_connected
                      ? panesState.muxer || "connected"
                      : "offline"
                    : "…"}
                </span>
                {canManageTabs && (
                  <button
                    type="button"
                    className="icon-btn sidebar-new-btn"
                    aria-label="New tab"
                    title="New tab (Alt+N)"
                    onClick={handleOpenNewPaneModal}
                  >
                    <PlusIcon size={15} />
                  </button>
                )}
              </div>
            </div>

            {sidebarError && (
              <div className="sidebar-error" role="alert">
                <span className="sidebar-error-text">{sidebarError}</span>
                <button
                  type="button"
                  className="sidebar-error-dismiss"
                  aria-label="Dismiss error"
                  onClick={() => setSidebarError(null)}
                >
                  <XIcon size={12} />
                </button>
              </div>
            )}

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
                    <SidebarGroupHeader
                      groupName={groupName}
                      canManageTabs={canManageTabs}
                      onNewTab={() =>
                        handleOpenWorkspaceNewPaneModal(
                          resolveWorkspaceNewTabTarget(
                            groupName,
                            items.map((item) => item.pane),
                            route.paneId,
                          ),
                        )
                      }
                    />
                    {items.map(({ pane, display }) => {
                      const selected = pane.id === route.paneId;
                      const confirmingClose = canManageTabs && confirmClosePaneId === pane.id;
                      const closing = closingPaneId === pane.id;
                      return (
                        <div
                          key={pane.id}
                          className={`pane-row${selected ? " selected" : ""}${confirmingClose ? " confirming-close" : ""}${closing ? " is-closing" : ""}${canManageTabs ? " manageable" : ""}`}
                        >
                          <div className="pane-row-main">
                            <button
                              type="button"
                              className={`pane-item${selected ? " selected" : ""}`}
                              title={formatPaneTooltip(pane, display)}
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
                            {canManageTabs && !confirmingClose && (
                              <button
                                type="button"
                                className="pane-close-btn"
                                aria-label={`Close ${display.title}`}
                                title="Close tab"
                                disabled={Boolean(closingPaneId)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleRequestClosePane(pane);
                                }}
                              >
                                {closing ? <SpinnerIcon size={13} /> : <XIcon size={13} />}
                              </button>
                            )}
                          </div>
                          {confirmingClose && (
                            <div
                              className="pane-close-confirm"
                              role="group"
                              aria-label={`Confirm closing ${display.title}`}
                            >
                              <span className="pane-close-confirm-text">
                                {pane.status === "blocked"
                                  ? "Waiting for input — close tab?"
                                  : "Agent is working — close tab?"}
                              </span>
                              <div className="pane-close-confirm-actions">
                                <button
                                  type="button"
                                  className="pane-confirm-btn pane-confirm-danger"
                                  disabled={Boolean(closingPaneId)}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleConfirmClosePane(pane.id);
                                  }}
                                >
                                  {closing ? <SpinnerIcon size={12} /> : "Close anyway"}
                                </button>
                                <button
                                  type="button"
                                  className="pane-confirm-btn"
                                  disabled={Boolean(closingPaneId)}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setConfirmClosePaneId(null);
                                  }}
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </aside>
        </>
      )}

      <main
        ref={mainRef}
        className="main"
        onDragEnter={route.embed ? undefined : handleMainDragEnter}
        onDragOver={route.embed ? undefined : handleMainDragOver}
        onDragLeave={route.embed ? undefined : handleMainDragLeave}
        onDrop={route.embed ? undefined : handleMainDrop}
      >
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
              <button
                type="button"
                className="icon-btn sidebar-toggle-btn"
                aria-label={sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
                aria-expanded={!sidebarCollapsed}
                title={sidebarCollapsed ? "Show sidebar (⌘B / Ctrl+B)" : "Hide sidebar (⌘B / Ctrl+B)"}
                onClick={() => setSidebarCollapsed((v) => !v)}
              >
                <PanelLeftIcon size={16} />
              </button>
              <span className="topbar-title">{activeDisplay?.title ?? "tunn-chat"}</span>
              {(() => {
                const headerParts = [...(activeDisplay?.headerMeta ?? [])];
                if (typeof chat?.worked === "number" && chat.worked >= 1_000) {
                  headerParts.push(`${formatDuration(Math.round(chat.worked / 1_000))} worked`);
                }
                if (headerParts.length === 0) return null;
                return (
                  <span className="topbar-meta" title={activePane?.cwd || undefined}>
                    · {headerParts.join(" · ")}
                  </span>
                );
              })()}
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

        <div className="timeline-wrap">
          <div
            className={`timeline${refreshPill ? " has-refresh-pill" : ""}`}
            ref={timelineRef}
            onScroll={handleScroll}
            onTouchStart={handleTimelineTouchStart}
            onTouchMove={handleTimelineTouchMove}
            onTouchEnd={handleTimelineTouchEnd}
            onTouchCancel={handleTimelineTouchCancel}
            onMouseDown={handleTimelineMouseDown}
            onClick={handleTimelineClick}
          >
            {hasTimelineContent ? (
              <TimelineList
                key={route.paneId ?? "none"}
                entries={chat?.entries ?? []}
                status={activePane?.status ?? "idle"}
                statusMsg={activePane?.status_msg}
                paneId={route.paneId}
                conversation={chat?.conversation ?? null}
                cwd={activePane?.cwd}
                embed={route.embed}
                scrollContainerRef={timelineRef}
                scrollAnchorStateRef={scrollAnchorRef}
                onPrependAnchored={handlePrependAnchored}
                pendingMessages={timelinePending}
                draftConflictPendingId={activeDraftConflict?.pendingId ?? null}
                onRetryPending={handleRetryPending}
                onDismissPending={handleDismissPending}
                hasMoreBefore={Boolean(chat?.before)}
                loadingEarlier={loadingEarlier}
                loadEarlierError={loadEarlierError}
                onLoadEarlier={handleLoadEarlier}
                streamingText={streamingText}
                compacting={compacting}
                recap={chat?.runs?.recap ?? null}
              />
            ) : (
              renderEmptyState()
            )}
          </div>
          <TimelineFloatBar
            refreshPill={refreshPill}
            refreshing={refreshing}
            onRefresh={handleRefresh}
            showJump={showJump}
            hasNewOutput={hasNewOutput}
            onJumpToBottom={jumpToBottom}
          />
        </div>

        {chat?.question && (
          <QuestionBar
            key={`question:${route.paneId ?? "none"}:${chat?.conversation ?? ""}`}
            question={chat.question}
            busy={actionBusy}
            embed={route.embed}
            onSelect={(optionId) => void handleAction({ option_id: optionId })}
            onSubmitMulti={(options, text) =>
              handleAction({
                options,
                ...(text ? { answer_text: text } : {}),
              })
            }
            onSubmitText={handleQuestionSubmitText}
            onBack={() => void handleAction({ back: true })}
            onSkip={() => void handleAction({ skip: true })}
            onSendScreenKey={(key) => void handleAction({ screen_key: key })}
          />
        )}

        <Composer
          paneId={route.paneId}
          conversation={chat?.conversation ?? null}
          draft={draft}
          status={activePane?.status ?? null}
          runs={chat?.runs}
          goal={chat?.goal ?? null}
          plan={chat?.plan ?? null}
          tasks={chat?.tasks ?? []}
          pages={chat?.pages ?? []}
          worked={chat?.worked}
          workedWhole={chat?.worked_whole}
          workedBytes={chat?.worked_bytes}
          suggestion={chat?.suggestion ?? null}
          queue={chat?.queue}
          queuedCount={chat?.queued_count}
          pendingQueued={queuedPending}
          draftConflictPendingId={activeDraftConflict?.pendingId ?? null}
          canReadNow={Boolean(chat?.now)}
          queueClears={Boolean(chat?.clears)}
          readNowBusy={readNowBusy}
          replyTo={chat?.reply_to ?? null}
          asidesCount={chat?.asides ?? 0}
          scrolledUp={Boolean(chat?.scrolled_up)}
          beside={Boolean(chat?.beside)}
          draftConflict={activeDraftConflict}
          commands={slashCommands}
          models={modelsInfo.models}
          modelsKeeps={Boolean(modelsInfo.keeps)}
          modelBusy={modelBusy}
          modelError={modelError}
          sending={false}
          actionBusy={actionBusy}
          sendError={actionError}
          noAgent={!paneHasAgent}
          embed={route.embed}
          tabCount={route.tabCount}
          uploadRef={composerUploadRef}
          focusRef={composerFocusRef}
          clearAttachmentsRef={composerClearAttachmentsRef}
          externalDragging={!route.embed && mainDragging && !mainDropDisabled}
          dropManagedExternally={!route.embed}
          onChangeDraft={handleDraftChange}
          onSend={handleSend}
          onInterrupt={() => void handleAction({ interrupt: true })}
          onReadNow={() => void handleReadNow()}
          onOverrideDraft={handleOverrideDraft}
          onDismissDraftConflict={handleDismissDraftConflict}
          onRetryPending={handleRetryPending}
          onDismissPending={handleDismissPending}
          onSelectModel={(model) => handleChangeModel({ model })}
          onSelectEffort={(effort) => handleChangeModel({ effort })}
          onClearModelError={() => setModelError(null)}
          onInspectHelper={(task) => {
            blurFocusedComposerInput(document.activeElement);
            setConfirmClosePaneId(null);
            setDrawerOpen(false);
            setActiveHelper(task);
          }}
        />

        {!route.embed && mainDragging && !mainDropDisabled && (
          <div className="drop-overlay" aria-hidden="true">
            <div className="drop-overlay-pill">
              <PaperclipIcon size={15} />
              <span>Drop files to attach</span>
            </div>
          </div>
        )}

        {currentHelperTask && route.paneId && (
          <SubagentView
            key={`${route.paneId}:${currentHelperTask.id}`}
            paneId={route.paneId}
            task={currentHelperTask}
            embed={route.embed}
            onBack={() => setActiveHelper(null)}
          />
        )}
      </main>

      {!route.embed && newPaneOpen && canManageTabs && (
        <NewPaneModal
          key={
            newPaneTarget
              ? `ws:${newPaneTarget.workspace}:${newPaneTarget.workspaceLabel}:${newPaneTarget.referencePane?.id ?? ""}`
              : "default"
          }
          harnesses={panesState?.harnesses ?? []}
          home={panesState?.home}
          panes={panesState?.panes ?? []}
          activePane={activePane}
          targetWorkspace={newPaneTarget}
          onClose={handleCloseNewPaneModal}
          onCreated={handlePaneCreated}
          onUnsupported={() => setTabManagementUnsupported(true)}
        />
      )}
    </div>
  );
}
