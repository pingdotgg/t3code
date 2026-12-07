import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 40 24" xmlns="http://www.w3.org/2000/svg">
      <text
        x="20"
        y="19"
        textAnchor="middle"
        fontFamily="system-ui, sans-serif"
        fontSize="20"
        fontWeight="700"
        fill="currentColor"
      >
        NH
      </text>
    </svg>
  );
}
