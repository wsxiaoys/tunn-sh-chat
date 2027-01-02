import type { RefObject } from "react";
import type { ChatRuns, ModelChoiceItem } from "../../src/types.ts";
import { CheckIcon } from "./Icons.tsx";
import { findActiveModel, formatEffortLabel } from "./model-picker.ts";

export function ModelPicker({
  menuRef,
  maxHeight,
  models,
  runs,
  keeps,
  busy,
  error,
  onSelectModel,
  onSelectEffort,
}: {
  menuRef?: RefObject<HTMLDivElement | null>;
  maxHeight?: number;
  models: readonly ModelChoiceItem[];
  runs?: ChatRuns;
  keeps?: boolean;
  busy: boolean;
  error: string | null;
  onSelectModel: (modelId: string) => void;
  onSelectEffort: (effort: string) => void;
}) {
  if (models.length === 0) return null;

  const activeModel = findActiveModel(models, runs);
  const efforts = activeModel?.efforts ?? [];
  const activeEffort =
    (runs?.effort?.trim() || activeModel?.usual?.trim() || null)?.toLowerCase() ?? null;

  return (
    <div
      ref={menuRef}
      className="model-menu"
      style={maxHeight !== undefined ? { maxHeight: `${maxHeight}px` } : undefined}
      role="dialog"
      aria-label="Model and effort"
    >
      {efforts.length > 0 && (
        <div className="model-effort-section">
          <div className="model-section-label">Effort</div>
          <div className="model-effort-row" role="group" aria-label="Effort level">
            {efforts.map((effort) => {
              const isCurrent = activeEffort === effort.toLowerCase();
              return (
                <button
                  key={effort}
                  type="button"
                  disabled={busy}
                  aria-pressed={isCurrent}
                  className={`model-effort-btn${isCurrent ? " active" : ""}`}
                  onClick={() => onSelectEffort(effort)}
                >
                  {formatEffortLabel(effort)}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="model-list-section">
        <div className="model-section-label">Model</div>
        <div className="model-list" role="listbox" aria-label="Models">
          {models.map((model) => {
            const isCurrent = activeModel?.id === model.id;
            return (
              <button
                key={model.id}
                type="button"
                role="option"
                aria-selected={isCurrent}
                disabled={busy}
                className={`model-item${isCurrent ? " active" : ""}`}
                onClick={() => onSelectModel(model.id)}
              >
                <span className="model-item-name">{model.name}</span>
                {isCurrent && <CheckIcon size={13} className="model-item-check" />}
              </button>
            );
          })}
        </div>
      </div>

      {error && (
        <div className="model-menu-error" role="alert">
          {error}
        </div>
      )}

      {keeps && (
        <div className="model-menu-note">Also updates default for new sessions</div>
      )}
    </div>
  );
}
