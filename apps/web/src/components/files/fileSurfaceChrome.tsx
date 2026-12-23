import { FileWarning, RotateCw } from "lucide-react";
import {
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { readFilePreviewSize } from "@t3tools/client-runtime/file-preview";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";

import { T, useGT, useMessages } from "gt-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";

import { Spinner } from "~/components/ui/spinner";
import { Button } from "~/components/ui/button";
import { Toggle } from "~/components/ui/toggle";
import { Toggle as ToggleGroupItem, ToggleGroup } from "~/components/ui/toggle-group";
import { DIFF_SURFACE_THEME_UNSAFE_CSS } from "~/lib/diffRendering";
import { cn, isMacPlatform } from "~/lib/utils";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export const FILE_SURFACE_SUBHEADER_CLASS =
  "flex h-10 min-h-10 shrink-0 items-center gap-2 border-b border-divider bg-background ps-4 pe-3 in-data-[preview-panel-mode=inline]:mb-3 in-data-[preview-panel-mode=inline]:h-7 in-data-[preview-panel-mode=inline]:min-h-7 in-data-[preview-panel-mode=inline]:border-b-divider";

export const FILE_LINK_REVEAL_ATTRIBUTE = "data-file-link-reveal";

export const FILE_LINK_REVEAL_UNSAFE_CSS = `
  ${DIFF_SURFACE_THEME_UNSAFE_CSS}

  :host {
    --code-background: var(--code-surface, var(--background));
  }

  diffs-container {
    --diffs-bg: var(--code-surface, var(--background)) !important;
    --diffs-light-bg: var(--code-surface, var(--background)) !important;
    --diffs-dark-bg: var(--code-surface, var(--background)) !important;
    background-color: var(--code-surface, var(--background)) !important;
    color: var(--code-foreground, var(--foreground)) !important;
  }

  /* Tint through --diffs-line-bg, not background-color. The editor paints row
     tints on a layer below its text selection; a background on the row itself
     covers the selection and makes selected text on this line invisible. */
  [${FILE_LINK_REVEAL_ATTRIBUTE}][data-line] {
    --diffs-line-bg: light-dark(
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 82%,
        var(--diffs-bg-selection-override, var(--diffs-selection-base))
      ),
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 75%,
        var(--diffs-bg-selection-override, var(--diffs-selection-base))
      )
    ) !important;
  }

  [${FILE_LINK_REVEAL_ATTRIBUTE}][data-column-number] {
    background-color: light-dark(
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 75%,
        var(--diffs-bg-selection-number-override, var(--diffs-selection-base))
      ),
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 60%,
        var(--diffs-bg-selection-number-override, var(--diffs-selection-base))
      )
    ) !important;
    color: var(--diffs-selection-number-fg) !important;
  }
`;

export function FileSurfaceAction(props: {
  readonly label: string;
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  /** Keeps a disabled button focusable, so pressing it does not drop keyboard focus. */
  readonly focusableWhenDisabled?: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  const pressed = props.pressed;
  const disabled = props.disabled ?? false;
  const focusable = disabled && props.focusableWhenDisabled === true;
  return (
    <SharedTooltipTrigger
      render={
        pressed === undefined ? (
          <Button
            type="button"
            className="shrink-0"
            disabled={disabled && !focusable}
            aria-disabled={focusable || undefined}
            onClick={focusable ? undefined : props.onPress}
            aria-label={props.label}
            variant="ghost"
            size="icon-sm"
          >
            {props.children}
          </Button>
        ) : (
          <Toggle
            className="shrink-0"
            pressed={pressed}
            disabled={props.disabled ?? false}
            onPressedChange={props.onPress}
            aria-label={props.label}
            variant="ghost"
            size="sm"
          >
            {props.children}
          </Toggle>
        )
      }
      label={props.label}
    />
  );
}

export type FileRenderedMode = "markdown" | "mermaid" | "html" | "table";

/**
 * The Preview/Source switch for files that have a rendered view. Workspace
 * files and attachments share it so both headers read the same.
 */
export function FileRenderedViewToggle(props: {
  readonly mode: FileRenderedMode;
  readonly rendered: boolean;
  readonly onRenderedChange: (rendered: boolean) => void;
}) {
  const gt = useGT();
  const { mode } = props;
  return (
    <ToggleGroup
      aria-label={gt`File view`}
      className="shrink-0"
      value={[props.rendered ? "rendered" : "source"]}
      onValueChange={(value) => {
        const next = value[0];
        if (next === "rendered" || next === "source") props.onRenderedChange(next === "rendered");
      }}
    >
      <ToggleGroupItem
        aria-label={
          mode === "mermaid"
            ? gt`Show rendered diagram`
            : mode === "markdown"
              ? gt`Show rendered markdown`
              : mode === "table"
                ? gt`Show table`
                : gt`Show rendered page`
        }
        value="rendered"
      >
        {mode === "table"
          ? gt({ context: "view mode, rendered table" })`Table`
          : gt({ context: "view mode, rendered file" })`Preview`}
      </ToggleGroupItem>
      <ToggleGroupItem
        aria-label={
          mode === "mermaid"
            ? gt`Show Mermaid source`
            : mode === "markdown"
              ? gt`Show markdown source`
              : mode === "table"
                ? gt`Show source`
                : gt`Show HTML source`
        }
        value="source"
      >
        {gt({ context: "view mode, file source" })`Source`}
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

export function FileSurfaceNotice(props: { readonly children: ReactNode }) {
  return (
    <div
      role="status"
      className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground"
    >
      {props.children}
    </div>
  );
}

export function FileSurfaceLoading(props: { readonly className?: string }) {
  const gt = useGT();
  return (
    <div
      role="status"
      aria-label={gt`Loading file`}
      className={cn(
        "flex min-h-0 flex-1 items-center justify-center text-muted-foreground",
        props.className,
      )}
    >
      <Spinner size="lg" />
    </div>
  );
}

/**
 * A centered state for a file surface with nothing to show: an empty tree, no
 * search matches, a file without a preview, or a failed read. Same icon disc and
 * title as the browser's empty and unreachable states.
 */
export function FileSurfaceState(props: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description?: ReactNode;
  readonly action?: ReactNode;
  readonly role?: "status" | "alert";
}) {
  return (
    <Empty size="compact" role={props.role ?? "status"} className="min-h-0">
      <EmptyHeader>
        <EmptyMedia variant="icon">{props.icon}</EmptyMedia>
        <EmptyTitle>{props.title}</EmptyTitle>
        {props.description ? (
          <EmptyDescription className="break-words">{props.description}</EmptyDescription>
        ) : null}
      </EmptyHeader>
      {props.action ? <EmptyContent>{props.action}</EmptyContent> : null}
    </Empty>
  );
}

interface FileDownloadSize {
  readonly src?: string | undefined;
  readonly sizeBytes?: number | undefined;
}

function FilePreviewDownloadSize({ src, sizeBytes }: FileDownloadSize) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const [headerSize, setHeaderSize] = useState<number>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read missing file metadata without downloading the body.
  useEffect(() => {
    if ((sizeBytes ?? 0) > 0 || !src) return;
    const controller = new AbortController();
    void readFilePreviewSize(src, controller.signal).then((size) => {
      if (!controller.signal.aborted) setHeaderSize(size);
    });
    return () => controller.abort();
  }, [src, sizeBytes]);
  const size = (sizeBytes || headerSize) ?? 0;
  return size > 0 ? (
    <p className="mt-1 tabular-nums">{formatAttachmentSize(size, messages, locale)}</p>
  ) : null;
}

export function FileSurfaceFailure(props: {
  readonly message: ReactNode;
  readonly title?: string;
  readonly onRetry?: (() => void) | undefined;
  readonly onLoadAnyway?: (() => void) | undefined;
  readonly downloadSize?: FileDownloadSize | undefined;
  readonly actions?: ReactNode;
}) {
  const gt = useGT();
  const action = props.onLoadAnyway ?? props.onRetry;
  return (
    <FileSurfaceState
      role="alert"
      icon={<FileWarning />}
      title={props.title ?? gt`Can't open this file`}
      description={
        props.onLoadAnyway && props.downloadSize ? (
          <>
            <p>{props.message}</p>
            <FilePreviewDownloadSize key={props.downloadSize.src} {...props.downloadSize} />
          </>
        ) : (
          props.message
        )
      }
      action={
        action || props.actions ? (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {action ? (
              <Button type="button" variant="secondary" size="sm" onClick={action}>
                {props.onLoadAnyway ? (
                  <T>Load anyway</T>
                ) : (
                  <>
                    <RotateCw />
                    <T>Try again</T>
                  </>
                )}
              </Button>
            ) : null}
            {props.actions}
          </div>
        ) : undefined
      }
    />
  );
}

export function isScopedSelectAllEvent(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing) return false;
  const mac = isMacPlatform(navigator.platform);
  // React bubbles keys from portaled children (the image dialog) through this surface.
  return (
    event.key.toLowerCase() === "a" &&
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    event.target instanceof Node &&
    event.currentTarget.contains(event.target)
  );
}

/** Cmd/Ctrl+A inside a preview selects only that preview, not the whole app. */
export function selectRenderedContentOnSelectAll(event: ReactKeyboardEvent<HTMLElement>) {
  // composedPath()[0] sees inputs inside shadow roots, such as a code cell's Find bar.
  const origin = event.nativeEvent.composedPath()[0];
  if (
    !isScopedSelectAllEvent(event) ||
    origin instanceof HTMLInputElement ||
    origin instanceof HTMLTextAreaElement
  ) {
    return;
  }
  event.preventDefault();
  window.getSelection()?.selectAllChildren(event.currentTarget);
}
