import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { PROFILE_COLORS } from "~/state/desktopProfiles";

const ARROW_STEPS: Record<string, number> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

export function ProfileColorPicker({
  value,
  onChange,
}: {
  readonly value: string;
  readonly onChange: (color: string) => void;
}) {
  const gt = useGT();
  const selectedIndex = Math.max(
    0,
    PROFILE_COLORS.findIndex((color) => color === value),
  );

  // A radio group is one Tab stop; arrow keys move focus and the selection together.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = ARROW_STEPS[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const index = (selectedIndex + step + PROFILE_COLORS.length) % PROFILE_COLORS.length;
    onChange(PROFILE_COLORS[index]!);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")[index]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label={gt`Profile color`}
      className="flex gap-2"
      onKeyDown={onKeyDown}
    >
      {PROFILE_COLORS.map((color, index) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={color === value}
          aria-label={color}
          tabIndex={index === selectedIndex ? 0 : -1}
          className="flex size-6 items-center justify-center rounded-full text-white focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          style={{ backgroundColor: color }}
          onClick={() => onChange(color)}
        >
          {color === value ? <CheckIcon className="size-3.5" strokeWidth={3} /> : null}
        </button>
      ))}
    </div>
  );
}
