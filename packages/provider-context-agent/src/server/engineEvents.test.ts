import { assert, describe, it } from "@effect/vitest";

import { modelChangeReader } from "./engineEvents.ts";

/** The frames of a stream, each line fed in order; true for each frame the reader reports. */
const reported = (stream: string) => {
  const read = modelChangeReader();
  return stream.split("\n").flatMap((line) => (read(line) ? [line] : [])).length;
};

describe("context-agent app events", () => {
  it("re-reads the models when a stream opens and when the app's models or sign-in change", () => {
    assert.strictEqual(reported('event: ready\ndata: {"revision":3}\n\n'), 1);
    assert.strictEqual(
      reported(
        [
          "id: 4",
          "event: changed",
          'data: {"scope":"global","topic":"models","revision":4}',
          "",
          "event: changed",
          'data: {"scope":"global","topic":"auth","revision":5}',
          "",
          "event: changed",
          'data: {"scope":"global","topic":"all","revision":6}',
          "",
        ].join("\n"),
      ),
      3,
    );
  });

  it("leaves the models alone for conversations, projects, other settings and heartbeats", () => {
    assert.strictEqual(
      reported(
        [
          "event: changed",
          'data: {"scope":"session","projectId":"p","sessionId":"s","topic":"all","revision":7}',
          "",
          "event: changed",
          'data: {"scope":"project","projectId":"p","topic":"sessions","revision":8}',
          "",
          "event: changed",
          'data: {"scope":"global","topic":"kanban","revision":9}',
          "",
          "event: heartbeat",
          'data: {"at":1}',
          "",
          ": keep-alive",
          "",
          "event: changed",
          "data: not json",
          "",
        ].join("\n"),
      ),
      0,
    );
  });
});
