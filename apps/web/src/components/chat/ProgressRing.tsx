export function ProgressRing({ percent }: { percent: number | null }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      className="size-3.5 shrink-0 -rotate-90"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    >
      <circle cx="8" cy="8" r="6" opacity="0.18" />
      <circle
        cx="8"
        cy="8"
        r="6"
        pathLength="100"
        className="motion-safe:transition-[stroke-dashoffset] motion-safe:duration-200"
        strokeDasharray="100"
        strokeDashoffset={100 - (percent ?? 35)}
        strokeLinecap={percent === 0 ? "butt" : "round"}
      />
    </svg>
  );
}
