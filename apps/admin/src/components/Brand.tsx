export function BrandMark() {
  return (
    <span className="flex items-center gap-2 font-semibold">
      <img src="/favicon.svg" alt="" className="size-6 rounded-md ring-1 ring-border" />
      CabriCode Admin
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
