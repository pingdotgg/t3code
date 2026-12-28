const BAR = "h-3 rounded-sm bg-muted-foreground/15";

/** Stands in for a table. The bars share one pulse, so the compositor has one layer to fade. */
export function TableSkeleton() {
  return (
    <div aria-hidden className="overflow-hidden rounded-xl border bg-card shadow-xs/5">
      <div className="divide-y motion-safe:animate-skeleton">
        <div className="flex h-10 items-center gap-6 px-3">
          <div className={`${BAR} w-20`} />
          <div className={`${BAR} w-14`} />
        </div>
        {["w-44", "w-32", "w-52", "w-36"].map((width) => (
          <div key={width} className="flex h-12 items-center gap-6 px-3">
            <div className={`${BAR} ${width}`} />
            <div className={`${BAR} w-16`} />
            <div className={`${BAR} ml-auto w-14`} />
          </div>
        ))}
      </div>
    </div>
  );
}
