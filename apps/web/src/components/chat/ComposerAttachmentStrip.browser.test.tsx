import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import { DraftId } from "../../composerDraftStore";
import {
  ComposerAttachButton,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
} from "./ComposerAttachmentStrip";

it("lays a right-to-left attached file name out right to left", async () => {
  const name = "تقرير المبيعات للربع الأول من السنة المالية الحالية.pdf";
  const file = {
    type: "file",
    id: "file-1",
    name,
    mimeType: "application/pdf",
    sizeBytes: 5,
    file: new File(["%PDF-"], name, { type: "application/pdf" }),
  } satisfies ComposerFileAttachment;
  await using screen = await render(
    <ComposerAttachmentFileList
      files={[file]}
      resolvedTheme="light"
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      fileStagingLimit={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onPreviewFile={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  await expect.element(screen.getByText(name, { exact: true })).toHaveAttribute("dir", "rtl");
});

it("opens a picture tapped in the middle on touch screens instead of removing it", async () => {
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const image: ComposerImageAttachment = {
    type: "image",
    id: "image-1",
    name: "picture.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["image"], "picture.png", { type: "image/png" }),
  };
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={[image]}
      expandedImages={[image]}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={() => {}}
      onFileOpen={() => {}}
      onRemoveImage={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  const preview = screen.getByRole("button", { name: "Preview picture.png" }).element();
  const remove = screen.getByRole("button", { name: "Remove picture.png" }).element();
  const buttonAtCenterOf = (element: Element) => {
    const box = element.getBoundingClientRect();
    return document
      .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      ?.closest("button");
  };
  expect(buttonAtCenterOf(preview)).toBe(preview);
  expect(buttonAtCenterOf(remove)).toBe(remove);
});

it("opens the unified Attach popover with Files, Folder, and Secret square tiles", async () => {
  const onOpenPicker = vi.fn();
  const onPickFolder = vi.fn();
  const onAddSecret = vi.fn();
  await using screen = await render(
    <ComposerAttachButton
      onOpenPicker={onOpenPicker}
      onPickFolder={onPickFolder}
      onAddSecret={onAddSecret}
    />,
  );
  await screen.getByTestId("composer-attach-trigger").click();
  await expect.element(page.getByTestId("composer-attach-popover")).toBeVisible();
  await expect.element(page.getByTestId("attach-tile-files")).toBeVisible();
  await expect.element(page.getByTestId("attach-tile-folder")).toBeVisible();
  await expect.element(page.getByTestId("attach-tile-secret")).toBeVisible();

  await page.getByTestId("attach-tile-secret").click();
  expect(onAddSecret).toHaveBeenCalledTimes(1);
});

it("lists recent desktop videos with video badge, fallback tile, and Add 1 Video label when videos are enabled", async () => {
  const listRecentMedia = vi.fn(async () => [
    {
      id: "vid-1",
      name: "ScreenRecording_12-29-2026_1.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1234,
      modifiedAt: 1_700_000_000_000,
      source: "screenshot" as const,
      mediaKind: "video" as const,
      thumbnailDataUrl: "",
    },
  ]);
  const readRecentMediaFile = vi.fn(async () => ({
    name: "ScreenRecording_12-29-2026_1.mp4",
    mimeType: "video/mp4",
    bytes: new Uint8Array([0, 0, 0, 1]),
  }));
  const previousBridge = window.desktopBridge;
  window.desktopBridge = {
    ...(previousBridge ?? ({} as NonNullable<typeof window.desktopBridge>)),
    listRecentMedia,
    readRecentMediaFile,
  };
  await using _restore = {
    [Symbol.asyncDispose]: async () => {
      if (previousBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previousBridge;
      }
    },
  };
  const onPickFiles = vi.fn();
  await using screen = await render(
    <ComposerAttachButton allowVideos onOpenPicker={() => {}} onPickFiles={onPickFiles} />,
  );
  await screen.getByTestId("composer-attach-trigger").click();
  await expect.element(page.getByTestId("attach-recent-video-badge")).toBeVisible();
  expect(listRecentMedia).toHaveBeenCalledWith(expect.objectContaining({ includeVideos: true }));

  await page.getByTestId("attach-recent-media-tile").click();
  await expect.element(page.getByTestId("attach-confirm-recent")).toHaveTextContent("Add 1 Video");

  await page.getByTestId("attach-confirm-recent").click();
  await vi.waitFor(() => {
    expect(onPickFiles).toHaveBeenCalledTimes(1);
  });
  const [files] = onPickFiles.mock.calls[0] as [File[]];
  expect(files[0]?.name).toBe("ScreenRecording_12-29-2026_1.mp4");
  expect(files[0]?.type).toBe("video/mp4");
});

it("shows a visible error when reading a selected recent desktop item fails", async () => {
  const listRecentMedia = vi.fn(async () => [
    {
      id: "missing-1",
      name: "deleted.png",
      mimeType: "image/png",
      sizeBytes: 100,
      modifiedAt: 1_700_000_000_000,
      source: "desktop" as const,
      mediaKind: "image" as const,
      thumbnailDataUrl: "data:image/png;base64,AAAA",
    },
  ]);
  const readRecentMediaFile = vi.fn(async () => null);
  const previousBridge = window.desktopBridge;
  window.desktopBridge = {
    ...(previousBridge ?? ({} as NonNullable<typeof window.desktopBridge>)),
    listRecentMedia,
    readRecentMediaFile,
  };
  await using _restore = {
    [Symbol.asyncDispose]: async () => {
      if (previousBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = previousBridge;
      }
    },
  };
  const onPickFiles = vi.fn();
  await using screen = await render(
    <ComposerAttachButton onOpenPicker={() => {}} onPickFiles={onPickFiles} />,
  );
  await screen.getByTestId("composer-attach-trigger").click();
  await page.getByTestId("attach-recent-media-tile").click();
  await page.getByTestId("attach-confirm-recent").click();

  await expect.element(page.getByTestId("attach-read-error")).toBeVisible();
  expect(onPickFiles).not.toHaveBeenCalled();
});
