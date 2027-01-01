import type { PendingQuestion } from "../../src/types.ts";

export function QuestionBar({
  question,
  busy,
  onSelect,
}: {
  question: PendingQuestion;
  busy: boolean;
  onSelect: (optionId: string) => void;
}) {
  const commandText = question.command || question.about;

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
      </div>
    </div>
  );
}
