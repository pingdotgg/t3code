// oxlint-disable shadcn/no-raw-colors -- The app icon keeps its own colors in every theme.
import type { SVGProps } from "react";

const CELL = 21;
/** Each cell's place, and its turn in the light that runs around the still one in the middle. */
const CELLS: ReadonlyArray<{ readonly x: number; readonly y: number; readonly turn?: number }> = [
  { x: 29, y: 29, turn: 0 },
  { x: 53.5, y: 29, turn: 1 },
  { x: 78, y: 29, turn: 2 },
  { x: 78, y: 53.5, turn: 3 },
  { x: 78, y: 78, turn: 4 },
  { x: 53.5, y: 78, turn: 5 },
  { x: 29, y: 78, turn: 6 },
  { x: 29, y: 53.5, turn: 7 },
  { x: 53.5, y: 53.5 },
];

/** The Better T3 app icon. Its cells light up in turn when the pointer reaches its `group/mark`. */
export function BetterT3Mark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg">
      <rect width="128" height="128" rx="29" fill="#18191b" />
      <rect
        x=".75"
        y=".75"
        width="126.5"
        height="126.5"
        rx="28.25"
        fill="none"
        stroke="#fff"
        strokeOpacity=".12"
        strokeWidth="1.5"
      />
      <g fill="#f5f5f4">
        {CELLS.map(({ x, y, turn }) => (
          <rect
            key={turn ?? "middle"}
            x={x}
            y={y}
            width={CELL}
            height={CELL}
            rx="4"
            className={turn === undefined ? "better-t3-middle" : "better-t3-cell"}
            style={turn === undefined ? undefined : { animationDelay: `${turn * 0.11}s` }}
          />
        ))}
      </g>
    </svg>
  );
}
