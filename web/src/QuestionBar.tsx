import React, { useEffect, useState } from "react";
import type { PendingQuestion } from "../../src/types.ts";

export function QuestionBar({
  question,
  busy,
  onSelect,
  onSubmitText,
}: {
  question: PendingQuestion;
  busy: boolean;
  onSelect: (optionId: string) => void;
  onSubmitText?: (text: string) => Promise<boolean> | void;
}) {
  const [customText, setCustomText] = useState("");
  const commandText = question.command || question.about;
  const questionKey = `${question.topic ?? ""}|${question.place ?? ""}|${question.text}|${question.command ?? ""}|${question.about ?? ""}|${question.write ? "1" : "0"}`;

  useEffect(() => {
    setCustomText("");
  }, [questionKey]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = customText.trim();
    if (!trimmed || busy || !onSubmitText) return;
    const ok = await onSubmitText(trimmed);
    if (ok !== false) {
      setCustomText("");
    }
  };

  return (
    <div className="question-dock">
      <div className="question-card" role="region" aria-label="Pending approval">
        <div className="question-head">
          <span className="dot dot-blocked" aria-hidden="true" />
          <span className="question-topic">{question.topic || "Approval required"}</span>
          {question.place && <span className="question-place">· {question.place}</span>}
        </div>
        {question.text && <div className="question-text">{question.text}</div>}
        {commandText && (
          <pre className="question-cmd">
            <code>{commandText}</code>
          </pre>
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
        {question.write && (
          <form className="question-write-row" onSubmit={(e) => void handleSubmit(e)}>
            <input
              type="text"
              className="question-write-input"
              value={customText}
              disabled={busy}
              placeholder="Type a custom reply…"
              aria-label="Custom reply"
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
      </div>
    </div>
  );
}
