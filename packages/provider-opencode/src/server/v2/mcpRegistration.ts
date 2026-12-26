import type { OpenCodeClient } from "@opencode/client/effect";
import type { Mcp } from "@opencode/schema/mcp";
import * as Effect from "effect/Effect";

export interface Registration {
  readonly directory: string;
  readonly name: string;
  unconfirmed?: boolean;
}

// A slow connect or status check after a successful PUT needs no extra cleanup.
export const add = Effect.fnUntraced(function* (
  client: OpenCodeClient,
  entry: Registration,
  config: Mcp.ServerConfig,
) {
  entry.unconfirmed = true;
  yield* client.mcp.add({ server: entry.name, location: { directory: entry.directory }, config });
  entry.unconfirmed = false;
});

// OpenCode may finish an interrupted PUT after DELETE reports 404 or times out.
// Even a successful list can be empty until the write lands.
export const removeLateAdd = Effect.fn("OpenCode2.removeLateMcpAdd")(function* (
  client: OpenCodeClient,
  entry: Registration,
) {
  const location = { directory: entry.directory };
  let present: boolean | undefined;
  for (const delay of [100, 400, 1_000, 2_000, 4_000, 8_000]) {
    yield* Effect.sleep(delay);
    present = yield* client.mcp.list({ location }).pipe(
      Effect.timeout("1 second"),
      Effect.map(({ data }) => data.some(({ name }) => name === entry.name)),
      Effect.orElseSucceed(() => undefined),
    );
    if (!present) continue;
    const removed = yield* client.mcp
      .remove({ server: entry.name, location })
      .pipe(Effect.timeout("5 seconds"), Effect.isSuccess);
    if (removed) return true;
  }
  // An inconclusive final check leaves the existing shutdown retry in place.
  return present === false;
});
