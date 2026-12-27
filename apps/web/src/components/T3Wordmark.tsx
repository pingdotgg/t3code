import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 40 40" xmlns="http://www.w3.org/2000/svg">
      <g transform="rotate(-37 20 20)">
        <ellipse
          cx="20"
          cy="20"
          rx="18"
          ry="8"
          stroke="currentColor"
          strokeWidth="2.4"
          fill="none"
        />
        <circle cx="23" cy="20" r="5" fill="currentColor" />
        <circle cx="9" cy="14" r="3" fill="currentColor" />
      </g>
    </svg>
  );
}
