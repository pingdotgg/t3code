import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import { DraftId } from "../../composerDraftStore";
import { ComposerAttachmentFileList, ComposerAttachmentMediaRow } from "./ComposerAttachmentStrip";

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

type Props = ComponentProps<typeof ComposerAttachmentMediaRow>;

it.each([
  { from: "just added", file: new File(["x"], "clip.mov", { type: "video/quicktime" }) },
  { from: "from a saved draft", file: null },
])("plays a video $from in the dialog", async ({ file }) => {
  const environmentId = EnvironmentId.make("local");
  const onExpandImage = vi.fn<Props["onExpandImage"]>();
  const props = {
    images: [],
    expandedImages: [],
    preparingImages: [],
    videos: [
      {
        type: "file",
        id: "clip",
        name: "clip.mov",
        mimeType: "video/quicktime",
        sizeBytes: 1,
        file,
        ...(file ? {} : { uploadedAttachmentId: "upload-1", uploadEnvironmentId: environmentId }),
      },
    ],
    pendingSnapShotAnimations: [],
    pendingSnapShotIds: [],
    uncommittedSnapShotIds: [],
    nonPersistedImageIds: [],
    snapShotAnimations: false,
    supportsAttachmentUploads: false,
    maxFileAttachmentBytes: null,
    environmentId,
    attachmentDraftTarget: { environmentId, threadId: "thread" } as never,
    canOperateThread: true,
    onCopySnapshot: async () => {},
    onSaveImageEdit: async () => null,
    onExpandImage,
    onRemoveImage: () => {},
    onRemoveFile: () => {},
  } satisfies Props;
  await using screen = await render(<ComposerAttachmentMediaRow {...props} />);
  await screen.getByRole("button", { name: "Play clip.mov" }).click();
  expect(onExpandImage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      images: [expect.objectContaining({ type: "video", name: "clip.mov" })],
    }),
  );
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
