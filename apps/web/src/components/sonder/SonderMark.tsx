import { useId } from "react";

import { cn } from "~/lib/utils";
import {
  SONDER_DIAMOND_HALF_DIAGONAL,
  sonderSquares,
  type SonderMarkState,
} from "./sonderMark.logic";

export function SonderMark({
  state,
  size,
  className,
}: {
  state: SonderMarkState;
  size: number;
  className?: string;
}) {
  const clipId = useId();
  const litCount = Math.min(8, Math.max(0, state.lit));
  const cut = size <= 32 ? "small" : "master";
  const half = SONDER_DIAMOND_HALF_DIAGONAL[cut];
  const diamondPath = `M50 ${50 - half} L${50 + half} 50 L50 ${50 + half} L${50 - half} 50 Z`;
  const fill = state.diamond === "on" ? 1 : state.diamondFill;
  const fillTop = 50 + half - 2 * half * fill;

  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={cn("shrink-0", className)}
      data-sonder-mark=""
      data-diamond={state.diamond}
      data-pulse={state.pulse ? "true" : "false"}
    >
      {sonderSquares(cut).map((square, index) => {
        const lit = index < litCount;
        const animated = state.pulse && (lit || litCount === 0);
        return (
          <rect
            key={`${square.x}-${square.y}`}
            x={square.x}
            y={square.y}
            width={square.size}
            height={square.size}
            className={cn(
              "fill-current",
              !lit && "opacity-20",
              animated && "motion-safe:animate-status-pulse",
            )}
            style={animated ? { animationDelay: `${index * 120}ms` } : undefined}
            data-lit={lit ? "true" : "false"}
          />
        );
      })}
      <g className={state.diamond === "warn" ? "text-warning-foreground" : undefined}>
        <path d={diamondPath} className="fill-current opacity-20" />
        <clipPath id={clipId}>
          <rect x="0" y={fillTop} width="100" height="100" />
        </clipPath>
        {fill > 0 ? (
          <path d={diamondPath} className="fill-current" clipPath={`url(#${clipId})`} />
        ) : null}
      </g>
    </svg>
  );
}
