import type { SVGProps } from "react";

/** The app's mark: two context rings around the agent. It matches the rings and core layers of the app icon. */
export function ContextAgentMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="18 14 86.82 100" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M103.36 99.36A50 50 0 1 1 103.36 28.64A5 5 0 0 1 96.28 35.72A40 40 0 1 0 96.28 92.28A5 5 0 0 1 103.36 99.36Z"
        fill="currentColor"
      />
      <path
        d="M90.63 86.63A32 32 0 1 1 90.63 41.37A5 5 0 0 1 83.56 48.44A22 22 0 1 0 83.56 79.56A5 5 0 0 1 90.63 86.63Z"
        fill="currentColor"
      />
      <circle cx="68" cy="64" r="10" fill="currentColor" />
    </svg>
  );
}
