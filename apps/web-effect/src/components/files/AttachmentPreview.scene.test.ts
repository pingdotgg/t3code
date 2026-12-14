import { Locator } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { CancelDetachedMedia } from "../../lib/cancelDetachedMedia.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { Toast } from "../../ui/index.ts";
import {
  AttachmentPreviewMessage,
  AttachmentPreviewNoDeps,
  CopyAttachmentText,
  ReadAttachmentText,
} from "./AttachmentPreview.ts";

it.effect("the rendered HTML page drops its truncated source's notice and copy", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AttachmentPreviewNoDeps, {
      attachment: {
        attachmentId: "att-1",
        name: "report.html",
        mimeType: "text/html",
        sizeBytes: 2_000_000,
      },
      theme: "dark",
      localUrl: "blob:report",
    });
    const notice = Locator.text("Preview limited to the first 1 MB");
    s.click(HtmlLocator.role("button", { name: "Show HTML source" }))
      .resolve(
        ReadAttachmentText,
        AttachmentPreviewMessage.LoadedText({ content: { text: "<html>", truncated: true } }),
      )
      .expect(notice)
      .toExist()
      // Space pages through the source rather than typing into the composer.
      .expect(Locator.attr("aria-keyshortcuts", "Space Shift+Space"))
      .toExist()
      .expectMount(
        RenderPierreFile({
          fileName: "report.html",
          contents: "<html>",
          theme: "dark",
          wrap: true,
        }),
      )
      .click(HtmlLocator.role("button", { name: "Show rendered page" }))
      .expect(notice)
      .toBeAbsent()
      .expect(HtmlLocator.role("button", { name: "Copy preview" }))
      .toBeAbsent();
  }),
);

it.effect("a refused clipboard write when copying an attached file's contents says so", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AttachmentPreviewNoDeps, {
      attachment: {
        attachmentId: "att-2",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 15,
      },
      theme: "dark",
      localUrl: "blob:notes",
    });
    s.resolve(
      ReadAttachmentText,
      AttachmentPreviewMessage.LoadedText({
        content: { text: "attached notes\n", truncated: false },
      }),
    )
      .expectMount(
        RenderPierreFile({
          fileName: "notes.txt",
          contents: "attached notes\n",
          theme: "dark",
          wrap: true,
        }),
      )
      .click(HtmlLocator.role("button", { name: "Copy contents" }))
      .resolve(
        CopyAttachmentText,
        AttachmentPreviewMessage.FailedCopy({ message: "Write permission denied." }),
      )
      .sent(
        Toast.Owner,
        Toast.add({
          id: "attachment-copy:att-2",
          variant: "error",
          title: "Could not copy file",
          description: "Write permission denied.",
        }),
      )
      .expect(HtmlLocator.role("button", { name: "Copied" }))
      .toBeAbsent();
  }),
);

it.effect("a sent video cancels its download when its preview closes, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AttachmentPreviewNoDeps, {
      attachment: {
        attachmentId: "att-video",
        name: "clip.mp4",
        mimeType: "video/mp4",
        sizeBytes: 70,
      },
      theme: "dark",
      localUrl: "blob:video",
    });
    s.expectMount(CancelDetachedMedia({}));
  }),
);
