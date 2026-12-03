import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { assert, it, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
    .expectExact(AskBinary.make({ request: { type: "entry", path: "a.txt" } }))
    .send(BinaryPreviewMessage.PressedBack())
    .expectExact(CloseBinaryEntry)
    .resolve(CloseBinaryEntry, Component.noop);
  assert.deepStrictEqual(
    s.current.interrupted.map((command) => command.name),
    ["t3/files/AskBinary"],
  );
  assert.strictEqual(s.current.model.busy, false);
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
