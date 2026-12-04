import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { makeGitLabStreamDecoder } from "./gitLabStreamFrames.ts";

const feedAll = (...chunks: ReadonlyArray<string>) => {
  const decoder = makeGitLabStreamDecoder();
  return chunks.flatMap((chunk) => Result.getOrThrow(decoder.feed(chunk)));
};

it.effect("keeps a split CRLF, retry field and BOM from changing frame boundaries", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      feedAll("", "\uFEFFret", "ry: 5", "00\r", "", "\nevent: update\r", "\n\r", "\n"),
      [{ _tag: "Retry", millis: 500 }, { _tag: "Change" }],
    );
    assert.deepStrictEqual(feedAll("event: update\r\r", "\uFEFFevent: update\r\r"), [
      { _tag: "Change" },
    ]);
  }),
);

it.effect(
  "discards a change data line larger than 4 MiB even when the field and payload are split",
  () =>
    Effect.sync(() => {
      const payload = "x".repeat(4_194_305);
      assert.deepStrictEqual(
        feedAll("event: merge_request\nda", "ta: " + payload, payload, "\n\n"),
        [{ _tag: "Change" }],
      );
    }),
);

it.effect("discards snapshot data and emits all named live events in order without payloads", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      feedAll(
        "event: snapshot\ndata: " + "x".repeat(4_194_305) + "\n\n",
        "event: note\ndata: {\n\nevent: pipeline\ndata\n\nevent: merge_request\n\n",
      ),
      [{ _tag: "Snapshot" }, { _tag: "Change" }, { _tag: "Change" }, { _tag: "Change" }],
    );
  }),
);

it.effect("ignores comments and blank blocks and keeps an incomplete frame pending", () =>
  Effect.sync(() => {
    const decoder = makeGitLabStreamDecoder();
    assert.deepStrictEqual(Result.getOrThrow(decoder.feed(": ping\n:\n\n\nevent: note\n")), []);
    assert.deepStrictEqual(Result.getOrThrow(decoder.feed("\n\n")), [{ _tag: "Change" }]);
  }),
);

it.effect("reports the last valid id in each block before the event, and accepts a reset", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      feedAll(
        "id: 1\n\nid: 2\u0000bad\n\nid: 3\nid: 4\nid: 5\u0000bad\n",
        'event: close\ndata: {"reason":"overflow"}\n\nid\n\n',
        "event: snapshot\nid: 6\n\nevent: note\nid: 7\n\nevent: note\n\n",
      ),
      [
        { _tag: "Id", id: "1" },
        { _tag: "Id", id: "4" },
        { _tag: "Close", reason: "overflow" },
        { _tag: "Id", id: "" },
        { _tag: "Id", id: "6" },
        { _tag: "Snapshot" },
        { _tag: "Id", id: "7" },
        { _tag: "Change" },
        { _tag: "Change" },
      ],
    );
  }),
);

it.effect("accepts digits-only retries at zero and the ceiling, and clamps larger numerals", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      feedAll(
        "retry: 0\nretry: 001\nretry: 299999\nretry: 300000\nretry: 300001\n",
        "retry: " + "9".repeat(400) + "\n",
        "retry\nretry:\nretry: -1\nretry: +1\nretry: 1.5\nretry: 1e2\nretry: 1s\nretry: 1 \nretry:  1\n",
      ),
      [
        { _tag: "Retry", millis: 0 },
        { _tag: "Retry", millis: 1 },
        { _tag: "Retry", millis: 299_999 },
        { _tag: "Retry", millis: 300_000 },
        { _tag: "Retry", millis: 300_000 },
        { _tag: "Retry", millis: 300_000 },
      ],
    );
  }),
);

it.effect.each([
  { data: "", reason: "" },
  { data: "data\n", reason: "" },
  { data: "data: {\n", reason: "" },
  { data: "data: null\n", reason: "" },
  { data: 'data: {"reason":2}\n', reason: "" },
  { data: 'data: {"message":"terminal"}\n', reason: "" },
  { data: 'data: {"reason":"other","details":"terminal"}\n', reason: "other" },
  { data: 'data: {\ndata: "reason": "snapshot_terminal"\ndata: }\n', reason: "snapshot_terminal" },
])("extracts only a string close reason from $data", ({ data, reason }) =>
  Effect.sync(() => {
    assert.deepStrictEqual(feedAll("event: close\n" + data + "\n"), [{ _tag: "Close", reason }]);
  }),
);

it.effect("bounds close data to 1024 bytes across lines and chunks", () =>
  Effect.sync(() => {
    const terminal = '{"reason":"terminal","detail":"';
    const fits = "x".repeat(991);
    assert.deepStrictEqual(
      feedAll(
        "event: close\ndata: " + terminal,
        fits + '"}\n\n',
        "event: close\ndata: " + terminal + fits,
        'x"}\n\n',
        "event: close\ndata: " + terminal + "é".repeat(496) + '"}\n\n',
        'event: close\ndata: {"reason":"terminal",\ndata: "detail":"' + "x".repeat(992) + '"}\n\n',
        'event: close\ndata: {"reason":"terminal"}\n\n',
      ),
      [
        { _tag: "Close", reason: "terminal" },
        { _tag: "Close", reason: "" },
        { _tag: "Close", reason: "" },
        { _tag: "Close", reason: "" },
        { _tag: "Close", reason: "terminal" },
      ],
    );
  }),
);

it.effect(
  "accepts a non-data line at 1 MiB and rejects one more code unit with a fixed error",
  () =>
    Effect.sync(() => {
      const atLimit = "x".repeat(1_048_576);
      assert.deepStrictEqual(feedAll(atLimit + "\n", "event: note\n\n"), [{ _tag: "Change" }]);
      const decoder = makeGitLabStreamDecoder();
      assert.deepStrictEqual(Result.getOrThrow(decoder.feed(atLimit)), []);
      for (const result of [decoder.feed("x"), makeGitLabStreamDecoder().feed(atLimit + "x\n")]) {
        assert.strictEqual(
          Result.isFailure(result) && result.failure.message,
          "The GitLab event stream sent an oversized line.",
        );
      }
    }),
);
