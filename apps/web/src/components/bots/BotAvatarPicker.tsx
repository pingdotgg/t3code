import {
  BotAvatarShape,
  type BotAvatar as BotAvatarValue,
  type BotAvatarColor,
} from "@t3tools/contracts";

import { cn } from "~/lib/utils";
import { BOT_AVATAR_COLOR_HEX, BotAvatar } from "./BotAvatar";

const SHAPE_LABELS: Readonly<Record<BotAvatarShape, string>> = {
  circle: "Pebble",
  squircle: "Buddy with ears",
  square: "Cushion",
  hexagon: "Bean",
  diamond: "Pillow",
  bell: "Bell",
};

const CURATED_COLORS: ReadonlyArray<readonly [BotAvatarColor, string]> = [
  ["gray", "Gray"],
  ["red", "Red"],
  ["orange", "Orange"],
  ["amber", "Amber"],
  ["lime", "Lime"],
  ["emerald", "Emerald"],
  ["teal", "Teal"],
  ["sky", "Sky blue"],
  ["blue", "Blue"],
  ["violet", "Violet"],
  ["pink", "Pink"],
  ["white", "White"],
  ["black", "Black"],
];

const SWATCH_BUTTON =
  "flex items-center justify-center rounded-lg border border-transparent outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-checked:border-ring aria-checked:bg-accent";

export function BotAvatarPicker({
  value,
  onChange,
}: {
  readonly value: BotAvatarValue;
  readonly onChange: (avatar: BotAvatarValue) => void;
}) {
  return (
    <div className="grid gap-3">
      <div role="radiogroup" aria-label={"Face"} className="grid grid-cols-6 gap-1.5">
        {BotAvatarShape.literals.map((shape) => (
          <button
            key={shape}
            type="button"
            role="radio"
            aria-checked={value.shape === shape}
            aria-label={SHAPE_LABELS[shape]}
            className={cn(SWATCH_BUTTON, "aspect-square p-1.5")}
            onClick={() => onChange({ ...value, shape })}
          >
            <BotAvatar avatar={{ ...value, shape }} size="md" />
          </button>
        ))}
      </div>
      <div role="radiogroup" aria-label={"Color"} className="flex flex-wrap gap-1.5">
        {CURATED_COLORS.map(([color, label]) => (
          <button
            key={color}
            type="button"
            role="radio"
            aria-checked={value.coverColor === color}
            aria-label={label}
            className={cn(SWATCH_BUTTON, "size-7 rounded-full")}
            onClick={() => onChange({ ...value, coverColor: color })}
          >
            <svg viewBox="0 0 20 20" aria-hidden className="size-5">
              <circle cx={10} cy={10} r={9} fill={BOT_AVATAR_COLOR_HEX[color]} />
            </svg>
          </button>
        ))}
      </div>
    </div>
  );
}
