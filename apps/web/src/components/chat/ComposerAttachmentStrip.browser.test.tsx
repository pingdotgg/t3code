import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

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

it("keeps attachment preview taps separate from the remove target on touch screens", async () => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await page.viewport(viewport.width, viewport.height);
    },
  };
  for (const width of [390, 820]) {
    await page.viewport(width, 800);
    const images = [
      {
        type: "image",
        id: "image-1",
        name: "picture.png",
        mimeType: "image/png",
        sizeBytes: 1,
        previewUrl: "data:image/png;base64,AAAA",
        file: new File(["image"], "picture.png", { type: "image/png" }),
      } satisfies Parameters<typeof ComposerAttachmentMediaRow>[0]["images"][number],
    ];
    await using _screen = await render(
      <ComposerAttachmentMediaRow
        images={images}
        expandedImages={images}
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
    const preview = page.getByRole("button", { name: "Preview picture.png" }).element();
    const remove = page.getByRole("button", { name: "Remove picture.png" }).element();
    const box = preview.getBoundingClientRect();
    const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
    expect(hit(box.left + box.width / 2, box.top + box.height / 2)).toBe(preview);
    expect(hit(box.left + box.width / 2 + 2, box.top + box.height / 2 + 2)).toBe(preview);
    expect(hit(box.right - 7, box.top + 7)).toBe(remove);
  }
});
