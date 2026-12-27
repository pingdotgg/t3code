import type { OpenCodeClient } from "@opencode/client/effect";
import type { Mcp } from "@opencode/schema/mcp";
import * as Effect from "effect/Effect";
import * as P from "effect/Predicate";

import * as OpenCode2Server from "./OpenCode2Server.ts";

export interface Registration {
  readonly directory: string;
  readonly name: string;
  /** True while an add has had no answer, so OpenCode may still write it. */
  unconfirmed?: boolean;
}

const wasAnswered = (error: unknown) =>
  !P.isTagged(error, "ClientError") || OpenCode2Server.httpFailureOf(error)?.response !== undefined;

/** Adds servers for one provider session and keeps the removals no answer has settled. */
export const make = () => {
  const unsettled = new Map<string, ReadonlyArray<Registration>>();
  const drop = (name: string, matches: (entry: Registration) => boolean) => {
    const rest = (unsettled.get(name) ?? []).filter((entry) => !matches(entry));
    if (rest.length === 0) unsettled.delete(name);
    else unsettled.set(name, rest);
  };
  const dropSame = (entry: Registration) =>
    drop(entry.name, (other) => other.directory === entry.directory);
  return {
    add: Effect.fnUntraced(function* (
      client: OpenCodeClient,
      entry: Registration,
      config: Mcp.ServerConfig,
    ) {
      dropSame(entry);
      const before = entry.unconfirmed ?? false;
      entry.unconfirmed = true;
      yield* client.mcp
        .add({ server: entry.name, location: { directory: entry.directory }, config })
        .pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              // An answered attempt is over, but an earlier unanswered one may not be.
              if (wasAnswered(error)) entry.unconfirmed = before;
            }),
          ),
        );
      entry.unconfirmed = false;
    }),
    removing: (entry: Registration) => {
      dropSame(entry);
      unsettled.set(entry.name, [...(unsettled.get(entry.name) ?? []), entry]);
    },
    /** OpenCode answers a DELETE before an add still in its queue, so neither 204 nor 404 settles one. */
    removed: (entry: Registration) => {
      if (!entry.unconfirmed) drop(entry.name, (other) => other === entry);
    },
    named: (name: string) => unsettled.get(name) ?? [],
    all: () => [...unsettled.values()].flat(),
    clear: () => unsettled.clear(),
  };
};
