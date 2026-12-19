import type { SVGProps } from "react";

/** ThronNIL wordmark. Kept at the existing component boundary to avoid churn in callers. */
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      {...props}
      viewBox="0 0 224 42"
      role={props.role ?? "img"}
      aria-label={props["aria-label"] ?? "ThronNIL"}
      xmlns="http://www.w3.org/2000/svg"
    >
      <text
        x="1"
        y="31"
        fill="currentColor"
        fontFamily="Inter, ui-sans-serif, system-ui, sans-serif"
        fontSize="30"
        fontWeight="750"
        letterSpacing="-1.4"
      >
        Thron<tspan fill="#4d8dff">NIL</tspan>
      </text>
    </svg>
  );
}
