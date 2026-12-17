import type { SVGProps } from "react";

/** Biscuit Code's mark (the Ricey Sonder mark). Keeps the upstream name to keep the fork's diff small. */
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 100 100" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
      <path d="M10 10 L25 10 L25 25 L10 25 ZM42.5 10 L57.5 10 L57.5 25 L42.5 25 ZM75 10 L90 10 L90 25 L75 25 ZM10 42.5 L25 42.5 L25 57.5 L10 57.5 ZM50 36.742 L63.258 50 L50 63.258 L36.742 50 ZM75 42.5 L90 42.5 L90 57.5 L75 57.5 ZM10 75 L25 75 L25 90 L10 90 ZM42.5 75 L57.5 75 L57.5 90 L42.5 90 ZM75 75 L90 75 L90 90 L75 90 Z" />
    </svg>
  );
}
