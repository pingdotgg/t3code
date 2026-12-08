import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";

import { PROFILE_COLORS } from "~/state/desktopProfiles";

export function ProfileColorPicker({
  value,
  onChange,
}: {
  readonly value: string;
  readonly onChange: (color: string) => void;
}) {
  const gt = useGT();
  return (
    <div role="radiogroup" aria-label={gt`Profile color`} className="flex gap-2">
      {PROFILE_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={color === value}
          aria-label={color}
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
