import { Locator } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { CancelDetachedMedia } from "../../lib/cancelDetachedMedia.ts";
import { RenderPierreFile } from "../../lib/pierreDiff.ts";
import { MountWordsMarkdown } from "../../lib/wordsMarkdown.ts";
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

it.effect("Space pages a rendered Markdown attachment rather than the composer, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AttachmentPreviewNoDeps, {
      attachment: {
        attachmentId: "att-md",
        name: "long.md",
        mimeType: "text/markdown",
        sizeBytes: 64,
      },
      theme: "dark",
      localUrl: "blob:long",
    });
    s.resolve(
      ReadAttachmentText,
      AttachmentPreviewMessage.LoadedText({ content: { text: "## Section 1", truncated: false } }),
    )
      .expect(Locator.attr("aria-keyshortcuts", "Space Shift+Space"))
      .toExist()
      .expectMount(MountWordsMarkdown({ markdown: "## Section 1", theme: "dark", locale: "en" }));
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

it.effect("stays in HTML source mode when the file cannot be decoded, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AttachmentPreviewNoDeps, {
      attachment: {
        attachmentId: "att-bad",
        name: "page.html",
        mimeType: "text/html",
        sizeBytes: 13,
      },
      theme: "dark",
      localUrl: "blob:page",
    });
    s.click(HtmlLocator.role("button", { name: "Show HTML source" }))
      .resolve(
        ReadAttachmentText,
        AttachmentPreviewMessage.FoundNoText({ reason: ["This file contains binary data."] }),
      )
      .expect(Locator.text("No preview for this file"))
      .toExist()
      .expect(Locator.text("This file contains binary data."))
      .toExist()
      .expect(Locator.tag("iframe"))
      .toBeAbsent()
      .click(HtmlLocator.role("button", { name: "Show rendered page" }))
      .expect(Locator.tag("iframe"))
      .toExist();
  }),
);

it.effect("keeps a binary .doc out of the text viewer, without copy or retry, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AttachmentPreviewNoDeps, {
      attachment: {
        attachmentId: "att-doc",
        name: "NOTICE.doc",
        mimeType: "application/octet-stream",
        sizeBytes: 12,
      },
      theme: "dark",
      localUrl: "blob:doc",
    });
    s.resolve(
      ReadAttachmentText,
      AttachmentPreviewMessage.FoundNoText({ reason: ["This file contains binary data."] }),
    )
      .expect(Locator.text("No preview for this file"))
      .toExist()
      .expect(HtmlLocator.role("button", { name: "Copy contents" }))
      .toBeAbsent()
      .expect(HtmlLocator.role("button", { name: "Try again" }))
      .toBeAbsent();
  }),
);
