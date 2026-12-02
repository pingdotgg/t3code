import { useNativeFileDrag } from "../../useNativeFileDrag";
import { useFileMetadata } from "../../hooks/useFileMetadata";
import { useAssetUrlState } from "../../assets/assetUrls";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ContextMenuSource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { memo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useGT } from "gt-react";
import { FolderIcon } from "lucide-react";

import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import {
  hostFileLinkMenuItems,
  leavesFileChipClickToBrowser,
  runHostFileLinkMenuItem,
} from "../../fork/hostFileLinks";
import { fileChipPanelLink } from "../../fork/rightPanelSplit/linkSources";
import { type OpenedSurface, startPanelLinkDrag } from "../../fork/rightPanelSplit/panelLinkDrag";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { shouldOpenMarkdownFileLinkInEditor } from "../../markdown-links";
import type { OpenFileOptions } from "../../rightPanelStore";
import type { markdownFileCopyPaths } from "../../markdownFileHostPath";
import { documentChipKindForFileName } from "../../pierre-icons";
import { ContextChip } from "../ContextChip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger, useSharedTooltip, withSharedTooltip } from "../ui/shared-tooltip";
import { FileTagChipContent } from "./FileTagChip";
import {
  hasMarkdownFilePrimaryAction,
  markdownFileCopyMenuItems,
  shouldUseMarkdownFileBrowserPrimaryAction,
} from "./MarkdownFileLink.logic";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import { WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";

interface MarkdownFileLinkProps {
  environmentId: EnvironmentId | null;
  href: string;
  targetPath: string;
  iconPath: string;
  isAppBundle?: boolean;
  workspaceRelativePath: string | null;
  panelPath: string | null;
  line?: number | undefined;
  label: string;
  labelPrefix?: string | undefined;
  copyMarkdown: string;
  theme: "light" | "dark";
  threadRef?: ScopedThreadRef | undefined;
  onOpen?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  /** The surface it opened in the panel, or null. */
  onOpenInPanel: (
    panelPath: string,
    line: number | undefined,
    options?: OpenFileOptions,
  ) => OpenedSurface | Promise<OpenedSurface>;
  resolveDragPath: () => Promise<string>;
  resolveCopyPaths: () => Promise<ReturnType<typeof markdownFileCopyPaths>>;
  openInEditorMenuLabel: string;
  onOpenInBrowser?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  onOpenMedia?: (() => void) | undefined;
  onReveal?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  revealLabel?: string | undefined;
  onDownload?: (() => void) | undefined;
}

const MARKDOWN_FILE_LINK_CLASS_NAME = "chat-markdown-file-link";

export const MarkdownFileLink = memo(function MarkdownFileLink({
  environmentId,
  href,
  targetPath,
  iconPath,
  isAppBundle = false,
  workspaceRelativePath,
  panelPath,
  line,
  label,
  labelPrefix,
  copyMarkdown,
  theme,
  threadRef,
  onOpen,
  onOpenInPanel,
  openInEditorMenuLabel,
  onOpenInBrowser,
  onOpenMedia,
  onReveal,
  revealLabel,
  onDownload,
  resolveCopyPaths,
  resolveDragPath,
}: MarkdownFileLinkProps) {
  const gt = useGT();
  const nativeDrag = useNativeFileDrag(environmentId, resolveDragPath);
  const isDirectory = useFileMetadata(environmentId, iconPath)?.kind === "directory";
  const handleOpenInEditor = () => {
    if (!onOpen) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpen();
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open file`,
            description: error instanceof Error ? error.message : gt`An error occurred.`,
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open file`,
            description: cause instanceof Error ? cause.message : gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const handleOpenInFilePreview = () => {
    if (threadRef && panelPath) {
      void onOpenInPanel(panelPath, line);
      return;
    }
    if (onOpenMedia) {
      onOpenMedia();
      return;
    }
    handleOpenInEditor();
  };

  const handleOpenInBrowser = () => {
    if (!onOpenInBrowser) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpenInBrowser();
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open file in browser`,
            description: error instanceof Error ? error.message : gt`An error occurred.`,
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to open file in browser`,
            description: cause instanceof Error ? cause.message : gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const handleRevealInFileManager = () => {
    if (!onReveal) {
      return;
    }
    void (async () => {
      try {
        const result = await onReveal();
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "reveal-file-in-file-manager", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to reveal file`,
            description: error instanceof Error ? error.message : gt`An error occurred.`,
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "reveal-file-in-file-manager", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Unable to reveal file`,
            description: cause instanceof Error ? cause.message : gt`An error occurred.`,
          }),
        );
      }
    })();
  };

  const handleCopy = (resolveValue: () => Promise<string>, title: string) => {
    const failureTitle =
      title === "Relative path" ? gt`Failed to copy relative path` : gt`Failed to copy full path`;
    if (typeof window === "undefined" || !navigator.clipboard?.writeText) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description: gt`Clipboard API unavailable.`,
        }),
      );
      return;
    }

    const value = resolveValue().then((text) => formatFilePathForClipboard(text, targetPath));
    // Start the write before workspace lookup finishes so Safari retains the user gesture.
    const write =
      typeof navigator.clipboard.write === "function" && typeof ClipboardItem !== "undefined"
        ? navigator.clipboard.write([
            new ClipboardItem({
              "text/plain": value.then((text) => new Blob([text], { type: "text/plain" })),
            }),
          ])
        : value.then((text) => navigator.clipboard.writeText(text));
    void Promise.all([write, value]).catch((error) => {
      reportMarkdownActionFailure(
        { operation: "copy-file-path", target: targetPath, copyTarget: title },
        error,
      );
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description: error instanceof Error ? error.message : gt`An error occurred.`,
        }),
      );
    });
  };

  const showFileContextMenu = async (
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api) return;

    try {
      const copyItems = markdownFileCopyMenuItems({ targetPath, workspaceRelativePath });
      const clicked = await api.contextMenu.show(
        [
          ...(onOpenMedia ? ([{ id: "preview-media", label: gt`Preview media` }] as const) : []),
          ...(onOpen ? ([{ id: "open", label: openInEditorMenuLabel }] as const) : []),
          ...(onOpenInBrowser
            ? ([{ id: "open-in-browser", label: gt`Open in integrated browser` }] as const)
            : []),
          ...(onReveal && revealLabel ? ([{ id: "reveal", label: revealLabel }] as const) : []),
          ...(onDownload && !isDirectory
            ? ([
                { id: "download", label: gt({ context: "verb, saves a file" })`Download` },
              ] as const)
            : []),
          ...copyItems.map(({ id, label }) => ({ id, label })),
          ...hostFileLinkMenuItems(href),
        ] as const,
        position,
        source,
      );
      if (runHostFileLinkMenuItem(clicked, href)) return;

      if (clicked === "preview-media") {
        onOpenMedia?.();
        return;
      }
      if (clicked === "open") {
        handleOpenInEditor();
        return;
      }
      if (clicked === "open-in-browser") {
        handleOpenInBrowser();
        return;
      }
      if (clicked === "reveal") {
        handleRevealInFileManager();
        return;
      }
      if (clicked === "download") {
        onDownload?.();
        return;
      }
      if (clicked === "copy-relative" || clicked === "copy-full") {
        handleCopy(
          () =>
            resolveCopyPaths().then((paths) =>
              clicked === "copy-relative" ? paths.relativePath : paths.fullPath,
            ),
          clicked === "copy-relative" ? "Relative path" : "Full path",
        );
      }
    } catch (cause) {
      reportMarkdownActionFailure(
        { operation: "show-file-context-menu", target: targetPath },
        cause,
      );
    }
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const position =
      event.clientX === 0 && event.clientY === 0
        ? (() => {
            const bounds = event.currentTarget.getBoundingClientRect();
            return { x: bounds.left, y: bounds.bottom };
          })()
        : { x: event.clientX, y: event.clientY };
    void showFileContextMenu(position, contextMenuSourceOf(event));
  };

  const canOpenInEditor = onOpen !== undefined;
  const canOpenInBrowser = onOpenInBrowser !== undefined;
  const canOpenInPanel = threadRef !== undefined && Boolean(panelPath);
  const hasPrimaryAction = hasMarkdownFilePrimaryAction({
    canOpenInEditor,
    canOpenInBrowser,
    canOpenInPanel,
    canOpenMedia: onOpenMedia !== undefined,
  });
  const useBrowserPrimaryAction = shouldUseMarkdownFileBrowserPrimaryAction({
    canOpenInEditor,
    canOpenInBrowser,
    canOpenInPanel,
  });
  const chipKind = documentChipKindForFileName(iconPath) ?? "mention";

  const tooltipContent = (
    <WorkspaceEntryTooltip path={iconPath} label={targetPath} environmentId={environmentId} />
  );
  const sharedTooltip = useSharedTooltip({
    render: () => tooltipContent,
    contentKey: `${iconPath}\u0000${targetPath}`,
    variant: "code",
  });
  const chip = hasPrimaryAction ? (
    <ContextChip
      {...nativeDrag}
      onDragStart={(event) => {
        if (nativeDrag.draggable) nativeDrag.onDragStart(event);
        else
          startPanelLinkDrag(
            event,
            fileChipPanelLink(threadRef, panelPath, (path, options) =>
              onOpenInPanel(path, line, options),
            ),
          );
      }}
      kind={chipKind}
      dir="ltr"
      render={<a href={href} />}
      aria-label={labelPrefix === undefined ? undefined : `${labelPrefix}${label}`}
      className={MARKDOWN_FILE_LINK_CLASS_NAME}
      data-markdown-copy={copyMarkdown}
      onClick={(event) => {
        if (leavesFileChipClickToBrowser(href, event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (onOpen && shouldOpenMarkdownFileLinkInEditor(event)) {
          handleOpenInEditor();
          return;
        }
        if (useBrowserPrimaryAction) {
          handleOpenInBrowser();
          return;
        }
        handleOpenInFilePreview();
      }}
      onAuxClick={(event) => {
        // Middle-clicking an <a> skips onClick and would open href as a broken app route.
        if (event.button === 1) event.preventDefault();
      }}
      onContextMenu={handleContextMenu}
      onKeyDown={openContextMenuFromKeyboard}
    >
      <FileTagChipContent
        icon={
          isAppBundle ? <AppBundleIcon environmentId={environmentId} path={iconPath} /> : undefined
        }
        path={iconPath}
        environmentId={environmentId}
        label={label}
        labelPrefix={labelPrefix}
        theme={theme}
      />
    </ContextChip>
  ) : (
    <ContextChip
      {...nativeDrag}
      kind={chipKind}
      dir="ltr"
      render={<button type="button" />}
<<<<<<< origin/main
      aria-label={gt("File options for {label}", { label: `${labelPrefix ?? ""}${label}` })}
=======
      aria-label={gt`File options for ${{ label }}`}
>>>>>>> upstream/main
      aria-haspopup="menu"
      className={cn(MARKDOWN_FILE_LINK_CLASS_NAME, "select-text")}
      data-markdown-copy={copyMarkdown}
      onClick={handleContextMenu}
      onContextMenu={handleContextMenu}
      onKeyDown={openContextMenuFromKeyboard}
    >
      <FileTagChipContent
        icon={
          isAppBundle ? <AppBundleIcon environmentId={environmentId} path={iconPath} /> : undefined
        }
        path={iconPath}
        environmentId={environmentId}
        label={label}
        labelPrefix={labelPrefix}
        theme={theme}
      />
    </ContextChip>
  );
  if (sharedTooltip) return withSharedTooltip(chip, sharedTooltip);
  return (
    <SharedTooltipTrigger
      render={chip}
      label={tooltipContent}
      variant="code"
      className="pointer-events-auto"
    />
  );
}, areMarkdownFileLinkPropsEqual);

