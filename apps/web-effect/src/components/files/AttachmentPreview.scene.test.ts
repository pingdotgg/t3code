import { Locator } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import {
  AttachmentPreviewMessage,
  AttachmentPreviewNoDeps,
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
      .expectMount(
        RenderPierreFile({
          fileName: "report.html",
          contents: "<html>",
          theme: "dark",
          wrap: true,
          query: "",
          activeMatch: 0,
          revealLine: 0,
          commentable: false,
        }),
      )
      .click(HtmlLocator.role("button", { name: "Show rendered page" }))
      .expect(notice)
      .toBeAbsent()
      .expect(HtmlLocator.role("button", { name: "Copy preview" }))
      .toBeAbsent();
  }),
);
