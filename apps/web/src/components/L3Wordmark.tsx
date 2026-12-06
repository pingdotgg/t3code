import type { SVGProps } from "react";

import geometry from "../../../../assets/l3-geometry.json";

export function L3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox={geometry.monoViewBox} xmlns="http://www.w3.org/2000/svg">
      <path d={geometry.monoPath} fill="currentColor" />
    </svg>
  );
}
