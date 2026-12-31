import type { SVGProps } from "react";

import { CAP_PATH, D_WITH_EYE_PATH, LOGO_CAP_TRANSFORM } from "./brandPaths";

/** The one-color mark, for small icons beside text. */
export function DumeMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="-6 -14 142 200" fill="currentColor" xmlns="http://www.w3.org/2000/svg" {...props}>
      <path fillRule="evenodd" d={D_WITH_EYE_PATH} />
      <path transform={LOGO_CAP_TRANSFORM} d={CAP_PATH} />
    </svg>
  );
}
