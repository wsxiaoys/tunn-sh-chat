import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ChatGoal,
  ChatPage,
  ChatPlan,
  ChatRuns,
  ChatTask,
  ModelChoiceItem,
  PaneStatus,
  SlashCommand,
  UploadResponse,
} from "../../src/types.ts";
import {
  buildGoingChipModel,
  GoingChips,
} from "./Going.tsx";
import {
  AlertIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  CornerDownRightIcon,
  PaperclipIcon,
  PlusIcon,
  SpinnerIcon,
  StopIcon,
  XIcon,
} from "./Icons.tsx";
import {
  findActiveModel,
  formatEffortLabel,
  shouldShortCircuitEffortSelection,
  shouldShortCircuitModelSelection,
} from "./model-picker.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import type { PendingMessage } from "./pending-messages.ts";
import { buildQueueStripModel, type QueueStripRow } from "./queue-strip.ts";
import { extractCommandQuery, filterSlashCommands } from "./slash-commands.ts";
import { SlashMenu } from "./SlashMenu.tsx";
import { formatDuration, formatTokens } from "./work-groups.ts";

export interface ComposerAttachment {
  id: string;
  name: string;
  status: "uploading" | "ready" | "error";
  reference?: string;
  size?: number;
  error?: string;
}

export type PaneAttachmentsMap = Readonly<Record<string, readonly ComposerAttachment[]>>;

const EMPTY_ATTACHMENTS: readonly ComposerAttachment[] = [];

export function getPaneAttachments(
  map: PaneAttachmentsMap,
  paneId: string | null,
): readonly ComposerAttachment[] {
  if (!paneId) return EMPTY_ATTACHMENTS;
  return map[paneId] ?? EMPTY_ATTACHMENTS;
}

export function updatePaneAttachmentsMap(
  prev: PaneAttachmentsMap,
  paneId: string,
  updater: (current: readonly ComposerAttachment[]) => ComposerAttachment[],
): PaneAttachmentsMap {
  const current = prev[paneId] ?? EMPTY_ATTACHMENTS;
  const next = updater(current);
  if (next === current) return prev;
  if (next.length === 0) {
    if (!(paneId in prev)) return prev;
    const copy = { ...prev };
    delete copy[paneId];
    return copy;
  }
  return { ...prev, [paneId]: next };
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "screenshot.png",
  "image/jpeg": "image.jpg",
  "image/webp": "image.webp",
  "image/gif": "image.gif",
  "image/svg+xml": "image.svg",
  "application/pdf": "document.pdf",
  "text/plain": "snippet.txt",
};

function inferAttachmentName(file: File): string {
  const trimmed = file.name?.trim();
  if (trimmed) return trimmed;
  return MIME_EXTENSIONS[file.type] ?? "attachment";
}

export function composeMessageWithAttachments(
  draft: string,
  references: readonly string[],
): string {
  const refs = references.map((r) => r.trim()).filter(Boolean);
  const body = draft.trim();
  if (refs.length === 0) return body;
  if (!body) return refs.join(" ");
  return `${body}\n${refs.join(" ")}`;
}

export const MIN_COMPOSER_HEIGHT_PX = 52;
export const MAX_COMPOSER_HEIGHT_PX = 192;
export const MODEL_MENU_MAX_HEIGHT_PX = 360;
export const SLASH_MENU_MAX_HEIGHT_PX = 240;
export const GOING_POPOVER_MAX_HEIGHT_PX = 420;
export const POPOVER_MIN_HEIGHT_PX = 120;
export const POPOVER_TOP_CLEARANCE_PX = 12;
export const DESKTOP_TOPBAR_FALLBACK_HEIGHT_PX = 48;

export function computePopoverSpaceAbove(params: {
  composerTop: number;
  visualTop: number;
  embed: boolean;
  topbarBottom?: number | null;
}): number {
  const baseTop = Math.max(0, params.visualTop);
  if (params.embed) {
    return Math.max(0, params.composerTop - baseTop);
  }
  const topBoundary =
    typeof params.topbarBottom === "number" &&
    Number.isFinite(params.topbarBottom) &&
    params.topbarBottom > 0
      ? Math.max(baseTop, params.topbarBottom)
      : baseTop + DESKTOP_TOPBAR_FALLBACK_HEIGHT_PX;
  return Math.max(0, params.composerTop - topBoundary);
}

export function computePopoverMaxHeight(
  spaceAbove: number,
  capPx: number = MODEL_MENU_MAX_HEIGHT_PX,
): number | undefined {
  if (!Number.isFinite(spaceAbove) || spaceAbove <= 0) return undefined;
  const available = Math.floor(spaceAbove - POPOVER_TOP_CLEARANCE_PX);
  if (available >= POPOVER_MIN_HEIGHT_PX) {
    return Math.min(capPx, available);
  }
  // Popover sits 6px above .composer-shell; leave >= 4px clearance from viewport top.
  const hardFit = Math.floor(spaceAbove - 10);
  return Math.min(capPx, Math.max(48, hardFit));
}

export function resolveComposerModelLabel(
  models: readonly ModelChoiceItem[],
  runs?: ChatRuns,
): string | null {
  const matched = findActiveModel(models, runs)?.name?.trim();
  if (matched) return matched;
  const fallback = runs?.model?.name?.trim();
  return fallback || null;
}

export function isModelPickerBlockedStatus(status: PaneStatus | null): boolean {
  return status === "working" || status === "blocked";
}

export function getModelTriggerTitle(status: PaneStatus | null): string {
  if (status === "working") return "Wait for turn to finish to switch model";
  if (status === "blocked") return "Respond to the prompt before switching model or effort";
  return "Switch model or effort";
}

export function shouldAutoCloseModelPicker(
  status: PaneStatus | null,
  hasModels: boolean,
  modelMenuOpen: boolean,
): boolean {
  return modelMenuOpen && (isModelPickerBlockedStatus(status) || !hasModels);
}

