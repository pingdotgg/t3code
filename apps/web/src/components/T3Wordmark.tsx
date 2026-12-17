import { useId, type SVGProps } from "react";

// Same shape as assets/prod/logo.svg; the app draws it at 16-20 px, so it uses the
// small-size prompt (solid strokes) instead of the docking-hole dots.
export const BISCUIT_PATH =
  "M50 8A9.83 9.83 0 0 1 66.07 11.2A9.83 9.83 0 0 1 79.7 20.3A9.83 9.83 0 0 1 88.8 33.93A9.83 9.83 0 0 1 92 50A9.83 9.83 0 0 1 88.8 66.07A9.83 9.83 0 0 1 79.7 79.7A9.83 9.83 0 0 1 66.07 88.8A9.83 9.83 0 0 1 50 92A9.83 9.83 0 0 1 33.93 88.8A9.83 9.83 0 0 1 20.3 79.7A9.83 9.83 0 0 1 11.2 66.07A9.83 9.83 0 0 1 8 50A9.83 9.83 0 0 1 11.2 33.93A9.83 9.83 0 0 1 20.3 20.3A9.83 9.83 0 0 1 33.93 11.2A9.83 9.83 0 0 1 50 8Z";

/** The >_ prompt cut out of the biscuit at small sizes, drawn as a 9-unit round stroke. */
export const BISCUIT_PROMPT_PATH = "M28 33 L44 49 L28 65 M55 65 H72";

/** Biscuit Code's mark (the prompt biscuit). Keeps the upstream name to keep the fork's diff small. */
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  const maskId = useId();
  return (
    <svg {...props} viewBox="0 0 100 100" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
      <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
        {/* oxlint-disable-next-line shadcn/no-raw-colors -- mask luminance: white keeps, black cuts */}
        <rect width="100" height="100" fill="#fff" />
        <path
          d={BISCUIT_PROMPT_PATH}
          fill="none"
          // oxlint-disable-next-line shadcn/no-raw-colors -- mask luminance: black cuts the prompt out
          stroke="#000"
          strokeWidth="9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </mask>
      <path d={BISCUIT_PATH} mask={`url(#${maskId})`} />
    </svg>
  );
}
