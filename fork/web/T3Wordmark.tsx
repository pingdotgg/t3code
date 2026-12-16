// Loaded in place of upstream's T3Wordmark when a bundle is built (fork/rebrand.ts): the glass I-beam's silhouette
// (fork/brand/brand.mjs's MARK_PATH), as the phone's stand-in draws it, with upstream's export and props, so the sidebar, a
// standalone page and the work log's own tools draw the fork's mark: in the brand's ice where the stock palette sets it.
import type { SVGProps } from "react";

const I_BEAM =
  "M23.3 14L76.7 14L77.8 14.5L78.1 15.4L78.1 31.8L77.8 32.5L74.3 35.1L60.8 35.1L59.5 35.5L58.7 36.2L58.7 60.6L58.8 64.5L59.3 65.1L60.1 65.5L74.3 65.6L77.9 67.8L78.2 75.4L78 85.3L76.8 86L63.1 86.1L23.2 86L22.2 85.5L21.9 84.9L21.9 68.3L22.2 67.6L25.7 65.6L39.6 65.5L41 64.8L41.3 63.8L41.2 36L39.3 35.1L25.7 35.1L22.1 32.5L21.9 15.3L22.5 14.3L23.2 14Z";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="21.5 13.5 57 73" xmlns="http://www.w3.org/2000/svg">
      {/* Inline: Tailwind scans apps/web, not fork/, so a class here would never be generated. */}
      <path d={I_BEAM} style={{ fill: "var(--brand-mark, currentColor)" }} />
    </svg>
  );
}