export function shouldAcceptSuggestionOnTab(params: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isIme: boolean;
  showSuggestion: boolean;
  cleanSuggestion: string | null;
  hasDraft: boolean;
  menuOpen: boolean;
  modelPickerVisible: boolean;
  goingPopoverVisible?: boolean;
  pagesPopoverVisible?: boolean;
}): boolean {
  return (
    params.key === "Tab" &&
    !params.shiftKey &&
    !params.ctrlKey &&
    !params.metaKey &&
    !params.altKey &&
    !params.isIme &&
    params.showSuggestion &&
    Boolean(params.cleanSuggestion) &&
    !params.hasDraft &&
    !params.menuOpen &&
    !params.modelPickerVisible &&
    !params.goingPopoverVisible &&
    !params.pagesPopoverVisible
  );
}

export interface PasteDataTransferLike {
  readonly types: ArrayLike<string>;
  getData(format: string): string;
}

export interface PasteFileLike {
  readonly name: string;
  readonly type: string;
}

const BARE_HTTP_URL_RE = /^https?:\/\/\S+$/i;

/**
 * Prefer native plain-text paste over uploading clipboard files ONLY when all
 * four conditions hold (e.g., spreadsheet cells or rich text from Excel,
 * Google Sheets, Numbers, Keynote, or Notion that also include a rendered PNG):
 * 1. `text/plain` has non-whitespace content
 * 2. `types` includes `text/html` or `text/rtf` (macOS Finder file copy omits both)
 * 3. `files` is non-empty and every file is an `image/*`
 * 4. Trimmed `text/plain` does not match the file name(s) (single or newline-joined)
 *    and is not a bare `http://` / `https://` URL (browser "Copy Image")
 */
export function shouldPreferPlainTextPaste(
  dataTransfer: PasteDataTransferLike | null | undefined,
  files: readonly PasteFileLike[],
): boolean {
  if (!dataTransfer || files.length === 0) return false;

  const plain = (dataTransfer.getData("text/plain") ?? "").trim();
  if (plain.length === 0) return false;

  const types = Array.from(dataTransfer.types ?? []);
  const hasRichText = types.some((t) => {
    const lower = t.toLowerCase();
    return lower === "text/html" || lower === "text/rtf";
  });
  if (!hasRichText) return false;

  if (!files.every((f) => f.type.toLowerCase().startsWith("image/"))) {
    return false;
  }

  if (BARE_HTTP_URL_RE.test(plain)) {
    return false;
  }

  const fileNames = files.map((f) => f.name.trim()).filter(Boolean);
  if (fileNames.length > 0) {
    if (fileNames.includes(plain)) {
      return false;
    }
    const plainLines = plain
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (
      plainLines.length === fileNames.length &&
      plainLines.every((line, idx) => line === fileNames[idx])
    ) {
      return false;
    }
  }

  return true;
}

export type ComposerKeyAction =
  | "ignore"
  | "prevent-only"
  | "close-model-picker"
  | "slash-next"
  | "slash-prev"
  | "slash-dismiss"
  | "slash-tab"
  | "slash-enter"
  | "accept-suggestion"
  | "submit"
  | "noop";

export function resolveComposerKeyAction(params: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat: boolean;
  isIme: boolean;
  menuOpen: boolean;
  modelPickerVisible: boolean;
  goingPopoverVisible?: boolean;
  pagesPopoverVisible?: boolean;
  showSuggestion: boolean;
  cleanSuggestion: string | null;
  hasDraft: boolean;
}): ComposerKeyAction {
  if (params.isIme) return "ignore";

  if (params.repeat && params.key === "Escape") {
    return "prevent-only";
  }

  if (params.repeat && params.key === "Enter" && !params.shiftKey && !params.altKey) {
    return "prevent-only";
  }

  if (params.modelPickerVisible && params.key === "Escape") {
    return "close-model-picker";
  }

  if (params.menuOpen) {
    if (params.key === "ArrowDown") return "slash-next";
    if (params.key === "ArrowUp") return "slash-prev";
    if (params.key === "Escape") return "slash-dismiss";
    if (params.key === "Tab") return "slash-tab";
    if (params.key === "Enter" && !params.shiftKey && !params.altKey) return "slash-enter";
  }

  if (
    shouldAcceptSuggestionOnTab({
      key: params.key,
      shiftKey: params.shiftKey,
      ctrlKey: params.ctrlKey,
      metaKey: params.metaKey,
      altKey: params.altKey,
      isIme: params.isIme,
      showSuggestion: params.showSuggestion,
      cleanSuggestion: params.cleanSuggestion,
      hasDraft: params.hasDraft,
      menuOpen: params.menuOpen,
      modelPickerVisible: params.modelPickerVisible,
      goingPopoverVisible: params.goingPopoverVisible,
      pagesPopoverVisible: params.pagesPopoverVisible,
    })
  ) {
    return "accept-suggestion";
  }

  if (params.key === "Enter" && !params.shiftKey && !params.altKey) {
    return "submit";
  }

  return "noop";
}

export interface EscapeKeyEventLike {
  readonly key: string;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
}

