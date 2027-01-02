import type { AssetResource } from "@t3tools/contracts/assets";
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
import { Spinner } from "~/components/ui/spinner";
import { Button } from "~/components/ui/button";
import { Toggle } from "~/components/ui/toggle";
import { isElectron } from "~/env";
import diffThemeCss from "~/lib/diffTheme.css?inline";
import fileLinkRevealCss from "./fileLinkReveal.css?inline";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { isScopedSelectAllEvent } from "~/lib/selectAll";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export const FILE_SURFACE_SUBHEADER_CLASS =
  "flex h-10 min-h-10 shrink-0 items-center gap-2 border-b border-border/60 bg-background px-3 in-data-[preview-panel-mode=inline]:mb-3 in-data-[preview-panel-mode=inline]:h-7 in-data-[preview-panel-mode=inline]:min-h-7 in-data-[preview-panel-mode=inline]:border-b-transparent";

export const FILE_LINK_REVEAL_ATTRIBUTE = "data-file-link-reveal";

export const FILE_LINK_REVEAL_UNSAFE_CSS = diffThemeCss + "\n" + fileLinkRevealCss;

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
    <p className="text-muted-foreground tabular-nums">
      {formatAttachmentSize(size, messages, locale)}
    </p>
  ) : null;
}

export function FileSurfaceFailure(props: {
  readonly message: string;
  readonly onRetry?: (() => void) | undefined;
  readonly onLoadAnyway?: (() => void) | undefined;
  readonly downloadSize?: FileDownloadSize | undefined;
  readonly actions?: ReactNode;
}) {
  const action = props.onLoadAnyway ?? props.onRetry;
  return (
    <div
      role="alert"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-xs leading-relaxed"
    >
      <div className="space-y-1">
        <p className="text-destructive">{props.message}</p>
        {props.onLoadAnyway && props.downloadSize ? (
          <FilePreviewDownloadSize key={props.downloadSize.src} {...props.downloadSize} />
        ) : null}
      </div>
      {action || props.actions ? (
        <div className="flex items-center gap-1">
          {action ? (
            <Button type="button" size="xs" variant="outline" onClick={action}>
              {props.onLoadAnyway ? <T>Load anyway</T> : <T>Try again</T>}
            </Button>
          ) : null}
          {props.actions}
        </div>
      ) : null}
    </div>
  );
}

export function attachmentDownloadResource(resource: AssetResource): AssetResource {
  switch (resource._tag) {
    case "attachment":
    case "media-file":
    case "draft-workspace-file":
      return { ...resource, disposition: "attachment" };
    default:
      return resource;
  }
}

function triggerAnchorDownload(href: string, fileName: string): void {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = fileName.split(/[\\/]/).at(-1) || fileName;
  anchor.click();
}

export function saveBlobDownload(blob: Blob, fileName: string): void {
  const downloadUrl = URL.createObjectURL(blob);
  // Scheduled before the click so the URL is revoked even if the click throws.
  setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
  triggerAnchorDownload(downloadUrl, fileName);
}

export async function saveAssetDownload(input: {
  readonly prepareUrl: () => Promise<string | null>;
  readonly fileName: string;
  readonly unavailableMessage: string;
  readonly loadFailedMessage: string;
}): Promise<void> {
  const target = await input.prepareUrl();
  if (!target) throw new Error(input.unavailableMessage);
  // Plain browsers stream attachment-disposition URLs straight into the native download manager.
  // Desktop's custom app scheme needs a blob URL so it does not open an external browser.
  if (!isElectron) {
    triggerAnchorDownload(target, input.fileName);
    return;
  }
  const response = await fetch(target);
  if (!response.ok) throw new Error(input.loadFailedMessage);
  saveBlobDownload(await response.blob(), input.fileName);
}

/** Cmd/Ctrl+A inside a preview selects only that preview, not the whole app. */
export function selectRenderedContentOnSelectAll(event: ReactKeyboardEvent<HTMLElement>) {
  // composedPath()[0] sees inputs inside shadow roots, such as a code cell's Find bar.
  const origin = event.nativeEvent.composedPath()[0];
  if (
    !isScopedSelectAllEvent(event) ||
    (origin && isElementOfAnyWindow(origin) && origin.matches("input, textarea"))
  ) {
    return;
  }
  event.preventDefault();
  event.currentTarget.ownerDocument.getSelection()?.selectAllChildren(event.currentTarget);
}
