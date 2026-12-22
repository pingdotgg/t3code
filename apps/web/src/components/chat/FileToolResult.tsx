import { cn } from "../../lib/utils";

export const fileToolResultFrameClassName = "rounded-md border border-border/70 bg-muted/45";

export const fileToolResultTextClassName =
  "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text";

export const fileToolResultGridClassName = "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3";

export const fileToolResultLineNumberClassName = "text-right tabular-nums select-none";

export function FileToolResultPath(props: {
  readonly path: string;
  readonly className?: string;
  readonly keepFileName?: boolean;
}) {
  const slash = props.path.lastIndexOf("/");
  return (
    <span
      dir="ltr"
      className={cn(
        props.keepFileName && "flex min-w-0 items-baseline overflow-hidden",
        props.className,
      )}
    >
      {slash >= 0 ? (
        <span
          className={cn("text-muted-foreground/70", props.keepFileName && "min-w-0 truncate")}
          dir={props.keepFileName ? "rtl" : undefined}
        >
          <bdi dir="ltr">{props.path.slice(0, slash + 1)}</bdi>
        </span>
      ) : null}
      <span
        className={cn("text-foreground/90", props.keepFileName && "max-w-full shrink-0 truncate")}
      >
        {props.path.slice(slash + 1)}
      </span>
    </span>
  );
}
