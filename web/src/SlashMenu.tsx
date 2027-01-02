import { type RefObject, useEffect, useRef } from "react";
import type { SlashCommand } from "../../src/types.ts";

export function SlashMenu({
  menuRef,
  maxHeight,
  commands,
  activeIndex,
  onHover,
  onSelect,
}: {
  menuRef?: RefObject<HTMLDivElement | null>;
  maxHeight?: number;
  commands: readonly SlashCommand[];
  activeIndex: number;
  onHover: (index: number) => void;
  onSelect: (cmd: SlashCommand) => void;
}) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const el = itemRefs.current[activeIndex];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, commands.length]);

  if (commands.length === 0) return null;

  return (
    <div
      ref={menuRef}
      className="slash-menu"
      style={maxHeight !== undefined ? { maxHeight: `${maxHeight}px` } : undefined}
      role="listbox"
      aria-label="Commands"
    >
      {commands.map((cmd, idx) => {
        const selected = idx === activeIndex;
        const prefix = cmd.sign ?? "/";
        return (
          <button
            key={`${prefix}:${cmd.name}`}
            ref={(node) => {
              itemRefs.current[idx] = node;
            }}
            type="button"
            role="option"
            aria-selected={selected}
            className={`slash-item${selected ? " active" : ""}`}
            onMouseEnter={() => onHover(idx)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelect(cmd)}
          >
            <span className="slash-name">
              {prefix}
              {cmd.name}
            </span>
            {cmd.about && <span className="slash-about">{cmd.about}</span>}
          </button>
        );
      })}
    </div>
  );
}
