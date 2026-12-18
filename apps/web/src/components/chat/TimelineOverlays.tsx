import { T, useGT } from "gt-react";
import { ChevronDownIcon, PaperclipIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { WorkingAnimationGlyph } from "./WorkingAnimation";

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
  readonly isWorking?: boolean;
  readonly onCustomizeWorkingAnimation?: () => void;
}) {
  const gt = useGT();
  const workingAnimation = useClientSettings((settings) => settings.workingAnimation);
  const workingAnimationColor = useClientSettings((settings) => settings.workingAnimationColor);
  const workingAnimationCustom = useClientSettings((settings) => settings.workingAnimationCustom);

  const showWorkingPill = props.isWorking === true && workingAnimation !== "none";

  return (
    <div
      className="chat-scroll-to-bottom pointer-events-none absolute z-30 flex justify-center py-1.5"
      style={{ bottom: props.bottom }}
    >
      {showWorkingPill ? (
        <div
          data-working-scroll-pill="true"
          className="group/scroll-pill pointer-events-auto inline-flex items-center gap-1 rounded-full border border-border/80 bg-popover/90 p-0.5 ps-1.5 pe-2.5 text-xs font-medium text-foreground shadow-md backdrop-blur-md transition-colors hover:border-border hover:bg-popover"
        >
          <SharedTooltipTrigger
            label={gt`Customize working animation`}
            render={
              <button
                type="button"
                aria-label={gt`Customize working animation`}
                onPointerDown={(event) => event.preventDefault()}
                onClick={props.onCustomizeWorkingAnimation}
                className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              />
            }
          >
            <WorkingAnimationGlyph
              variant={workingAnimation}
              size={16}
              color={workingAnimationColor}
              custom={workingAnimationCustom}
            />
          </SharedTooltipTrigger>
          <button
            type="button"
            data-scroll-to-end="true"
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.onScrollToEnd}
            className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full pe-0.5 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            <span className="inline-flex items-center gap-1 group-hover/scroll-pill:hidden group-focus-within/scroll-pill:hidden">
              <span>
                <T>Working…</T>
              </span>
              {props.summary === null ? null : (
                <span className="text-muted-foreground">
                  <span aria-hidden>· </span>
                  {props.summary}
                </span>
              )}
            </span>
            <span className="hidden items-center gap-1 group-hover/scroll-pill:inline-flex group-focus-within/scroll-pill:inline-flex">
              <span>
                <T>Scroll to end</T>
              </span>
              {props.summary === null ? null : (
                <span className="text-muted-foreground">
                  <span aria-hidden>· </span>
                  {props.summary}
                </span>
              )}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        </div>
      ) : (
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
      )}
    </div>
  );
}
