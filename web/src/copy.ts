/**
 * Copy text to the system clipboard with a non-HTTPS / WebView fallback.
 *
 * Uses `navigator.clipboard.writeText` when available in a secure context, and
 * falls back to a temporary readonly `<textarea>` + capturing `copy` event +
 * `document.execCommand("copy")` while preserving focus, selection, and scroll.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback (non-HTTPS or permission denied)
    }
  }

  return copyTextExecCommand(text);
}

interface FocusableElement {
  focus?: (options?: { preventScroll?: boolean }) => void;
}

function copyTextExecCommand(text: string): boolean {
  if (
    typeof document === "undefined" ||
    !document.body ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }

  const prevActive = document.activeElement as FocusableElement | null;
  const hasWindow = typeof window !== "undefined";
  const scrollX = hasWindow ? window.scrollX : 0;
  const scrollY = hasWindow ? window.scrollY : 0;

  const selection =
    typeof document.getSelection === "function" ? document.getSelection() : null;
  const savedRanges: Range[] = [];
  if (selection && typeof selection.rangeCount === "number") {
    for (let i = 0; i < selection.rangeCount; i++) {
      try {
        savedRanges.push(selection.getRangeAt(i));
      } catch {
        // ignore detached range
      }
    }
  }

  const ta = document.createElement("textarea");
  ta.value = text;
  ta.readOnly = true;
  ta.setAttribute("readonly", "");
  ta.setAttribute("aria-hidden", "true");
  ta.tabIndex = -1;
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "-9999px";
  ta.style.width = "1px";
  ta.style.height = "1px";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  ta.style.fontSize = "16px";

  let intercepted = false;
  const onCopy = (e: Event) => {
    const clipboardData = (e as ClipboardEvent).clipboardData;
    if (clipboardData && typeof clipboardData.setData === "function") {
      e.preventDefault();
      clipboardData.setData("text/plain", text);
      intercepted = true;
    }
  };

  document.addEventListener("copy", onCopy, true);
  try {
    document.body.appendChild(ta);
    ta.focus?.({ preventScroll: true });
    ta.select?.();
    ta.setSelectionRange?.(0, text.length);
    const ok = Boolean(document.execCommand("copy"));
    return ok || intercepted;
  } catch {
    return false;
  } finally {
    document.removeEventListener("copy", onCopy, true);
    if (typeof ta.remove === "function") {
      ta.remove();
    } else if (ta.parentNode) {
      ta.parentNode.removeChild(ta);
    }
    if (selection && savedRanges.length > 0 && typeof selection.removeAllRanges === "function") {
      try {
        selection.removeAllRanges();
        for (const range of savedRanges) {
          selection.addRange(range);
        }
      } catch {
        // ignore selection restore errors
      }
    }
    if (prevActive && typeof prevActive.focus === "function") {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {
        // ignore focus restore errors
      }
    }
    if (
      hasWindow &&
      typeof window.scrollTo === "function" &&
      (window.scrollX !== scrollX || window.scrollY !== scrollY)
    ) {
      window.scrollTo(scrollX, scrollY);
    }
  }
}
