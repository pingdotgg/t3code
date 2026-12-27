import { PIPELINE_WORDMARK_BOX, PIPELINE_WORDMARK_PATH } from "@t3tools/shared/pipelineBrand";
import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  const { x, y, width, height } = PIPELINE_WORDMARK_BOX;
  return (
    <svg {...props} viewBox={`${x} ${y} ${width} ${height}`} xmlns="http://www.w3.org/2000/svg">
      <path d={PIPELINE_WORDMARK_PATH} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
