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
      
      <rect x="1" y="1" width="46" height="46" rx="13" fill="#080b12" />
      <path d="M12 12h24v6H27v18h-6V18h-9z" fill="#4d8dff" />
      <path d="M29 24h7v12h-7z" fill="#f5f8ff" opacity=".96" />
    </svg>
  );
}