function areMarkdownFileLinkPropsEqual(
  previous: Readonly<MarkdownFileLinkProps>,
  next: Readonly<MarkdownFileLinkProps>,
): boolean {
  return (
    previous.href === next.href &&
    previous.targetPath === next.targetPath &&
    previous.iconPath === next.iconPath &&
    previous.environmentId === next.environmentId &&
    previous.workspaceRelativePath === next.workspaceRelativePath &&
    previous.panelPath === next.panelPath &&
    previous.line === next.line &&
    previous.label === next.label &&
    previous.labelPrefix === next.labelPrefix &&
    previous.copyMarkdown === next.copyMarkdown &&
    previous.theme === next.theme &&
    previous.threadRef === next.threadRef &&
    previous.isAppBundle === next.isAppBundle &&
    previous.onOpen === next.onOpen &&
    previous.onOpenInPanel === next.onOpenInPanel &&
    previous.openInEditorMenuLabel === next.openInEditorMenuLabel &&
    previous.onOpenInBrowser === next.onOpenInBrowser &&
    previous.onOpenMedia === next.onOpenMedia &&
    previous.onReveal === next.onReveal &&
    previous.resolveCopyPaths === next.resolveCopyPaths &&
    previous.resolveDragPath === next.resolveDragPath &&
    previous.revealLabel === next.revealLabel &&
    previous.onDownload === next.onDownload
  );
}

function AppBundleIcon(props: { environmentId: EnvironmentId | null; path: string }) {
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "native-app-icon",
    app: { _tag: "app-path", path: props.path },
  });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const url = asset._tag === "Success" && asset.url !== failedUrl ? asset.url : null;
  const loaded = url !== null && loadedUrl === url;
  return (
    <span
      data-app-bundle-icon=""
      aria-hidden="true"
      className="relative me-[0.2em] inline-block size-[1em] align-[calc((1cap-1em)/2)]"
    >
      <FolderIcon className={cn("size-full text-icon-muted", loaded && "invisible")} />
      {url !== null && (
        <img
          src={url}
          alt=""
          className={cn("absolute inset-0 size-full object-contain", !loaded && "invisible")}
          onLoad={() => setLoadedUrl(url)}
          onError={() => setFailedUrl(url)}
        />
      )}
    </span>
  );
}
