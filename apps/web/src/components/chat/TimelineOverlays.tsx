import { T } from "gt-react";
import { ChevronDownIcon, PaperclipIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ComposerBanner } from "./ComposerBanner";

export function WorkspaceFileDropOverlay() {
  return (
    <div
      className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/60 bg-primary/[0.035]"
      data-chat-workspace-drop-overlay="true"
    >
      <div
        role="status"
        className="flex items-center gap-2 rounded-full border border-primary/25 bg-background/95 px-4 py-2.5 text-sm font-medium text-foreground shadow-lg"
      >
        <PaperclipIcon className="size-4 text-primary" aria-hidden="true" />
        <T>Drop files to attach</T>
      </div>
    </div>
  );
}

/**
 * Sits `bottom` pixels up, clear of the composer and its attached banners. The summary names
 * what waits at the end of the timeline, which is out of view while it shows.
 */
export function ScrollToEndButton(props: {
  readonly bottom: number;
  readonly summary: string | null;
  readonly onScrollToEnd: () => void;
}) {
  return (
    <div
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex justify-center py-1.5"
      style={{ bottom: props.bottom }}
    >
      <Button
        data-scroll-to-end="true"
        onPointerDown={(event) => event.preventDefault()}
        onClick={props.onScrollToEnd}
        className="pointer-events-auto"
        size="xs"
        variant="glass"
      >
        <ChevronDownIcon className="size-3.5" />
        <T>Scroll to end</T>
        {props.summary === null ? null : (
          <span className="text-muted-foreground">
            <span aria-hidden>· </span>
            {props.summary}
          </span>
        )}
      </Button>
    </div>
  );
}

/** Announces rewind progress outside the inert composer. */
export function TimelineRewindStatus(props: {
  readonly label: string | null;
  readonly bottom: number;
}) {
  return (
    <div
      role="status"
      className="chat-banner-lane pointer-events-none absolute z-30 flex justify-center px-3"
      style={{ bottom: props.bottom }}
    >
      {props.label !== null ? (
        <ComposerBanner.Root detached width="content">
          <ComposerBanner.Row>
            <ComposerBanner.Icon>
              <Spinner size="xs" />
            </ComposerBanner.Icon>
            <ComposerBanner.Content>{props.label}</ComposerBanner.Content>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      ) : null}
    </div>
  );
}
