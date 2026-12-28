export function BrandMark() {
  return (
    <span className="flex items-baseline gap-1.5 text-lg font-medium tracking-tight">
      <svg aria-hidden viewBox="15.53 37 94.4 56.96" className="h-3 w-auto shrink-0">
        <path
          fill="currentColor"
          d="M40 37H53.5L29 65.48L53.5 93.96H40L15.53 65.48ZM85.46 37H71.96L96.46 65.48L71.96 93.96H85.46L109.93 65.48ZM52.2 47L57.7 57.5H67.76L73.26 47L78 62.5L62.73 86L47.46 62.5Z"
        />
      </svg>
      <span>
        CabriCode <span className="text-muted-foreground">Admin</span>
      </span>
    </span>
  );
}

export function Attribution() {
  return (
    <p className="text-xs text-pretty text-muted-foreground">
      CabriCode is an unofficial fork based on the MIT-licensed T3 Code source code, not affiliated
      with or endorsed by T3 Tools, Inc.
    </p>
  );
}
