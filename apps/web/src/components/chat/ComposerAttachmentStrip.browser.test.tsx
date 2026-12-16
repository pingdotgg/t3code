import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import type { ComposerFileAttachment } from "../../composerDraftStore";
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

it("draws a restored draft video's thumbnail from its uploaded copy", async () => {
  const environmentId = EnvironmentId.make("environment");
  const video = {
    type: "file",
    id: "video-1",
    name: "clip.mp4",
    mimeType: "video/mp4",
    sizeBytes: 5,
    file: null,
    uploadedAttachmentId: "attachment-1",
    uploadEnvironmentId: environmentId,
  } satisfies ComposerFileAttachment;
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={[]}
      expandedImages={[]}
      preparingImages={[]}
      videos={[video]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads
      maxFileAttachmentBytes={null}
      environmentId={environmentId}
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
  const tile = screen.getByRole("button", { name: "Play clip.mp4" });
  await expect.element(tile).toBeVisible();
  expect(tile.element().querySelector("video")).not.toBeNull();
});
