import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import {
  joinSocketFrameParts,
  SOCKET_FRAME_PART_BYTES,
  splitSocketFrame,
} from "./socketFrameParts.ts";

describe("socketFrameParts ASCII fast path & multi-part join", () => {
  it("keeps 16-48 KiB pure ASCII frames unsplit including exact partBytes boundary", () => {
    const mid = "a".repeat(32 * 1024);
    expect(splitSocketFrame(mid)).toEqual([mid]);

    const exact = "b".repeat(SOCKET_FRAME_PART_BYTES);
    expect(splitSocketFrame(exact)).toEqual([exact]);

    const overByOne = "c".repeat(SOCKET_FRAME_PART_BYTES + 1);
    const parts = splitSocketFrame(overByOne);
    expect(parts.length).toBe(2);
    expect(Buffer.byteLength(parts[0]!)).toBe(SOCKET_FRAME_PART_BYTES);
    expect(Buffer.byteLength(parts[1]!)).toBeLessThanOrEqual(SOCKET_FRAME_PART_BYTES);
    expect(parts[0]!.slice(1) + parts[1]!).toBe(overByOne);
  });

  it.effect("splits and rejoins 1 MiB ASCII JSON frames accurately", () =>
    Effect.gen(function* () {
      const payload = JSON.stringify({
        rows: Array.from({ length: 4000 }, (_, i) => ({ id: i, text: "x".repeat(260) + i })),
      });
      const parts = splitSocketFrame(payload);
      expect(parts.length).toBeGreaterThan(20);
      for (const part of parts) {
        expect(Buffer.byteLength(part)).toBeLessThanOrEqual(SOCKET_FRAME_PART_BYTES);
      }

      let pulled = false;
      const socket = joinSocketFrameParts(
        Socket.make({
          reader: Effect.succeed({
            upgrade: () => Effect.void,
            pull: Effect.suspend(() => {
              if (pulled) {
                return Effect.fail(
                  new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }),
                );
              }
              pulled = true;
              return Effect.succeed(parts);
            }),
          }),
          writer: Effect.succeed({
            write: () => Effect.void,
            writeAll: () => Effect.void,
          }),
        }),
      );
      const reader = yield* socket.reader;
      const batch = yield* reader.pull;
      expect(batch.at(-1)).toBe(payload);
    }).pipe(Effect.scoped),
  );
});
