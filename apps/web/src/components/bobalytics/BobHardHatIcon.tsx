import type { SVGProps } from "react";

// IBM Bob's mark (a hard hat over a face, as in the provider's own icon) redrawn as 2px
// strokes on a 24px grid, so it carries the same weight as the Lucide icons beside it.
export function BobHardHatIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <path d="M2 11h20" />
      <path d="M4 11a8 8 0 0 1 6-7.75" />
      <path d="M14 3.25A8 8 0 0 1 20 11" />
      <path d="M10 8V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v5" />
      <path d="M5 14.5V16a6 6 0 0 0 6 6h2a6 6 0 0 0 6-6v-1.5" />
      <path d="M9 15.5h.01" />
      <path d="M15 15.5h.01" />
      <path d="M10 18.5c1.2.7 2.8.7 4 0" />
    </svg>
  );
}
