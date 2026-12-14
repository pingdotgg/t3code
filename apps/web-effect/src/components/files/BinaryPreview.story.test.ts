import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import {
  AskBinary,
  BinaryPreviewMessage,
  BinaryPreviewNoDeps,
  BinaryWorker,
  CloseBinaryEntry,
  OpenBinary,
} from "./BinaryPreview.ts";

const props = {
  url: "/files/app.sqlite?token=t",
  name: "app.sqlite",
  kind: "sqlite",
  theme: "dark",
} as const;

it("leaving an entry still being read drops its reply and closes the entry", () => {
  const s = Story.start(BinaryPreviewNoDeps, { ...props, kind: "archive", name: "a.zip" });
  s.next(OpenBinary, BinaryPreviewMessage.LoadedFile({ sizeBytes: 12 }))
    .next(
      OpenBinary,
      BinaryPreviewMessage.ReceivedArchive({
        entries: [{ path: "a.txt", size: 1, modified: null, directory: false }],
      }),
    )
    .end(OpenBinary)
    .send(BinaryPreviewMessage.OpenedEntry({ path: "a.txt", entryPath: "a.txt" }))
    .expectExact(AskBinary.make({ request: { type: "entry", path: "a.txt" } }), HtmlCommand.Focus)
    .resolve(HtmlCommand.Focus, { found: true })
    .send(BinaryPreviewMessage.PressedBack())
    .expectExact(CloseBinaryEntry, HtmlCommand.Focus)
    .resolve(CloseBinaryEntry, Component.noop);
  assert.deepStrictEqual(
    s.current.interrupted.map((command) => command.name),
    ["t3/files/AskBinary"],
  );
  assert.strictEqual(s.current.model.busy, false);
});

it("keeps keyboard focus inside an archive preview when navigating", () => {
  const s = Story.start(BinaryPreviewNoDeps, { ...props, kind: "archive", name: "a.zip" });
  const focused = () => s.current.pending.at(-1)?.command.args;
  s.next(OpenBinary, BinaryPreviewMessage.LoadedFile({ sizeBytes: 12 }))
    .next(
      OpenBinary,
      BinaryPreviewMessage.ReceivedArchive({
        entries: [{ path: "docs/notes.txt", size: 5, modified: null, directory: false }],
      }),
    )
    .end(OpenBinary)
    // The pressed row leaves the list, so Parent folder takes focus.
    .send(BinaryPreviewMessage.OpenedFolder({ path: "docs" }))
    .expectExact(HtmlCommand.Focus);
  assert.nestedPropertyVal(focused(), "ref.key", "BinaryPreview.archiveBack");
  assert.nestedPropertyVal(focused(), "options.preventScroll", true);
  // At the root Parent folder is disabled, so the list takes focus.
  s.resolve(HtmlCommand.Focus, { found: true })
    .send(BinaryPreviewMessage.PressedBack())
    .expectExact(HtmlCommand.Focus);
  assert.nestedPropertyVal(focused(), "ref.key", "BinaryPreview.archiveList");
});

/** A worker that has every reply ready, and answers a request with the first it accepts. */
const replies = [
  { type: "rows", table: "users", page: 0, columns: ["id"], rows: [["1"]] },
  { type: "rows", table: "users", page: 1, columns: ["id"], rows: [["51"]] },
] as const;

const FakeWorker = Layer.succeed(BinaryWorker, {
  host: {
    start: Effect.void,
    stop: Effect.void,
    post: () => Effect.void,
    ask: (_request, { answers }) => {
      const reply = replies.find(answers);
      return reply === undefined ? Effect.never : Effect.succeed(reply);
    },
  },
  showEntry: () => Effect.succeed({ kind: "unsupported" }),
  closeEntry: Effect.void,
});

layer(AskBinary.layer.pipe(Layer.provide(FakeWorker)))("AskBinary", (it) => {
  it.effect("takes the reply to its own page, not an earlier one", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* AskBinary.make({ request: { type: "rows", table: "users", page: 1 } }).effect,
        BinaryPreviewMessage.ReceivedRows({
          rows: { table: "users", page: 1, columns: ["id"], rows: [["51"]] },
        }),
      );
    }),
  );
});

/** A worker whose entry reads never finish, recording what else it is sent. */
const posted: Array<unknown> = [];
const SlowEntryWorker = Layer.succeed(BinaryWorker, {
  host: {
    start: Effect.void,
    stop: Effect.void,
    post: (request) => Effect.sync(() => posted.push(request)),
    ask: () => Effect.never,
  },
  showEntry: () => Effect.succeed({ kind: "unsupported" }),
  closeEntry: Effect.void,
});

layer(AskBinary.layer.pipe(Layer.provide(SlowEntryWorker)))("AskBinary entries", (it) => {
  it.effect("cancels the read of an entry the user leaves, as apps/web (#54604)", () =>
    Effect.gen(function* () {
      const read = yield* Effect.forkChild(
        AskBinary.make({ request: { type: "entry", path: "App.app/Info.plist" } }).effect,
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(read);
      assert.deepStrictEqual(posted, [{ type: "cancel-entry", id: 1 }]);
    }),
  );
});

/** A worker that lists a disk image from its URL, reading only the ranges it needs. */
const DiskImageWorker = Layer.succeed(BinaryWorker, {
  host: {
    start: Effect.void,
    stop: Effect.void,
    post: () => Effect.void,
    ask: (request) =>
      "src" in request
        ? Effect.succeed({
            type: "archive",
            volume: "Installer",
            sizeBytes: 4_000_000_000,
            entries: [
              { path: "App.app", size: 0, modified: null, directory: true },
              {
                path: "Applications",
                size: 0,
                modified: null,
                directory: false,
                link: "/Applications",
              },
            ],
          })
        : Effect.die("a disk image is not downloaded whole"),
  },
  showEntry: () => Effect.succeed({ kind: "unsupported" }),
  closeEntry: Effect.void,
});

layer(OpenBinary.layer.pipe(Layer.provide(DiskImageWorker), Layer.provide(FetchHttpClient.layer)))(
  "OpenBinary",
  (it) => {
    it.effect("lists a .dmg from its URL with its volume name and size", () =>
      Effect.gen(function* () {
        const messages = yield* Stream.runCollect(
          OpenBinary.make({
            url: "/files/Installer.dmg",
            name: "Installer.dmg",
            kind: "archive",
            allowLargeFile: false,
          }).stream,
        );
        assert.deepStrictEqual(Array.from(messages), [
          BinaryPreviewMessage.LoadedFile({ sizeBytes: 4_000_000_000 }),
          BinaryPreviewMessage.ReceivedArchive({
            volume: "Installer",
            entries: [
              { path: "App.app", size: 0, modified: null, directory: true },
              {
                path: "Applications",
                size: 0,
                modified: null,
                directory: false,
                link: "/Applications",
              },
            ],
          }),
        ]);
      }),
    );
  },
);
