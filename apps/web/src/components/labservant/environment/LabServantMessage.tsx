import { FlaskConicalIcon } from "lucide-react";
import type { ReactNode } from "react";

/** A centered state for the panel and the sections: loading, turned off, not found. */
export function LabServantMessage(props: {
  readonly title: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
      <FlaskConicalIcon aria-hidden className="size-6 text-muted-foreground/60" />
      <p className="text-sm font-medium">{props.title}</p>
      {props.children ? (
        <p className="max-w-60 text-xs text-muted-foreground">{props.children}</p>
      ) : null}
    </div>
  );
}