export interface WindowKeydownTargetLike<E extends EscapeKeyEventLike = KeyboardEvent> {
  addEventListener(
    type: "keydown",
    listener: (e: E) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener(
    type: "keydown",
    listener: (e: E) => void,
    options?: boolean | EventListenerOptions,
  ): void;
}

export function attachCaptureEscapeDismiss<E extends EscapeKeyEventLike = KeyboardEvent>(
  win: WindowKeydownTargetLike<E>,
  onDismiss: () => void,
  isComposing?: () => boolean,
): () => void {
  const onKeyDown = (e: E) => {
    if (
      e.key === "Escape" &&
      !e.isComposing &&
      !isComposing?.() &&
      !e.defaultPrevented
    ) {
      e.preventDefault();
      if (e.repeat) return;
      onDismiss();
    }
  };
  win.addEventListener("keydown", onKeyDown, { capture: true });
  return () => {
    win.removeEventListener("keydown", onKeyDown, { capture: true });
  };
}

export interface PageVisibilityDocumentLike {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface PageHideWindowLike {
  addEventListener(type: "pagehide", listener: () => void): void;
  removeEventListener(type: "pagehide", listener: () => void): void;
}

export function attachPageHideDismiss(
  doc: PageVisibilityDocumentLike,
  win: PageHideWindowLike,
  onDismiss: () => void,
): () => void {
  const onVisibilityChange = () => {
    if (doc.visibilityState === "hidden") {
      onDismiss();
    }
  };
  const onPageHide = () => {
    onDismiss();
  };
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("pagehide", onPageHide);
  return () => {
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    win.removeEventListener("pagehide", onPageHide);
  };
}

export interface TextareaHeightLike {
  readonly clientWidth: number;
  readonly scrollHeight: number;
  style: {
    height: string;
  };
}

export function syncTextareaHeight(ta: TextareaHeightLike, draft: string): void {
  if (draft.length === 0 || ta.clientWidth <= 0) {
    ta.style.height = "";
    return;
  }
  ta.style.height = "auto";
  const measured = ta.scrollHeight;
  if (measured <= 0) {
    ta.style.height = "";
    return;
  }
  const nextHeight = Math.min(
    Math.max(measured, MIN_COMPOSER_HEIGHT_PX),
    MAX_COMPOSER_HEIGHT_PX,
  );
  ta.style.height = `${nextHeight}px`;
}

export interface DraftConflictState {
  pendingId?: string;
  text: string;
  terminalDraft: string;
}

export function Composer({
  paneId,
  conversation = null,
  draft,
  status,
  runs,
  goal = null,
  plan = null,
  tasks = [],
  pages = [],
  worked,
  workedWhole,
  workedBytes,
  suggestion = null,
  queue = [],
  queuedCount = 0,
  pendingQueued = [],
  draftConflictPendingId = null,
  canReadNow = false,
  queueClears = false,
  readNowBusy = false,
  replyTo = null,
  asidesCount = 0,
  scrolledUp = false,
  beside = false,
  draftConflict = null,
  commands = [],
  models = [],
  modelsKeeps = false,
  modelBusy = false,
  modelError = null,
  sending,
  actionBusy,
  sendError,
  noAgent = false,
  embed = false,
  tabCount = null,
  uploadRef,
  focusRef,
  clearAttachmentsRef,
  externalDragging = false,
  dropManagedExternally = false,
  onChangeDraft,
  onSend,
  onInterrupt,
  onReadNow,
  onOverrideDraft,
  onDismissDraftConflict,
  onRetryPending,
  onDismissPending,
  onSelectModel,
  onSelectEffort,
  onClearModelError,
  onInspectHelper,
}: {
  paneId: string | null;
  conversation?: string | null;
  draft: string;
  status: PaneStatus | null;
  runs?: ChatRuns;
  goal?: ChatGoal | null;
  plan?: ChatPlan | null;
  tasks?: readonly ChatTask[];
  pages?: readonly ChatPage[];
  worked?: number;
  workedWhole?: boolean;
  workedBytes?: number;
  suggestion?: string | null;
  queue?: readonly string[];
  queuedCount?: number;
  pendingQueued?: readonly PendingMessage[];
  draftConflictPendingId?: string | null;
  canReadNow?: boolean;
  queueClears?: boolean;
  readNowBusy?: boolean;
  replyTo?: string | null;
  asidesCount?: number;
  scrolledUp?: boolean;
  beside?: boolean;
  draftConflict?: DraftConflictState | null;
  commands?: readonly SlashCommand[];
  models?: readonly ModelChoiceItem[];
  modelsKeeps?: boolean;
  modelBusy?: boolean;
  modelError?: string | null;
  sending: boolean;
  actionBusy: boolean;
  sendError: string | null;
  noAgent?: boolean;
  embed?: boolean;
  tabCount?: number | null;
  uploadRef?: React.MutableRefObject<((files: readonly File[]) => void) | null>;
  focusRef?: React.MutableRefObject<(() => void) | null>;
  clearAttachmentsRef?: React.MutableRefObject<((paneId: string) => void) | null>;
  externalDragging?: boolean;
  dropManagedExternally?: boolean;
  onChangeDraft: (next: string) => void;
  onSend: (text?: string) => void;
  onInterrupt: () => void;
  onReadNow?: () => void;
  onOverrideDraft?: () => void;
  onDismissDraftConflict?: () => void;
  onRetryPending?: (id: string) => void;
  onDismissPending?: (id: string) => void;
  onSelectModel?: (modelId: string) => Promise<boolean> | void;
  onSelectEffort?: (effort: string) => Promise<boolean> | void;
  onClearModelError?: () => void;
  onInspectHelper?: (task: ChatTask) => void;
}) {
  const composerShellRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const composingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  const submittedThisTickRef = useRef(false);
  const paneIdRef = useRef<string | null>(paneId);
  paneIdRef.current = paneId;
  const noAgentRef = useRef(noAgent);
  noAgentRef.current = noAgent;
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedDraft, setDismissedDraft] = useState<string | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [goingOpen, setGoingOpen] = useState(false);
  const [pagesOpen, setPagesOpen] = useState(false);
  const [popoverSpaceAbove, setPopoverSpaceAbove] = useState<number | null>(null);
  const [attachmentsByPane, setAttachmentsByPane] = useState<PaneAttachmentsMap>({});
  const [dragging, setDragging] = useState(false);

  const attachments = getPaneAttachments(attachmentsByPane, paneId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    submittedThisTickRef.current = false;
  }, [draft, attachments, paneId]);

  const updatePaneAttachments = (
    targetPaneId: string,
    updater: (prev: readonly ComposerAttachment[]) => ComposerAttachment[],
  ) => {
    setAttachmentsByPane((prev) => updatePaneAttachmentsMap(prev, targetPaneId, updater));
  };

  const isWorking = status === "working";
  const isBlocked = status === "blocked";
  const modelDisabled = isWorking || isBlocked || modelBusy;
  const hasDraft = draft.trim().length > 0;
  const readyReferences = useMemo(
    () =>
      attachments
        .filter((a) => a.status === "ready" && Boolean(a.reference))
        .map((a) => a.reference!),
    [attachments],
  );
  const hasUploading = attachments.some((a) => a.status === "uploading");
  const hasReadyAttachments = readyReferences.length > 0;
  const inputDisabled = !paneId || noAgent;
  const hasPayload = hasDraft || hasReadyAttachments;
  const canSend = !inputDisabled && !sending && !hasUploading && hasPayload;
  const hasModels = models.length > 0;
  const goingChipModel = useMemo(
    () => buildGoingChipModel({ goal, plan, tasks }),
    [goal, plan, tasks],
  );
  const hasGoing = goingChipModel.visible;
  const hasPages = pages.length > 0;
  const goingPopoverVisible = goingOpen && hasGoing;
  const pagesPopoverVisible = pagesOpen && hasPages;

