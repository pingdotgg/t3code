import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { frameReader } from "./tanStackSourceEvents.ts";

describe("frameReader", () => {
  it("records the id-only frames Source opens with and reports only frames with an event", () => {
    const cursor = { lastEventId: undefined as string | undefined };
    const read = frameReader(cursor);
    // Captured from `GET /repos/{owner}/{repo}/events?scope=pr&number=4`, then one change.
    const lines = [
      ": ok",
      "",
      "id: 135",
      "",
      "id: 136",
      "event: item",
      'data: {"type":"item"}',
      "",
    ];
    expect(lines.map(read)).toEqual([false, false, false, false, false, false, false, true]);
    expect(cursor.lastEventId).toBe("136");
  });

  it.each([
    ["an incomplete change", "\nevent: item\r\ndata: {}\r\n", 0, "135"],
    ["a complete change", "\nevent: item\r\ndata: {}\r\n\r\n", 1, "136"],
    ["a complete id-only frame", "\n\r\n", 0, "136"],
  ])("uses the last complete frame for reconnect after %s", async (_, tail, count, lastEventId) => {
    const cursor = { lastEventId: "135" };
    const encoder = new TextEncoder();
    const changes = await Stream.make(encoder.encode("id: 136\r"), encoder.encode(tail)).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(frameReader(cursor)),
      Stream.runCollect,
      Effect.runPromise,
    );

    expect(changes).toHaveLength(count);
    expect(cursor.lastEventId).toBe(lastEventId);
  });
});
