import type { SVGProps } from "react";

import { T3_WORDMARK_PATH, T3_WORDMARK_VIEWBOX } from "./t3WordmarkPath";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      {...props}
      viewBox={`${T3_WORDMARK_VIEWBOX.x} ${T3_WORDMARK_VIEWBOX.y} ${T3_WORDMARK_VIEWBOX.width} ${T3_WORDMARK_VIEWBOX.height}`}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d={T3_WORDMARK_PATH} fill="currentColor" />
    </svg>
  );
}