  const commandQuery = useMemo(() => extractCommandQuery(draft, commands), [draft, commands]);
  const slashMatches = useMemo(() => {
    if (commandQuery === null || dismissedDraft === draft) return [];
    return filterSlashCommands(commands, commandQuery.query, 12, commandQuery.sign);
  }, [commands, commandQuery, dismissedDraft, draft]);

  const menuOpen =
    !inputDisabled &&
    !modelMenuOpen &&
    !goingPopoverVisible &&
    !pagesPopoverVisible &&
    commandQuery !== null &&
    dismissedDraft !== draft &&
    slashMatches.length > 0;
  const safeIndex =
    slashMatches.length > 0 ? Math.min(activeIndex, slashMatches.length - 1) : 0;

  const effectiveConflictPendingId =
    draftConflictPendingId ?? draftConflict?.pendingId ?? null;
  const queueStrip = useMemo(
    () =>
      buildQueueStripModel({
        serverQueue: queue,
        serverQueuedCount: queuedCount,
        localQueued: pendingQueued,
        draftConflictPendingId: effectiveConflictPendingId,
      }),
    [queue, queuedCount, pendingQueued, effectiveConflictPendingId],
  );
  const showQueueStrip = queueStrip.visible;
  const cleanReplyTo = replyTo?.trim() || null;

  const cleanSuggestion = suggestion?.trim() || null;
  const showSuggestion =
    !inputDisabled &&
    Boolean(cleanSuggestion) &&
    !hasDraft &&
    !menuOpen &&
    !modelMenuOpen &&
    !goingPopoverVisible &&
    !pagesPopoverVisible &&
    !isWorking &&
    !showQueueStrip &&
    !cleanReplyTo;

  // Reset active highlight when command query or pane changes
  const commandQueryKey = commandQuery ? `${commandQuery.sign}:${commandQuery.query}` : null;
  useEffect(() => {
    setActiveIndex(0);
  }, [commandQueryKey, paneId]);

  useEffect(() => {
    setDismissedDraft(null);
    setModelMenuOpen(false);
    setGoingOpen(false);
    setPagesOpen(false);
    dragDepthRef.current = 0;
    setDragging(false);
  }, [paneId]);

  useEffect(() => {
    setGoingOpen(false);
    setPagesOpen(false);
  }, [conversation]);

  useEffect(() => {
    if (goingOpen && !hasGoing) {
      setGoingOpen(false);
    }
  }, [goingOpen, hasGoing]);

  useEffect(() => {
    if (pagesOpen && !hasPages) {
      setPagesOpen(false);
    }
  }, [pagesOpen, hasPages]);

  useEffect(() => {
    if (inputDisabled) {
      dragDepthRef.current = 0;
      setDragging(false);
    }
  }, [inputDisabled]);

  const modelPickerVisible = modelMenuOpen && hasModels && !isWorking && !isBlocked;

  // Close ModelPicker if agent becomes busy, blocked on a prompt, or model list disappears
  useEffect(() => {
    if (shouldAutoCloseModelPicker(status, hasModels, modelMenuOpen)) {
      setModelMenuOpen(false);
    }
  }, [status, hasModels, modelMenuOpen]);

  // Escape (capture phase so it deterministically wins over global Escape) and outside-click dismiss for SlashMenu
  useEffect(() => {
    if (!menuOpen) return;
    const detachEscape = attachCaptureEscapeDismiss(
      window,
      () => setDismissedDraft(draftRef.current),
      () => composingRef.current,
    );
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (slashMenuRef.current?.contains(target)) return;
      if (textareaRef.current?.contains(target)) return;
      setDismissedDraft(draftRef.current);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      detachEscape();
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menuOpen]);

