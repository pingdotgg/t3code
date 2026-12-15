export function DraftSketchUnderline({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      fill="none"
      viewBox="0 0 200 20"
      preserveAspectRatio="none"
      className={`pointer-events-none absolute -left-[3%] top-[calc(100%-0.16em)] h-[0.85em] w-[106%] overflow-visible stroke-current ${className ?? ""}`}
    >
      <g strokeLinecap="round">
        <path
          d="M1 13 C 40 9, 90 15, 130 10 S 185 8, 199 9"
          strokeWidth={2.2}
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M6 16 C 50 11, 100 17, 150 12 S 190 12, 196 12"
          strokeWidth={1.3}
          opacity={0.7}
          vectorEffect="non-scaling-stroke"
        />
      </g>
    </svg>
  );
}
