import * as Locator from "effect/ui/testing/Locator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { CancelDetachedMedia } from "../../lib/cancelDetachedMedia.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import {
  AttachmentPreviewMessage,
  AttachmentPreviewNoDeps,
  ReadAttachmentText,
} from "./AttachmentPreview.ts";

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

it.effect(
  "a right-to-left file name in the header keeps its opening words, as apps/web (#56327)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AttachmentPreviewNoDeps, {
        attachment: {
          attachmentId: "att-rtl",
          name: "ملاحظات.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        },
        theme: "dark",
        localUrl: "blob:rtl",
      });
      s.resolve(
        ReadAttachmentText,
        AttachmentPreviewMessage.LoadedText({ content: { text: "نص\n", truncated: false } }),
      )
        .expectMount(
          RenderPierreFile({ fileName: "ملاحظات.txt", contents: "نص\n", theme: "dark", wrap: true }),
        )
        .expect(Locator.attr("aria-current", "page"))
        .toHaveAttribute("dir", "rtl");
    }),
);
