import { useGT } from "gt-react";
import { FileIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";

export interface NoteImageItem {
  readonly id: string;
  readonly name: string;
  readonly src: string | null;
  readonly status: "ready" | "uploading" | "failed";
}

export function NoteImageStrip(props: {
  readonly items: ReadonlyArray<NoteImageItem>;
  readonly onRemove: (id: string) => void;
  readonly onRetry?: (id: string) => void;
}) {
  const gt = useGT();
  if (props.items.length === 0) return <></>;
  return (
    <ul className="flex flex-wrap gap-2" aria-label={gt("Images")}>
      {props.items.map((item) => (
        <li
          key={item.id}
          className={cn(
            "relative flex size-20 shrink-0 overflow-hidden rounded-lg border bg-muted",
            item.status === "failed" ? "border-destructive/36" : "border-border",
          )}
        >
          {item.src === null ? (
            <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-1 p-2 text-muted-foreground">
              <FileIcon aria-hidden className="size-5 shrink-0" />
              <span className="max-w-full truncate text-xs">{item.name}</span>
            </div>
          ) : (
            <img src={item.src} alt={item.name} loading="lazy" className="size-full object-cover" />
          )}
          {item.status === "uploading" ? (
            <span
              role="status"
              aria-label={gt("Uploading {name}", { name: item.name })}
              className="absolute inset-x-0 bottom-0 flex justify-center bg-background/85 py-0.5"
            >
              <Spinner size="xs" aria-hidden />
            </span>
          ) : null}
          {item.status === "failed" && props.onRetry !== undefined ? (
            <span className="absolute bottom-1 left-1 flex">
              <Button
                variant="overlay"
                size="icon-xs"
                aria-label={gt("Retry upload for {name}", { name: item.name })}
                onClick={() => props.onRetry?.(item.id)}
              >
                <RefreshIcon />
              </Button>
            </span>
          ) : null}
          <span className="absolute right-1 top-1 flex">
            <Button
              variant="media-close"
              size="icon-xs"
              aria-label={gt("Remove {name}", { name: item.name })}
              onClick={() => props.onRemove(item.id)}
            >
              <XIcon />
            </Button>
          </span>
        </li>
      ))}
    </ul>
  );
}
