import type { ReactNode } from "react";

import { cn } from "../../../lib/utils";

/** One gate as the almanac's mark: gold ruled box, small caps. NA is quiet. */
export function Stamp({
  gate,
  word,
  tone,
}: {
  readonly gate: ReactNode;
  readonly word: ReactNode;
  readonly tone: "mark" | "quiet" | "fail";
}) {
  return (
    <li
      className={cn(
        "arch-label inline-flex min-h-11 items-center gap-1.5 border px-2 text-sm tabular-nums",
        tone === "mark" && "border-arch-gold font-semibold text-arch-gold",
        tone === "fail" && "border-arch-forest bg-transparent font-semibold text-arch-forest",
        tone === "quiet" && "border-arch-forest/30 text-arch-forest/75",
      )}
    >
      <span>{gate}</span>
      <span>{word}</span>
    </li>
  );
}
