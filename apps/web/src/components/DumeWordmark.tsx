import type { SVGProps } from "react";

import { DUME_WORDMARK_PATH } from "./dumeWordmarkPath";

export function DumeWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="15.5309 37 94.3941 56.96" xmlns="http://www.w3.org/2000/svg">
      <path d={DUME_WORDMARK_PATH} fill="currentColor" />
    </svg>
  );
}
