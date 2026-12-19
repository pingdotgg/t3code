import type { SVGProps } from "react";

/** Branded ThronNIL mark; retained component name for compatibility with existing imports. */
export function T3AppIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      {...props}
      viewBox="0 0 48 48"
      role={props.role ?? "img"}
      aria-label={props["aria-label"] ?? "ThronNIL"}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient id="thronnil-mark-gradient" x1="5" y1="4" x2="43" y2="44" gradientUnits="userSpaceOnUse">
          <stop stopColor="#69a7ff" />
          <stop offset="1" stopColor="#2458d8" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="46" height="46" rx="13" fill="#080b12" />
      <path d="M12 12h24v6H27v18h-6V18h-9z" fill="url(#thronnil-mark-gradient)" />
      <path d="M29 24h7v12h-7z" fill="#f5f8ff" opacity=".96" />
    </svg>
  );
}