  // Escape (capture phase so it deterministically wins over global Escape) and outside-click dismiss for ModelPicker
  useEffect(() => {
    if (!modelPickerVisible) return;
    const detachEscape = attachCaptureEscapeDismiss(
      window,
      () => setModelMenuOpen(false),
      () => composingRef.current,
    );
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (modelMenuRef.current?.contains(target)) return;
      if (modelTriggerRef.current?.contains(target)) return;
      setModelMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      detachEscape();
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [modelPickerVisible]);

  // Dismiss open popovers when the page or pooled native WebView is hidden/parked
  useEffect(() => {
    if (!modelPickerVisible && !menuOpen && !goingPopoverVisible && !pagesPopoverVisible) return;
    return attachPageHideDismiss(document, window, () => {
      if (modelPickerVisible) setModelMenuOpen(false);
      if (goingPopoverVisible) setGoingOpen(false);
      if (pagesPopoverVisible) setPagesOpen(false);
      if (menuOpen) setDismissedDraft(draftRef.current);
    });
  }, [modelPickerVisible, menuOpen, goingPopoverVisible, pagesPopoverVisible]);

  const popoverOpen = menuOpen || modelPickerVisible || goingPopoverVisible || pagesPopoverVisible;

  // Measure available space above .composer-shell while SlashMenu or ModelPicker is open
  // so tall multi-line drafts, short desktop windows, or keyboard-open viewports never overlap
  // the desktop topbar or clip above the viewport top edge.
  useLayoutEffect(() => {
    if (!popoverOpen) {
      setPopoverSpaceAbove(null);
      return;
    }
    const measure = () => {
      const shell = composerShellRef.current;
      if (!shell) return;
      const rect = shell.getBoundingClientRect();
      const visualTop = Math.max(0, window.visualViewport?.offsetTop ?? 0);
      const topbarEl = embed
        ? null
        : (shell.closest(".main")?.querySelector(".topbar") ?? document.querySelector(".topbar"));
      const topbarBottom = topbarEl ? topbarEl.getBoundingClientRect().bottom : null;
      const next = computePopoverSpaceAbove({
        composerTop: rect.top,
        visualTop,
        embed,
        topbarBottom,
      });
      setPopoverSpaceAbove((prev) => (prev === next ? prev : next));
    };
    measure();
    window.addEventListener("resize", measure);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", measure);
    vv?.addEventListener("scroll", measure);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (composerShellRef.current) ro?.observe(composerShellRef.current);
    const timelineWrapEl = composerShellRef.current?.closest(".main")?.querySelector(".timeline-wrap");
    if (timelineWrapEl) ro?.observe(timelineWrapEl);
    if (document.documentElement) ro?.observe(document.documentElement);
    return () => {
      window.removeEventListener("resize", measure);
      vv?.removeEventListener("resize", measure);
      vv?.removeEventListener("scroll", measure);
      ro?.disconnect();
    };
  }, [popoverOpen, draft, embed]);

  // Auto-resize composer textarea comfortably between 1 and ~8 lines
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    syncTextareaHeight(ta, draft);
  }, [draft, paneId]);

  // Recalculate textarea height on width changes (e.g., Offstage 0px -> 390px reveal or rotation)
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === "undefined") return;
    let lastWidth = ta.clientWidth;
    const ro = new ResizeObserver(() => {
      const nextWidth = ta.clientWidth;
      if (nextWidth === lastWidth) return;
      lastWidth = nextWidth;
      syncTextareaHeight(ta, draftRef.current);
    });
    ro.observe(ta);
    return () => {
      ro.disconnect();
    };
  }, []);

  // Desktop-only auto-focus on pane switch (never pop soft keyboard on touch/mobile)
  useEffect(() => {
    if (!paneId || noAgentRef.current) return;
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(pointer: fine) and (min-width: 769px)").matches
    ) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [paneId]);

  const uploadFiles = (files: readonly File[]) => {
    const targetPaneId = paneIdRef.current;
    if (!targetPaneId || noAgentRef.current || files.length === 0) return;

    for (const file of files) {
      const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const name = inferAttachmentName(file);
      updatePaneAttachments(targetPaneId, (prev) => [...prev, { id, name, status: "uploading" }]);

      void (async () => {
        try {
          const res = await fetch(
            `/api/panes/${encodeURIComponent(targetPaneId)}/upload?name=${encodeURIComponent(name)}`,
            {
              method: "POST",
              headers: {
                "content-type": file.type || "application/octet-stream",
              },
              body: file,
            },
          );
          if (!mountedRef.current) return;
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            updatePaneAttachments(targetPaneId, (prev) =>
              prev.map((item) =>
                item.id === id
                  ? {
                      ...item,
                      status: "error",
                      error: err.error ?? `Upload failed (${res.status})`,
                    }
                  : item,
              ),
            );
            return;
          }
          const data = (await res.json()) as UploadResponse;
          if (!mountedRef.current) return;
          updatePaneAttachments(targetPaneId, (prev) =>
            prev.map((item) =>
              item.id === id
                ? {
                    ...item,
                    name: data.name || item.name,
                    status: "ready",
                    reference: data.reference,
                    size: data.size,
                  }
                : item,
            ),
          );
        } catch (error) {
          if (!mountedRef.current) return;
          const message = error instanceof Error ? error.message : "Upload failed";
          updatePaneAttachments(targetPaneId, (prev) =>
            prev.map((item) =>
              item.id === id ? { ...item, status: "error", error: message } : item,
            ),
          );
        }
      })();
    }
  };

  useEffect(() => {
    if (!uploadRef) return;
    uploadRef.current = uploadFiles;
    return () => {
      if (uploadRef.current === uploadFiles) {
        uploadRef.current = null;
      }
    };
  });

  useEffect(() => {
    if (!focusRef) return;
    const focusComposer = () => {
      textareaRef.current?.focus({ preventScroll: true });
    };
    focusRef.current = focusComposer;
    return () => {
      if (focusRef.current === focusComposer) {
        focusRef.current = null;
      }
    };
  }, [focusRef]);

  useEffect(() => {
    if (!clearAttachmentsRef) return;
    const clearPaneAttachments = (targetPaneId: string) => {
      setAttachmentsByPane((prev) => updatePaneAttachmentsMap(prev, targetPaneId, () => []));
    };
    clearAttachmentsRef.current = clearPaneAttachments;
    return () => {
      if (clearAttachmentsRef.current === clearPaneAttachments) {
        clearAttachmentsRef.current = null;
      }
    };
  }, [clearAttachmentsRef]);

  const removeAttachment = (id: string) => {
    const targetPaneId = paneIdRef.current;
    if (!targetPaneId) return;
    updatePaneAttachments(targetPaneId, (prev) => prev.filter((item) => item.id !== id));
  };

  const handleSubmit = () => {
    if (!canSend || inputDisabled || !paneId || submittedThisTickRef.current) return;
    const composed = composeMessageWithAttachments(draft, readyReferences);
    if (!composed) return;
    submittedThisTickRef.current = true;
    updatePaneAttachments(paneId, () => []);
    onSend(composed);
  };

  const handleAcceptSuggestion = () => {
    if (!cleanSuggestion) return;
    setDismissedDraft(null);
    onChangeDraft(cleanSuggestion);
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(pointer: fine)").matches
    ) {
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (ta) {
          ta.focus({ preventScroll: true });
          ta.setSelectionRange(cleanSuggestion.length, cleanSuggestion.length);
        }
      });
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (inputDisabled) return;
    const dt = e.clipboardData;
    if (!dt) return;

    const files: File[] = [];
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length === 0 && dt.files && dt.files.length > 0) {
      files.push(...Array.from(dt.files));
    }
    if (files.length > 0) {
      if (shouldPreferPlainTextPaste(dt, files)) {
        return;
      }
      e.preventDefault();
      uploadFiles(files);
    }
  };

  const hasDraggedFiles = (dt: DataTransfer | null): boolean =>
    Boolean(dt && Array.from(dt.types).includes("Files"));

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (inputDisabled || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (inputDisabled || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (inputDisabled || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragging(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (inputDisabled) return;
    const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (files.length === 0 && !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    if (files.length > 0) {
      uploadFiles(files);
    }
  };

  const selectSlashCommand = (cmd: SlashCommand) => {
    const prefix = cmd.sign ?? "/";
    const before = commandQuery && commandQuery.start > 0 ? draft.slice(0, commandQuery.start) : "";
    const next = `${before}${prefix}${cmd.name} `;
    setDismissedDraft(null);
    setActiveIndex(0);
    onChangeDraft(next);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta) {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(next.length, next.length);
      }
    });
  };

  const toggleModelMenu = () => {
    if (modelDisabled || !hasModels) return;
    onClearModelError?.();
    const opening = !modelMenuOpen;
    if (opening) {
      setGoingOpen(false);
      setPagesOpen(false);
      if (
        typeof window !== "undefined" &&
        window.matchMedia?.("(pointer: coarse)")?.matches
      ) {
        textareaRef.current?.blur();
      }
    }
    setModelMenuOpen((prev) => {
      const next = !prev;
      if (next && commandQuery !== null) {
        setDismissedDraft(draft);
      }
      return next;
    });
  };

  const handleGoingOpenChange = (nextOpen: boolean) => {
    if (nextOpen && !hasGoing) return;
    if (nextOpen) {
      setPagesOpen(false);
      setModelMenuOpen(false);
      if (commandQuery !== null) {
        setDismissedDraft(draft);
      }
      if (
        typeof window !== "undefined" &&
        window.matchMedia?.("(pointer: coarse)")?.matches
      ) {
        textareaRef.current?.blur();
      }
    }
    setGoingOpen(nextOpen);
  };

  const handlePagesOpenChange = (nextOpen: boolean) => {
    if (nextOpen && !hasPages) return;
    if (nextOpen) {
      setGoingOpen(false);
      setModelMenuOpen(false);
      if (commandQuery !== null) {
        setDismissedDraft(draft);
      }
      if (
        typeof window !== "undefined" &&
        window.matchMedia?.("(pointer: coarse)")?.matches
      ) {
        textareaRef.current?.blur();
      }
    }
    setPagesOpen(nextOpen);
  };

  const handleChooseModel = async (modelId: string) => {
    if (modelBusy) return;
    if (shouldShortCircuitModelSelection({ models, runs, modelError, modelId })) {
      setModelMenuOpen(false);
      return;
    }
    if (!onSelectModel) return;
    const ok = await onSelectModel(modelId);
    if (ok !== false) {
      setModelMenuOpen(false);
    }
  };

  const handleChooseEffort = async (effort: string) => {
    if (modelBusy) return;
    if (shouldShortCircuitEffortSelection({ runs, modelError, effort })) {
      setModelMenuOpen(false);
      return;
    }
    if (!onSelectEffort) return;
    const ok = await onSelectEffort(effort);
    if (ok !== false) {
      setModelMenuOpen(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    const isIme =
      composingRef.current || native.isComposing || native.keyCode === 229 || e.key === "Process";
    const action = resolveComposerKeyAction({
      key: e.key,
      shiftKey: e.shiftKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      altKey: e.altKey,
      repeat: e.repeat,
      isIme,
      menuOpen,
      modelPickerVisible,
      goingPopoverVisible,
      pagesPopoverVisible,
      showSuggestion,
      cleanSuggestion,
      hasDraft,
    });

    switch (action) {
      case "ignore":
      case "noop":
        return;
      case "prevent-only":
        e.preventDefault();
        return;
      case "close-model-picker":
        e.preventDefault();
        setModelMenuOpen(false);
        return;
      case "slash-next":
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % slashMatches.length);
        return;
      case "slash-prev":
        e.preventDefault();
        setActiveIndex((prev) => (prev - 1 + slashMatches.length) % slashMatches.length);
        return;
      case "slash-dismiss":
        e.preventDefault();
        setDismissedDraft(draft);
        return;
      case "slash-tab": {
        e.preventDefault();
        const chosen = slashMatches[safeIndex];
        if (chosen) selectSlashCommand(chosen);
        return;
      }
      case "slash-enter": {
        e.preventDefault();
        const chosen = slashMatches[safeIndex];
        const chosenPrefix = chosen?.sign ?? "/";
        const exactMatch =
          chosen &&
          commandQuery &&
          draft.slice(commandQuery.start) === `${chosenPrefix}${chosen.name}`;
        if (chosen && !exactMatch) {
          selectSlashCommand(chosen);
        } else {
          setDismissedDraft(draft);
          handleSubmit();
        }
        return;
      }
      case "accept-suggestion":
        e.preventDefault();
        handleAcceptSuggestion();
        return;
      case "submit":
        e.preventDefault();
        handleSubmit();
        return;
    }
  };

  // Build borderless inline metadata parts inside the card bottom row
  const textParts: string[] = [];
  const activeModelName = resolveComposerModelLabel(models, runs);
  if (activeModelName) {
    textParts.push(activeModelName);
  }
  if (runs?.effort) {
    textParts.push(formatEffortLabel(runs.effort).toLowerCase() === "xhigh" ? "XHigh" : runs.effort);
  }

  let contextFull: string | null = null;
  let contextCompact: string | null = null;
  let contextWarn = false;
  if (runs?.context && runs.context.window > 0) {
    const pct = Math.min(100, Math.round((runs.context.used / runs.context.window) * 100));
    contextFull = `${formatTokens(runs.context.used)}/${formatTokens(runs.context.window)} (${pct}%)`;
    contextCompact = `${pct}%`;
    contextWarn = pct >= 80;
  }

  const metaLead = textParts.join(" · ");
  const workedText =
    typeof worked === "number" && worked >= 1_000
      ? formatDuration(Math.round(worked / 1_000))
      : null;

  const slashMenuMaxHeight =
    popoverSpaceAbove !== null
      ? computePopoverMaxHeight(popoverSpaceAbove, SLASH_MENU_MAX_HEIGHT_PX)
      : undefined;
  const modelMenuMaxHeight =
    popoverSpaceAbove !== null
      ? computePopoverMaxHeight(popoverSpaceAbove, MODEL_MENU_MAX_HEIGHT_PX)
      : undefined;
  const goingPopoverMaxHeight =
    popoverSpaceAbove !== null
      ? computePopoverMaxHeight(popoverSpaceAbove, GOING_POPOVER_MAX_HEIGHT_PX)
      : undefined;

  return (
    <div className="composer-dock">
      <div ref={composerShellRef} className="composer-shell">
        {menuOpen && (
          <SlashMenu
            menuRef={slashMenuRef}
            maxHeight={slashMenuMaxHeight}
            commands={slashMatches}
            activeIndex={safeIndex}
            onHover={setActiveIndex}
            onSelect={selectSlashCommand}
          />
        )}

        {modelPickerVisible && (
          <ModelPicker
            menuRef={modelMenuRef}
            maxHeight={modelMenuMaxHeight}
            models={models}
            runs={runs}
            keeps={modelsKeeps}
            busy={modelBusy}
            error={modelError}
            onSelectModel={(id) => void handleChooseModel(id)}
            onSelectEffort={(effort) => void handleChooseEffort(effort)}
          />
        )}

        {cleanReplyTo && (
          <div className="reply-strip" role="status">
            <span className="dot dot-blocked" aria-hidden="true" />
            <span className="reply-strip-label">Direct reply</span>
            <span className="reply-strip-sep" aria-hidden="true">·</span>
            <span className="reply-strip-text" title={cleanReplyTo}>
              {cleanReplyTo}
            </span>
          </div>
        )}

        {showQueueStrip && (
          <div
            className={`queue-strip${queueStrip.compact ? " queue-strip-compact" : ""}`}
            role="region"
            aria-label="Queued messages"
          >
            <div className="queue-strip-head">
              <div className="queue-strip-meta">
                <span className="queue-strip-title">{queueStrip.title}</span>
                {queueClears && (
                  <>
                    <span className="queue-strip-sep" aria-hidden="true">·</span>
                    <span className="queue-strip-note">starts new conversation</span>
                  </>
                )}
              </div>
              {canReadNow && onReadNow && (
                <button
                  type="button"
                  className="queue-now-btn"
                  disabled={readNowBusy}
                  onClick={onReadNow}
                >
                  {readNowBusy && <SpinnerIcon size={11} />}
                  <span>Read now</span>
                </button>
              )}
            </div>
            {!queueStrip.compact && (
              <div className="queue-strip-items">
                {queueStrip.queuedRows.map((row: QueueStripRow) => (
                  <div
                    key={row.key}
                    className={`queue-strip-item${row.status === "sending" ? " is-sending" : ""}`}
                    title={row.text}
                  >
                    <span className="queue-strip-item-text">{row.text}</span>
                    {row.status === "sending" && (
                      <span className="queue-strip-item-status">Sending…</span>
                    )}
                  </div>
                ))}
                {queueStrip.hiddenQueuedCount > 0 && (
                  <div className="queue-strip-more">
                    +{queueStrip.hiddenQueuedCount} more queued
                  </div>
                )}
                {queueStrip.failedRows.map((row: QueueStripRow) =>
                  row.status === "conflict" ? (
                    <div
                      key={row.key}
                      className="queue-strip-item is-conflict"
                      title={row.text}
                    >
                      <span className="queue-strip-item-text">{row.text}</span>
                      <span className="queue-strip-item-status">Waiting for terminal draft</span>
                    </div>
                  ) : (
                    <div key={row.key} className="queue-strip-item is-failed">
                      <div className="queue-strip-item-main">
                        <span className="queue-strip-item-text" title={row.text}>
                          {row.text}
                        </span>
                        <div className="queue-strip-item-actions">
                          {onRetryPending && row.pendingId && (
                            <button
                              type="button"
                              className="pending-action-btn"
                              onClick={() => onRetryPending(row.pendingId!)}
                            >
                              Retry
                            </button>
                          )}
                          {onDismissPending && row.pendingId && (
                            <button
                              type="button"
                              className="pending-action-btn muted"
                              onClick={() => onDismissPending(row.pendingId!)}
                            >
                              Dismiss
                            </button>
                          )}
                        </div>
                      </div>
                      {row.error && <div className="queue-strip-item-error">{row.error}</div>}
                    </div>
                  ),
                )}
              </div>
            )}
          </div>
        )}

        {showSuggestion && cleanSuggestion && (
          <div className="suggestion-bar">
            <button
              type="button"
              className="suggestion-chip"
              title={`${cleanSuggestion} (Tab to fill)`}
              onClick={handleAcceptSuggestion}
            >
              <CornerDownRightIcon size={13} className="suggestion-chip-icon" />
              <span className="suggestion-chip-text">{cleanSuggestion}</span>
            </button>
          </div>
        )}

        <div
          className={`composer-card${dragging || externalDragging ? " dragging" : ""}`}
          onDragEnter={dropManagedExternally ? undefined : handleDragEnter}
          onDragOver={dropManagedExternally ? undefined : handleDragOver}
          onDragLeave={dropManagedExternally ? undefined : handleDragLeave}
          onDrop={dropManagedExternally ? undefined : handleDrop}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            disabled={inputDisabled}
            className="sr-only-input"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const picked = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = "";
              if (picked.length > 0) uploadFiles(picked);
            }}
          />

          {attachments.length > 0 && (
            <div className="composer-attachments">
              {attachments.map((att) => (
                <span
                  key={att.id}
                  className={`attachment-chip${att.status === "error" ? " error" : ""}`}
                  title={att.error || att.reference || att.name}
                >
                  {att.status === "uploading" ? (
                    <SpinnerIcon size={12} className="attachment-chip-icon" />
                  ) : att.status === "error" ? (
                    <AlertIcon size={12} className="attachment-chip-icon error" />
                  ) : (
                    <PaperclipIcon size={12} className="attachment-chip-icon" />
                  )}
                  <span className="attachment-chip-name">{att.name}</span>
                  {att.status === "error" && att.error && (
                    <span className="attachment-chip-err">{att.error}</span>
                  )}
                  <button
                    type="button"
                    className="attachment-chip-remove"
                    aria-label={`Remove ${att.name}`}
                    title={`Remove ${att.name}`}
                    onClick={() => removeAttachment(att.id)}
                  >
                    <XIcon size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            disabled={inputDisabled}
            placeholder={
              noAgent
                ? "No coding agent detected in this pane…"
                : paneId
                  ? cleanReplyTo
                    ? "Reply directly…"
                    : asidesCount > 0
                      ? `Answer ${asidesCount === 1 ? "pending question" : `${asidesCount} pending questions`}…`
                      : isWorking
                        ? "Type to steer or queue next message…"
                        : "Message agent…"
                  : "Select a pane…"
            }
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onPaste={handlePaste}
            onChange={(e) => {
              setDismissedDraft(null);
              if (
                (modelMenuOpen || goingOpen || pagesOpen) &&
                extractCommandQuery(e.target.value, commands) !== null
              ) {
                setModelMenuOpen(false);
                setGoingOpen(false);
                setPagesOpen(false);
              }
              onChangeDraft(e.target.value);
            }}
            onKeyDown={handleKeyDown}
          />

          <div className="composer-bar">
            <div className="composer-meta-inline">
              {embed && tabCount !== null && (
                <a
                  className="composer-tabs-btn"
                  href="/__tunn_tabs"
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={tabCount === 1 ? "Open tabs (1 tab)" : `Open tabs (${tabCount} tabs)`}
                  title="Switch tab"
                >
                  {tabCount}
                </a>
              )}
              {hasModels ? (
                <>
                  <button
                    ref={modelTriggerRef}
                    type="button"
                    className={`model-trigger${modelPickerVisible ? " open" : ""}`}
                    disabled={modelDisabled}
                    aria-haspopup="dialog"
                    aria-expanded={modelPickerVisible}
                    title={getModelTriggerTitle(status)}
                    onClick={toggleModelMenu}
                  >
                    <span className="model-trigger-label">{metaLead || "Model"}</span>
                    {modelBusy ? (
                      <SpinnerIcon size={11} className="model-trigger-spinner" />
                    ) : (
                      <ChevronDownIcon
                        size={12}
                        open={modelPickerVisible}
                        className="model-trigger-chevron"
                      />
                    )}
                  </button>
                  {contextFull && (
                    <>
                      <span className="composer-meta-sep" aria-hidden="true">
                        ·
                      </span>
                      <span
                        className={`composer-meta-ctx${contextWarn ? " composer-meta-warn" : ""}`}
                        title={contextFull}
                      >
                        <span className="ctx-full">{contextFull}</span>
                        <span className="ctx-compact">{contextCompact}</span>
                      </span>
                    </>
                  )}
                </>
              ) : (
                (metaLead || contextFull) && (
                  <>
                    {metaLead && <span className="composer-meta-text">{metaLead}</span>}
                    {metaLead && contextFull && (
                      <span className="composer-meta-sep" aria-hidden="true">
                        ·
                      </span>
                    )}
                    {contextFull && (
                      <span
                        className={`composer-meta-ctx${contextWarn ? " composer-meta-warn" : ""}`}
                        title={contextFull}
                      >
                        <span className="ctx-full">{contextFull}</span>
                        <span className="ctx-compact">{contextCompact}</span>
                      </span>
                    )}
                  </>
                )
              )}
              {workedText && (
                <>
                  {(hasModels || metaLead || contextFull) && (
                    <span
                      className={`composer-meta-sep composer-meta-worked${embed ? "" : " composer-meta-worked-narrow"}`}
                      aria-hidden="true"
                    >
                      ·
                    </span>
                  )}
                  <span
                    className={`composer-meta-worked${embed ? "" : " composer-meta-worked-narrow"}`}
                    title={workedWhole ? `Worked ${workedText} total` : `Worked ${workedText} in recent turns`}
                  >
                    {workedText}
                  </span>
                </>
              )}
              {runs?.plans && <span className="composer-plan-tag">Plan</span>}
              {scrolledUp && (
                <>
                  <span className="composer-meta-sep" aria-hidden="true">·</span>
                  <span className="composer-meta-note">Scrolled up</span>
                </>
              )}
              {beside && (
                <>
                  <span className="composer-meta-sep" aria-hidden="true">·</span>
                  <span className="composer-meta-note">Aside view</span>
                </>
              )}
            </div>

            <GoingChips
              goal={goal}
              plan={plan}
              tasks={tasks}
              pages={pages}
              worked={worked}
              workedWhole={workedWhole}
              workedBytes={workedBytes}
              embed={embed}
              goingOpen={goingPopoverVisible}
              pagesOpen={pagesPopoverVisible}
              anchorRef={composerShellRef}
              maxHeight={goingPopoverMaxHeight}
              onGoingOpenChange={handleGoingOpenChange}
              onPagesOpenChange={handlePagesOpenChange}
              onInspectHelper={(task) => {
                setGoingOpen(false);
                onInspectHelper?.(task);
              }}
            />

            <div className="composer-actions">
              <button
                type="button"
                className="attach-btn"
                disabled={inputDisabled}
                aria-label="Attach image or file"
                title="Attach image or file"
                onClick={() => fileInputRef.current?.click()}
              >
                <PlusIcon size={16} />
              </button>

              {isWorking && hasPayload && (
                <button
                  type="button"
                  className="circle-btn stop compact"
                  disabled={actionBusy}
                  aria-label={actionBusy ? "Stopping…" : "Stop agent"}
                  title={actionBusy ? "Stopping…" : "Stop agent (Ctrl-C)"}
                  onClick={onInterrupt}
                >
                  {actionBusy ? <SpinnerIcon size={11} /> : <StopIcon size={11} />}
                </button>
              )}

              {isWorking && !hasPayload ? (
                <button
                  type="button"
                  className="circle-btn stop"
                  disabled={actionBusy}
                  aria-label={actionBusy ? "Stopping…" : "Stop agent"}
                  title={actionBusy ? "Stopping…" : "Stop agent (Ctrl-C)"}
                  onClick={onInterrupt}
                >
                  {actionBusy ? <SpinnerIcon size={12} /> : <StopIcon size={12} />}
                </button>
              ) : (
                <button
                  type="button"
                  className="circle-btn send"
                  disabled={!canSend}
                  aria-label="Send message"
                  title="Send message (Enter)"
                  onClick={handleSubmit}
                >
                  <ArrowUpIcon size={15} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {draftConflict && (
        <div className="draft-conflict-bar" role="alert">
          <div className="draft-conflict-text">
            <span className="draft-conflict-label">Terminal prompt has unsent text</span>
            {draftConflict.terminalDraft && (
              <code className="draft-conflict-preview" title={draftConflict.terminalDraft}>
                {draftConflict.terminalDraft}
              </code>
            )}
          </div>
          <div className="draft-conflict-actions">
            {onOverrideDraft && (
              <button
                type="button"
                className="draft-conflict-btn primary"
                onClick={onOverrideDraft}
              >
                Replace &amp; send
              </button>
            )}
            {onDismissDraftConflict && (
              <button
                type="button"
                className="draft-conflict-btn"
                onClick={onDismissDraftConflict}
              >
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}

      {sendError && <div className="send-error">{sendError}</div>}
    </div>
  );
}
