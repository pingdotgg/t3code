import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Predicate from "effect/Predicate";

import { OfficePreviewMessage, OfficePreviewNoDeps, OpenOffice } from "./OfficePreview.ts";

const book = {
  first: 0,
  rtl: false,
  chapters: [
    { title: "One", linear: true },
    { title: "Two", linear: true },
  ],
  contents: [],
};

const started = () =>
  Story.start(OfficePreviewNoDeps, {
    url: "/files/book.epub",
    name: "book.epub",
    kind: "epub",
    theme: "dark",
  })
    .next(OpenOffice, OfficePreviewMessage.ReceivedBook({ book }))
    .end(OpenOffice);

const focusesReader = (s: ReturnType<typeof started>) =>
  s.current.pending.some(
    (pending) =>
      Predicate.hasProperty(pending.command.args, "ref") &&
      Predicate.hasProperty(pending.command.args.ref, "key") &&
      pending.command.args.ref.key === "OfficePreview.reader",
  );

it("EPUB chapter and zoom buttons keep keyboard focus in the reader at their limits", () => {
  const s = started();
  s.send(OfficePreviewMessage.ChangedZoom({ zoom: 1.25, limit: 2 }));
  assert.isFalse(focusesReader(s));
  s.send(OfficePreviewMessage.ChangedZoom({ zoom: 1, limit: 1 }));
  assert.isTrue(focusesReader(s));

  const next = started();
  next.send(OfficePreviewMessage.PressedChapter({ index: 1 }));
  assert.isTrue(focusesReader(next));
});
