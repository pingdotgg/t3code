import type { appLinkIcon } from "@t3tools/client-runtime/app-links";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useNativeFileDrag } from "../../useNativeFileDrag";
import { useFileMetadata } from "../../hooks/useFileMetadata";
import { useAssetUrlState } from "../../assets/assetUrls";
import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { memo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useGT, useMessages } from "gt-react";
import { AppWindowIcon } from "lucide-react";

import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { shouldOpenMarkdownFileLinkInEditor } from "../../markdown-links";
import type { markdownFileCopyPaths } from "../../markdownFileHostPath";
import { documentChipKindForFileName } from "../../pierre-icons";
import { ContextChip } from "../ContextChip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger, useSharedTooltip, withSharedTooltip } from "../ui/shared-tooltip";
import { MarkdownLinkContext } from "./ChatMarkdownMedia";
import { FileTagChipContent } from "./FileTagChip";
import {
  hasMarkdownFilePrimaryAction,
  markdownFileCopyMenuItems,
  shouldUseMarkdownFileBrowserPrimaryAction,
} from "./MarkdownFileLink.logic";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import { WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";
import { focusedClipboard } from "../../threadPopoutStore";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";

interface MarkdownFileLinkProps {
  environmentId: EnvironmentId | null;
  href: string;
  targetPath: string;
  iconPath: string;
  appIcon: ReturnType<typeof appLinkIcon>;
  workspaceRelativePath: string | null;
  panelPath: string | null;
  label: string;
  /** Whether read aloud says this chip's file, rather than passing over it. */
  spoken: boolean;
  copyMarkdown: string;
  theme: "light" | "dark";
  threadRef?: ScopedThreadRef | undefined;
  onOpen?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  onOpenInPanel: (panelPath: string, isDirectory: boolean) => void;
  /** Opens the file in the thread's diff, or null when no turn changed it. */
  resolveOpenInDiff?: (() => (() => void) | null) | undefined;
  resolveDragPath: () => Promise<string>;
  resolveCopyPaths: () => Promise<ReturnType<typeof markdownFileCopyPaths>>;
  openInEditorMenuLabel: string;
  onOpenInBrowser?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  onOpenInSystemBrowser?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  onOpenMedia?: (() => void) | undefined;
  onReveal?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  revealLabel?: string | undefined;
  onDownload?: (() => void) | undefined;
  onCopyFile?: (() => void) | undefined;
  /** A link's own label. When set, it renders as an ordinary text link instead of a chip. */
  children?: ReactNode;
}

const MARKDOWN_FILE_LINK_CLASS_NAME = "chat-markdown-file-link";

export const MarkdownFileLink = memo(function MarkdownFileLink({
  environmentId,
  href,
  targetPath,
  iconPath,
  appIcon,
  workspaceRelativePath,
  panelPath,
  label,
  spoken,
  copyMarkdown,
  theme,
  threadRef,
  onOpen,
  onOpenInPanel,
  resolveOpenInDiff,
  openInEditorMenuLabel,
  onOpenInBrowser,
  onOpenInSystemBrowser,
  onOpenMedia,
  onReveal,
  revealLabel,
  onDownload,
  onCopyFile,
  resolveCopyPaths,
  resolveDragPath,
  children,
}: MarkdownFileLinkProps) {
  const m = useMessages();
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
      onOpenInPanel(panelPath, isDirectory);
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

  const handleOpenInSystemBrowser = () => {
    if (!onOpenInSystemBrowser) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpenInSystemBrowser();
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-system-browser", target: targetPath },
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
          { operation: "open-file-in-system-browser", target: targetPath },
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
    const value = resolveValue().then((text) => formatFilePathForClipboard(text, targetPath));
    // Start the write before workspace lookup finishes so Safari retains the user gesture.
    const write = !focusedClipboard()?.writeText
      ? // Plain http has no async clipboard; the helper falls back to a copy command.
        value.then((text) => writeTextToClipboard(text))
      : typeof focusedClipboard().write === "function" && typeof ClipboardItem !== "undefined"
        ? focusedClipboard().write([
            new ClipboardItem({
              "text/plain": value.then((text) => new Blob([text], { type: "text/plain" })),
            }),
          ])
        : value.then((text) => focusedClipboard().writeText(text));
    void Promise.all([write, value]).catch((error) => {
      reportMarkdownActionFailure(
        { operation: "copy-file-path", target: targetPath, copyTarget: title },
        error,
      );
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`An error occurred.`,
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
      const copyItems = markdownFileCopyMenuItems({ targetPath, workspaceRelativePath }, m);
      const openInDiff = resolveOpenInDiff?.() ?? null;
      const clicked = await api.contextMenu.show(
        [
          ...(onOpenMedia ? ([{ id: "preview-media", label: gt`Preview media` }] as const) : []),
          ...(openInDiff ? ([{ id: "open-in-diff", label: gt`Open diff` }] as const) : []),
          ...(onOpen ? ([{ id: "open", label: openInEditorMenuLabel }] as const) : []),
          ...(onOpenInBrowser
            ? ([{ id: "open-in-browser", label: gt`Open in integrated browser` }] as const)
            : []),
          ...(onOpenInSystemBrowser
            ? ([{ id: "open-in-system-browser", label: gt`Open in system browser` }] as const)
            : []),
          ...(onReveal && revealLabel ? ([{ id: "reveal", label: revealLabel }] as const) : []),
          ...(onDownload && !isDirectory
            ? ([
                { id: "download", label: gt({ context: "verb, saves a file" })`Download` },
              ] as const)
            : []),
          ...(onCopyFile && !isDirectory
            ? ([{ id: "copy-file", label: gt`Copy file` }] as const)
            : []),
          ...copyItems.map(({ id, label }) => ({ id, label })),
        ] as const,
        position,
        source,
      );

      if (clicked === "preview-media") {
        onOpenMedia?.();
        return;
      }
      if (clicked === "open-in-diff") {
        openInDiff?.();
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
      if (clicked === "open-in-system-browser") {
        handleOpenInSystemBrowser();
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
      if (clicked === "copy-file") {
        onCopyFile?.();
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
  const handlePrimaryClick = (event: ReactMouseEvent<HTMLElement>) => {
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
  };
  const preventMiddleClick = (event: ReactMouseEvent<HTMLElement>) => {
    // Middle-clicking an <a> skips onClick and would open href as a broken app route.
    if (event.button === 1) event.preventDefault();
  };

  const tooltipContent = (
    <WorkspaceEntryTooltip path={iconPath} label={targetPath} environmentId={environmentId} />
  );
  const sharedTooltip = useSharedTooltip({
    render: () => tooltipContent,
    contentKey: `${iconPath}\u0000${targetPath}`,
    variant: "path",
  });
  const icon = appIcon ? (
    <AppLinkIcon environmentId={appIcon === "generic" ? null : environmentId} path={iconPath} />
  ) : undefined;
  const chip = hasPrimaryAction ? (
    <ContextChip
      {...nativeDrag}
      kind={chipKind}
      dir="ltr"
      render={<a href={href} />}
      className={MARKDOWN_FILE_LINK_CLASS_NAME}
      data-markdown-copy={copyMarkdown}
      data-spoken-file={spoken ? "" : undefined}
      onClick={handlePrimaryClick}
      onAuxClick={preventMiddleClick}
      onContextMenu={handleContextMenu}
      onKeyDown={openContextMenuFromKeyboard}
    >
      <FileTagChipContent
        icon={icon}
        path={iconPath}
        environmentId={environmentId}
        label={label}
        theme={theme}
      />
    </ContextChip>
  ) : (
    <ContextChip
      {...nativeDrag}
      kind={chipKind}
      dir="ltr"
      render={<button type="button" />}
      aria-label={gt`File options for ${{ label }}`}
      aria-haspopup="menu"
      className={cn(MARKDOWN_FILE_LINK_CLASS_NAME, "select-text")}
      data-markdown-copy={copyMarkdown}
      data-spoken-file={spoken ? "" : undefined}
      onClick={handleContextMenu}
      onContextMenu={handleContextMenu}
      onKeyDown={openContextMenuFromKeyboard}
    >
      <FileTagChipContent
        icon={icon}
        path={iconPath}
        environmentId={environmentId}
        label={label}
        theme={theme}
      />
    </ContextChip>
  );
  const trigger =
    children === undefined ? (
      chip
    ) : (
      // Draggable links stop Chromium's triple-click line selection unless text stays selectable.
      <a
        {...nativeDrag}
        href={href}
        className="select-text"
        aria-haspopup={hasPrimaryAction ? undefined : "menu"}
        data-markdown-copy={copyMarkdown}
        onClick={hasPrimaryAction ? handlePrimaryClick : handleContextMenu}
        onAuxClick={preventMiddleClick}
        onContextMenu={handleContextMenu}
        onKeyDown={openContextMenuFromKeyboard}
      >
        {icon}
        <MarkdownLinkContext value>{children}</MarkdownLinkContext>
      </a>
    );
  if (sharedTooltip) return withSharedTooltip(trigger, sharedTooltip);
  return (
    <SharedTooltipTrigger
      render={trigger}
      label={tooltipContent}
      variant="path"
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
    previous.label === next.label &&
    previous.spoken === next.spoken &&
    previous.copyMarkdown === next.copyMarkdown &&
    previous.theme === next.theme &&
    previous.threadRef === next.threadRef &&
    previous.appIcon === next.appIcon &&
    previous.onOpen === next.onOpen &&
    previous.onOpenInPanel === next.onOpenInPanel &&
    previous.resolveOpenInDiff === next.resolveOpenInDiff &&
    previous.openInEditorMenuLabel === next.openInEditorMenuLabel &&
    previous.onOpenInBrowser === next.onOpenInBrowser &&
    previous.onOpenInSystemBrowser === next.onOpenInSystemBrowser &&
    previous.onOpenMedia === next.onOpenMedia &&
    previous.onReveal === next.onReveal &&
    previous.resolveCopyPaths === next.resolveCopyPaths &&
    previous.resolveDragPath === next.resolveDragPath &&
    previous.revealLabel === next.revealLabel &&
    previous.onDownload === next.onDownload &&
    previous.onCopyFile === next.onCopyFile &&
    previous.children === next.children
  );
}

function AppLinkIcon(props: { environmentId: EnvironmentId | null; path: string }) {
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
      className="pointer-events-none relative me-[0.2em] inline-block size-[1em] align-[calc((1cap-1em)/2)]"
    >
      <AppWindowIcon className={cn("size-full text-icon-muted", loaded && "invisible")} />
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
