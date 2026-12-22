import { Locator } from "effect/ui/testing";
import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Component } from "effect/ui";

import {
  AskBinary,
  BinaryPreviewMessage,
  BinaryPreviewNoDeps,
  CloseBinaryEntry,
  OpenBinary,
  RestoreArchiveScroll,
} from "./BinaryPreview.ts";
import { ShowDownloadSize } from "./previewShared.ts";

it.effect("SQLite paging keeps keyboard focus while the next page loads", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(BinaryPreviewNoDeps, {
      url: "/files/app.sqlite?token=t",
      name: "app.sqlite",
      kind: "sqlite",
      theme: "dark",
    });
    const rows = (page: number) =>
      BinaryPreviewMessage.ReceivedRows({
        rows: { table: "users", page, columns: ["id"], rows: [[String(page * 50 + 1)]] },
      });
    s.next(OpenBinary, BinaryPreviewMessage.LoadedFile({ sizeBytes: 12 }))
      .next(
        OpenBinary,
        BinaryPreviewMessage.ReceivedDatabase({ tables: [{ name: "users", count: 120 }] }),
      )
      .end(OpenBinary)
      .resolve(AskBinary, rows(0))
      .click(HtmlLocator.role("button", { name: "Next rows" }))
      // Disabled while the page loads, but still focusable, so focus stays on it.
      .expect(
        Locator.and(
          HtmlLocator.role("button", { name: "Next rows" }),
          Locator.attr("aria-disabled", "true"),
          Locator.not(Locator.attr("disabled")),
        ),
      )
      .toExist()
      .resolve(AskBinary, rows(1));
  }),
);

it.effect(
  "Space scrolls a focused SQLite table instead of typing into the composer, as apps/web (#50526)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BinaryPreviewNoDeps, {
        url: "/files/app.sqlite?token=t",
        name: "app.sqlite",
        kind: "sqlite",
        theme: "dark",
      });
      s.next(OpenBinary, BinaryPreviewMessage.LoadedFile({ sizeBytes: 12 }))
        .next(
          OpenBinary,
          BinaryPreviewMessage.ReceivedDatabase({ tables: [{ name: "users", count: 1 }] }),
        )
        .end(OpenBinary)
        .resolve(
          AskBinary,
          BinaryPreviewMessage.ReceivedRows({
            rows: {
              table: "users",
              page: 0,
              columns: ["id", "avatar"],
              rows: [["1", { blob: 3 }]],
            },
          }),
        )
        .expect(HtmlLocator.role("cell", { name: "[blob: 3 bytes]" }))
        .toExist()
        .expect(
          Locator.and(
            Locator.attr("tabindex", "0"),
            Locator.attr("aria-keyshortcuts", "Space Shift+Space"),
          ),
        )
        .toExist();
    }),
);

it.effect("an archive past the download limit shows its size and loads anyway when asked", () =>
  Effect.gen(function* () {
    const props = {
      url: "/files/big.zip?token=t",
      name: "big.zip",
      kind: "archive",
      theme: "dark",
    } as const;
    const s = yield* HtmlScene.make(BinaryPreviewNoDeps, props);
    s.next(
      OpenBinary,
      BinaryPreviewMessage.FailedPreview({
        failure: {
          code: "document-too-large",
          message: "document-too-large",
          sizeBytes: 80 * 1024 * 1024,
        },
      }),
    )
      .end(OpenBinary)
      .expect(HtmlLocator.role("alert"))
      .toHaveText(/This file is too large to preview\.80(\.0)? MB/)
      .click(HtmlLocator.role("button", { name: "Load anyway" }))
      .expectHas(
        OpenBinary.make({
          url: props.url,
          name: props.name,
          kind: props.kind,
          allowLargeFile: true,
        }),
      )
      .resolve(CloseBinaryEntry, Component.noop)
      .end(OpenBinary);
  }),
);

it.effect(
  "a download past the limit that reported no size asks the server for it, as apps/web (#49470)",
  () =>
    Effect.gen(function* () {
      const url = "/files/big.zip?token=t";
      const s = yield* HtmlScene.make(BinaryPreviewNoDeps, {
        url,
        name: "big.zip",
        kind: "archive",
        theme: "dark",
      });
      s.next(
        OpenBinary,
        BinaryPreviewMessage.FailedPreview({
          failure: { code: "document-too-large", message: "document-too-large" },
        }),
      )
        .end(OpenBinary)
        .expect(HtmlLocator.role("button", { name: "Load anyway" }))
        .toExist()
        .expectMount(ShowDownloadSize({ src: url, locale: "en" }));
    }),
);

it.effect(
  "an archive lays out right-to-left entry names in their own direction, as apps/web (#56296)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BinaryPreviewNoDeps, {
        url: "/files/notes.zip?token=t",
        name: "notes.zip",
        kind: "archive",
        theme: "dark",
      });
      s.resolve(
        OpenBinary,
        BinaryPreviewMessage.ReceivedArchive({
          entries: [{ path: "ملاحظات.txt", size: 4, modified: null, directory: false }],
        }),
      )
        .expectMount(RestoreArchiveScroll({ top: 0, folder: "" }))
        .expect(Locator.text("ملاحظات.txt"))
        .toHaveAttribute("dir", "rtl");
    }),
);

it.effect("an archive list returns to where a file was opened from, as apps/web (#58488)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(BinaryPreviewNoDeps, {
      url: "/files/notes.zip?token=t",
      name: "notes.zip",
      kind: "archive",
      theme: "dark",
    });
    s.resolve(
      OpenBinary,
      BinaryPreviewMessage.ReceivedArchive({
        entries: [{ path: "a.txt", size: 4, modified: null, directory: false }],
      }),
    )
      .mounted(RestoreArchiveScroll, 240)
      .expectMount(RestoreArchiveScroll({ top: 240, folder: "" }));
    s.click(HtmlLocator.role("button", { name: "a.txt" }))
      .keepPending(AskBinary)
      .resolve(HtmlCommand.Focus, { found: true })
      .click(HtmlLocator.role("button", { name: "Back to archive" }))
      .resolve(CloseBinaryEntry, Component.noop)
      .resolve(HtmlCommand.Focus, { found: true })
      .expectMount(RestoreArchiveScroll({ top: 240, folder: "" }));
  }),
);

it.effect("archive folders open at the top of their list, as apps/web (#60815)", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(BinaryPreviewNoDeps, {
      url: "/files/deep.zip?token=t",
      name: "deep.zip",
      kind: "archive",
      theme: "dark",
    });
    s.resolve(
      OpenBinary,
      BinaryPreviewMessage.ReceivedArchive({
        entries: [
          { path: "root.txt", size: 4, modified: null, directory: false },
          { path: "z/inner.txt", size: 5, modified: null, directory: false },
        ],
      }),
    )
      .mounted(RestoreArchiveScroll, 240)
      .expectMount(RestoreArchiveScroll({ top: 240, folder: "" }));
    s.click(HtmlLocator.role("button", { name: "z" }))
      .resolve(HtmlCommand.Focus, { found: true })
      .expectMount(RestoreArchiveScroll({ top: 0, folder: "z/" }))
      .mounted(RestoreArchiveScroll, 180);
    s.click(HtmlLocator.role("button", { name: "Parent folder" }))
      .resolve(HtmlCommand.Focus, { found: true })
      .expectMount(RestoreArchiveScroll({ top: 0, folder: "" }));
  }),
);
