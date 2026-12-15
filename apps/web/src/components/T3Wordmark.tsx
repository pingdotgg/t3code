import type { SVGProps } from "react";

import { APP_ICON } from "../moorage/appIcon";

// Moorage Next's mark, in place of upstream's wordmark (TRADEMARK.md).
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  const paint =
    APP_ICON.mark.paint === "stroke"
      ? {
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 2.5,
          strokeLinecap: "round" as const,
          strokeLinejoin: "round" as const,
        }
      : { fill: "currentColor" };
  return (
    <svg {...props} viewBox="0 0 24 24" {...paint} xmlns="http://www.w3.org/2000/svg">
      {APP_ICON.mark.paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
