import { useGT } from "gt-react";
import { ImageOffIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";

/**
 * A button over the still frame: one quiet frosted pill in the frame's own ink, also for an `<a>`
 * rendered through `render`.
 */
export function MediaStillButton(props: ComponentProps<typeof Button>) {
  return <Button {...props} size="xs" variant="media-still" />;
}

export function MediaUnavailableText(props: {
  readonly kind?: "image" | "video" | undefined;
  readonly name?: string | undefined;
  readonly detail?: string | undefined;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  return (
    <span
      data-thread-find-ignore
      className={cn("flex max-w-full flex-col items-center gap-1 text-center", props.className)}
    >
      <span className="text-xs text-(--media-still-ink)/75">
        {props.kind === "video" ? gt`Video unavailable` : gt`Image unavailable`}
      </span>
      {props.name ? (
        <span className="line-clamp-1 max-w-full text-2xs break-all text-black/55 dark:text-white/45">
          {props.name}
        </span>
      ) : null}
      {props.detail ? (
        <span className="line-clamp-3 max-w-72 text-2xs text-balance text-(--media-still-ink)/60">
          {props.detail}
        </span>
      ) : null}
    </span>
  );
}

/**
 * What an empty media frame is waiting for. The animated cover hides it, so it is seen when there is
 * none. It waits a moment, so media that loads promptly never flashes it.
 */
export function MediaWaitLabel({ children }: { readonly children: string }) {
  return (
    <span
      data-thread-find-ignore
      className="[container-type:size] absolute inset-0 flex items-center justify-center text-xs text-muted-foreground transition-opacity delay-300 duration-150 starting:opacity-0"
    >
      <span className="media-still-text">{children}</span>
    </span>
  );
}

/**
 * Fills the frame of an image that cannot be shown with the loading mosaic, held still. A frame too
 * small for the words shows an icon.
 */
export function MediaUnavailable(props: {
  readonly kind?: "image" | "video" | undefined;
  readonly name?: string | undefined;
  readonly detail?: string | undefined;
}) {
  return (
    <span className="media-still [container-type:size] container-unskipped absolute inset-0 flex items-center justify-center rounded-[inherit] p-3">
      <MediaUnavailableText {...props} className="media-still-text" />
      <ImageOffIcon aria-hidden className="media-still-icon size-4 text-(--media-still-ink)/50" />
    </span>
  );
}
