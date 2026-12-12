import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { DesignBoard, DesignSelectedElement, EnvironmentId } from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import {
  CopyIcon,
  DownloadIcon,
  ImageDownIcon,
  ImageIcon,
  Maximize2Icon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { m } from "~/i18n/messages";
import { focusedClipboard } from "~/threadPopoutStore";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemDetail, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  boardExportFileName,
  elementExportFileName,
  type ExportCropRect,
} from "./designExport.logic";

type ExportTask = "save-png" | "copy-png" | "save-html" | null;

function canCopyBoardImage(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.desktopBridge?.writeClipboardPng === "function") return true;
  return typeof ClipboardItem !== "undefined" && typeof focusedClipboard()?.write === "function";
}

function isInsecureClipboardContext(): boolean {
  return typeof window !== "undefined" && !window.isSecureContext;
}

async function writeBoardPngToClipboard(renderPng: () => Promise<Blob>): Promise<void> {
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (typeof desktop?.writeClipboardPng === "function") {
    const png = await renderPng();
    await desktop.writeClipboardPng(new Uint8Array(await png.arrayBuffer()));
    return;
  }
  const clipboard = focusedClipboard();
  if (!clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error(
      m(msg("Image copying requires a secure browser connection or the desktop app.")),
    );
  }
  // Start the clipboard write inside the click gesture; Safari rejects writes after an await.
  let renderError: unknown;
  let renderFailed = false;
  const pngPromise = renderPng().catch((cause: unknown) => {
    renderError = cause;
    renderFailed = true;
    throw cause;
  });
  void pngPromise.catch(() => undefined);
  try {
    await clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
  } catch (cause) {
    throw renderFailed ? renderError : cause;
  }
}

const loadDesignExport = () => import("./designExport");

export function useDesignBoardExport(environmentId: EnvironmentId, board: DesignBoard) {
  const gt = useGT();
  const [busy, setBusy] = useState<ExportTask>(null);
  const refreshAssetUrl = useAssetUrlRefresh(environmentId, {
    _tag: "design-board",
    threadId: board.threadId,
    boardId: board.id,
  });
  const copySupported = canCopyBoardImage();
  const copyUnavailableReason = isInsecureClipboardContext()
    ? gt`Image copying requires a secure browser connection or the desktop app.`
    : gt`Image copying is unavailable in this browser.`;
  const copyUnavailableBadge = isInsecureClipboardContext() ? gt`Requires HTTPS` : gt`Unavailable`;

  const savePngImage = (fileName: string, crop?: ExportCropRect) => {
    if (busy !== null) return;
    setBusy("save-png");
    void loadDesignExport()
      .then(async (exporter) => {
        const blob = await exporter.exportBoardPng({
          width: board.width,
          height: board.height,
          ...(crop === undefined ? {} : { crop }),
          refreshAssetUrl,
        });
        exporter.downloadBlob(blob, fileName);
      })
      .then(
        () => {
          toastManager.add({
            type: "success",
            title: gt`Saved ${{ fileName }}`,
          });
        },
        (cause: unknown) => {
          toastManager.add({
            type: "error",
            title: gt`Could not save image`,
            description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
          });
        },
      )
      .finally(() => setBusy(null));
  };

  const copyPngImage = (successTitle: string, crop?: ExportCropRect) => {
    if (busy !== null || !copySupported) return;
    setBusy("copy-png");
    void writeBoardPngToClipboard(() =>
      loadDesignExport().then((exporter) =>
        exporter.exportBoardPng({
          width: board.width,
          height: board.height,
          ...(crop === undefined ? {} : { crop }),
          refreshAssetUrl,
        }),
      ),
    )
      .then(
        () => {
          toastManager.add({
            type: "success",
            title: successTitle,
          });
        },
        (cause: unknown) => {
          toastManager.add({
            type: "error",
            title: gt`Could not copy image`,
            description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
          });
        },
      )
      .finally(() => setBusy(null));
  };

  const savePng = () => savePngImage(boardExportFileName(board.id, "png"));
  const copyPng = () => copyPngImage(gt`Copied board image`);
  const saveElementPng = (element: Pick<DesignSelectedElement, "id" | "tagName" | "rect">) =>
    savePngImage(elementExportFileName(board.id, element), element.rect);
  const copyElementPng = (element: Pick<DesignSelectedElement, "rect">) =>
    copyPngImage(gt`Copied element image`, element.rect);

  const saveHtml = () => {
    if (busy !== null) return;
    setBusy("save-html");
    const fileName = boardExportFileName(board.id, "html");
    void loadDesignExport()
      .then(async (exporter) => {
        const html = await exporter.fetchBoardSourceHtml(refreshAssetUrl);
        exporter.downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), fileName);
      })
      .catch((cause: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not save file`,
          description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
        });
      })
      .finally(() => setBusy(null));
  };

  return {
    busy,
    copySupported,
    copyUnavailableReason,
    copyUnavailableBadge,
    savePng,
    copyPng,
    saveElementPng,
    copyElementPng,
    saveHtml,
  };
}

export function DesignBoardHoverActions(props: {
  readonly environmentId: EnvironmentId;
  readonly board: DesignBoard;
  readonly canWrite: boolean;
  readonly onFullscreen: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const { busy, copySupported, copyUnavailableBadge, savePng, copyPng, saveHtml } =
    useDesignBoardExport(props.environmentId, props.board);
  const imageBusy = busy === "save-png" || busy === "copy-png";
  const fullscreenLabel = gt({ context: "verb, opens board in full screen" })`Full screen`;
  const exportImageLabel = gt`Export image`;
  const downloadHtmlLabel = gt`Download HTML`;
  const deleteBoardLabel = gt`Delete board`;

  return (
    <>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={fullscreenLabel}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={props.onFullscreen}
          />
        }
        label={fullscreenLabel}
      >
        <Maximize2Icon />
      </SharedTooltipTrigger>
      <Menu>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={exportImageLabel}
                  disabled={imageBusy}
                  onPointerDown={(event) => event.stopPropagation()}
                />
              }
            />
          }
          label={exportImageLabel}
        >
          {imageBusy ? <Spinner /> : <ImageIcon />}
        </SharedTooltipTrigger>
        <MenuPopup align="end" width="content" onPointerDown={(event) => event.stopPropagation()}>
          <MenuItem disabled={busy !== null} onClick={savePng}>
            <ImageDownIcon />
            <MenuItemLabel>{gt`Save as PNG`}</MenuItemLabel>
          </MenuItem>
          <MenuItem disabled={busy !== null || !copySupported} onClick={copyPng}>
            <CopyIcon />
            <MenuItemLabel>{gt`Copy as PNG`}</MenuItemLabel>
            {copySupported ? null : <MenuItemDetail>{copyUnavailableBadge}</MenuItemDetail>}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <SharedTooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={downloadHtmlLabel}
            disabled={busy === "save-html"}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={saveHtml}
          />
        }
        label={downloadHtmlLabel}
      >
        {busy === "save-html" ? <Spinner /> : <DownloadIcon />}
      </SharedTooltipTrigger>
      {props.canWrite ? (
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={deleteBoardLabel}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={props.onDelete}
            />
          }
          label={deleteBoardLabel}
        >
          <Trash2Icon />
        </SharedTooltipTrigger>
      ) : null}
    </>
  );
}
