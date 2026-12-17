import type { SVGProps } from "react";

import { SONDER_MASTER_PATH } from "./sonder/sonderMark.logic";

/** Biscuit Code's mark (the Ricey Sonder mark). Keeps the upstream name to keep the fork's diff small. */
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 100 100" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
      <path d={SONDER_MASTER_PATH} />
    </svg>
  );
}
