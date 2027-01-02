import React, { useEffect, useLayoutEffect, useRef, useState } from "react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;
import type { PendingQuestion } from "../../src/types.ts";
import { BackIcon, CheckIcon } from "./Icons.tsx";
import { LinkedText } from "./LinkedText.tsx";
import { Markdown } from "./Markdown.tsx";
import { useVisibleClock } from "./visible-clock.ts";

const DEFAULT_FALLBACK_KEYS = [
  "up",
  "down",
  "left",
  "right",
  "space",
  "tab",
  "enter",
  "esc",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
] as const;

const KEY_LABELS: Record<string, string> = {
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  space: "Space",
  tab: "Tab",
  enter: "Enter",
  esc: "Esc",
};

export function screenKeyLabel(key: string): string {
  return KEY_LABELS[key.toLowerCase()] ?? key;
}

export function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export interface QuestionWriteKeyEventLike {
  readonly key: string;
  readonly code?: string;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

export function shouldBlockQuestionWriteEnter(
  event: QuestionWriteKeyEventLike,
  composing: boolean,
): boolean {
  const isIme =
    composing || Boolean(event.isComposing) || event.keyCode === 229 || event.key === "Process";
  if (!isIme) return false;
  return (
    event.key === "Enter" ||
    (event.key === "Process" && (event.code === "Enter" || event.code === "NumpadEnter"))
  );
}

export function QuestionBar({
  question,
  busy,
  embed = false,
  onSelect,
  onSubmitMulti,
  onSubmitText,
  onBack,
  onSkip,
  onSendScreenKey,
}: {
  question: PendingQuestion;
  busy: boolean;
  embed?: boolean;
  onSelect: (optionId: string) => void;
  onSubmitMulti?: (optionIds: string[], text?: string) => Promise<boolean> | void;
  onSubmitText?: (text: string) => Promise<boolean> | void;
  onBack?: () => void;
  onSkip?: () => void;
  onSendScreenKey?: (key: string) => void;
}) {
  const [customText, setCustomText] = useState(() => question.given?.text ?? "");
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    question.given?.options ? [...question.given.options] : [],
  );
  const nowMs = useVisibleClock(1_000, typeof question.ends === "number");
  const snippetRef = useRef<HTMLPreElement | null>(null);
  const composingRef = useRef(false);

  const questionKey = [
    question.unreadable ? "u" : "s",
    question.topic ?? "",
    question.place ?? "",
    question.text,
    question.command ?? "",
    question.about ?? "",
    question.many ? "m" : "1",
    question.write ? "w" : "0",
    question.sends ? "r" : "0",
    question.options.map((o) => `${o.id}:${o.label}:${o.detail ?? ""}`).join(","),
  ].join("|");

  useEffect(() => {
    composingRef.current = false;
    setCustomText(question.given?.text ?? "");
    setSelectedIds(question.given?.options ? [...question.given.options] : []);
  }, [questionKey]);

  useIsomorphicLayoutEffect(() => {
    const el = snippetRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [question.unreadable, question.screen_snippet]);

  const remainingSeconds =
    typeof question.ends === "number"
      ? Math.max(0, Math.ceil((question.ends - nowMs) / 1_000))
      : typeof question.left === "number"
        ? Math.max(0, Math.ceil(question.left))
        : null;

  const toggleMultiOption = (optionId: string) => {
    setSelectedIds((prev) =>
      prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId],
    );
  };

  const handleWriteInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    if (
      shouldBlockQuestionWriteEnter(
        {
          key: e.key,
          code: e.code,
          isComposing: native.isComposing,
          keyCode: native.keyCode,
        },
        composingRef.current,
      )
    ) {
      e.preventDefault();
    }
  };

  const handleSingleTextSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (composingRef.current) return;
    const trimmed = customText.trim();
    if (!trimmed || busy || !onSubmitText) return;
    const ok = await onSubmitText(trimmed);
    if (ok !== false) {
      setCustomText("");
    }
  };

  const handleMultiSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (composingRef.current || busy) return;
    const trimmed = customText.trim();
    if (selectedIds.length === 0 && !trimmed && !question.optional) return;
    if (onSubmitMulti) {
      const ok = await onSubmitMulti(selectedIds, trimmed || undefined);
      if (ok !== false) {
        setCustomText("");
      }
    } else if (selectedIds.length === 1 && !trimmed) {
      onSelect(selectedIds[0]!);
    } else if (trimmed && onSubmitText) {
      const ok = await onSubmitText(trimmed);
      if (ok !== false) setCustomText("");
    }
  };

  const topicLabel =
    question.topic ||
    (question.unreadable
      ? "Terminal prompt"
      : question.sends
        ? "Review answers"
        : question.plan
          ? "Plan approval"
          : question.prose
            ? "Question"
            : "Approval required");

  const fallbackKeys = question.keys && question.keys.length > 0 ? question.keys : DEFAULT_FALLBACK_KEYS;
  const navKeys = fallbackKeys.filter((k) => !/^\d$/.test(k));
  const numKeys = fallbackKeys.filter((k) => /^\d$/.test(k));

  const hasSeparateCommandAndAbout =
    Boolean(question.command) &&
    Boolean(question.about) &&
    question.about!.trim() !== question.command!.trim();
  const singleCodeBlock = question.command || question.about;
  const hasRichDetails = question.options.some((opt) => Boolean(opt.detail) || Boolean(opt.away));

  return (
    <div className="question-dock">
      <div
        className="question-card"
        role="region"
        aria-label={question.unreadable ? "Terminal prompt" : question.prose ? "Question" : "Pending approval"}
      >
        <div className="question-head">
          <span className="dot dot-blocked" aria-hidden="true" />
          <span className="question-topic">{topicLabel}</span>
          {question.place && <span className="question-place">· {question.place}</span>}
          {remainingSeconds !== null && (
            <span className="question-countdown" title="Time before automatic denial">
              · {formatCountdown(remainingSeconds)}
            </span>
          )}
          {question.back && onBack && (
            <button
              type="button"
              className="question-back-btn"
              disabled={busy}
              onClick={onBack}
            >
              <BackIcon size={12} />
              <span>Back</span>
            </button>
          )}
        </div>

        {question.unreadable ? (
          <>
            <div className="question-text question-unreadable-note">
              This prompt could not be parsed structurally. Respond key by key:
            </div>
            {question.screen_snippet && (
              <pre ref={snippetRef} className="question-cmd question-screen-snippet">
                <code>
                  <LinkedText text={question.screen_snippet} embed={embed} />
                </code>
              </pre>
            )}
            <div className="question-keys-group">
              <div className="question-keys-row">
                {navKeys.map((key) => (
                  <button
                    key={key}
                    type="button"
                    disabled={busy || !onSendScreenKey}
                    className={`opt-btn key-btn${key === "enter" ? " primary" : ""}`}
                    onClick={() => onSendScreenKey?.(key)}
                  >
                    {screenKeyLabel(key)}
                  </button>
                ))}
              </div>
              {numKeys.length > 0 && (
                <div className="question-keys-row">
                  {numKeys.map((key) => (
                    <button
                      key={key}
                      type="button"
                      disabled={busy || !onSendScreenKey}
                      className="opt-btn key-btn key-digit"
                      onClick={() => onSendScreenKey?.(key)}
                    >
                      {key}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            {question.text &&
              (question.prose ? (
                <div className="question-text question-prose">
                  <Markdown text={question.text} embed={embed} />
                </div>
              ) : (
                <div className="question-text">
                  <LinkedText text={question.text} embed={embed} />
                </div>
              ))}

            {question.plan && question.about ? (
              <div className="question-plan-md">
                <Markdown text={question.about} embed={embed} />
              </div>
            ) : hasSeparateCommandAndAbout ? (
              <>
                <div className="question-about-note">
                  <LinkedText text={question.about!} embed={embed} />
                </div>
                <pre className="question-cmd">
                  <code>
                    <LinkedText text={question.command!} embed={embed} />
                  </code>
                </pre>
              </>
            ) : (
              singleCodeBlock && (
                <pre className="question-cmd">
                  <code>
                    <LinkedText text={singleCodeBlock} embed={embed} />
                  </code>
                </pre>
              )
            )}

            {question.many ? (
              <form className="question-multi-form" onSubmit={(e) => void handleMultiSubmit(e)}>
                {question.options.length > 0 && (
                  <div className="question-multi-list" role="group" aria-label="Select options">
                    {question.options.map((opt) => {
                      const checked = selectedIds.includes(opt.id);
                      const disabled = busy || Boolean(opt.away);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          disabled={disabled}
                          className={`opt-choice${checked ? " selected" : ""}${opt.away ? " away" : ""}`}
                          onClick={() => toggleMultiOption(opt.id)}
                        >
                          <span className={`opt-check${checked ? " checked" : ""}`} aria-hidden="true">
                            {checked && <CheckIcon size={11} />}
                          </span>
                          <span className="opt-choice-body">
                            <span className="opt-choice-label">{opt.label}</span>
                            {opt.detail && <span className="opt-choice-detail">{opt.detail}</span>}
                            {opt.away && (
                              <span className="opt-choice-away">Answer in terminal</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {question.write && (
                  <input
                    type="text"
                    className="question-write-input"
                    value={customText}
                    disabled={busy}
                    placeholder="Add a custom note…"
                    aria-label="Custom reply"
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false;
                    }}
                    onKeyDown={handleWriteInputKeyDown}
                    onChange={(e) => setCustomText(e.target.value)}
                  />
                )}

                <div className="question-actions">
                  <button
                    type="submit"
                    className="opt-btn primary"
                    disabled={
                      busy ||
                      (selectedIds.length === 0 && !customText.trim() && !question.optional)
                    }
                  >
                    {selectedIds.length > 0 ? `Submit (${selectedIds.length})` : "Submit"}
                  </button>
                  {question.optional && onSkip && (
                    <button
                      type="button"
                      className="opt-btn"
                      disabled={busy}
                      onClick={onSkip}
                    >
                      Skip
                    </button>
                  )}
                </div>
              </form>
            ) : (
              <>
                {(question.options.length > 0 || question.optional) && (
                  <div className={`question-actions${hasRichDetails ? " stacked" : ""}`}>
                    {question.options.map((opt, idx) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={busy || Boolean(opt.away)}
                        className={`opt-btn${idx === 0 && !opt.away ? " primary" : ""}${hasRichDetails ? " detailed" : ""}${opt.away ? " away" : ""}`}
                        title={opt.detail ?? undefined}
                        onClick={() => onSelect(opt.id)}
                      >
                        <span className="opt-btn-label">{opt.label}</span>
                        {opt.detail && <span className="opt-btn-detail">{opt.detail}</span>}
                        {opt.away && <span className="opt-btn-away">Answer in terminal</span>}
                      </button>
                    ))}
                    {question.optional && onSkip && (
                      <button
                        type="button"
                        disabled={busy}
                        className="opt-btn"
                        onClick={onSkip}
                      >
                        Skip
                      </button>
                    )}
                  </div>
                )}

                {question.write && (
                  <form
                    className="question-write-row"
                    onSubmit={(e) => void handleSingleTextSubmit(e)}
                  >
                    <input
                      type="text"
                      className="question-write-input"
                      value={customText}
                      disabled={busy}
                      placeholder="Type a custom reply…"
                      aria-label="Custom reply"
                      onCompositionStart={() => {
                        composingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        composingRef.current = false;
                      }}
                      onKeyDown={handleWriteInputKeyDown}
                      onChange={(e) => setCustomText(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="question-write-send"
                      disabled={busy || !customText.trim()}
                    >
                      Send
                    </button>
                  </form>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
