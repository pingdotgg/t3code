import type { OpenCodeClient } from "@opencode/client/effect";
import type { Mcp } from "@opencode/schema/mcp";
import * as Effect from "effect/Effect";

export interface Registration {
  readonly directory: string;
  readonly name: string;
  /** True while an add has had no successful answer, so OpenCode may still write it. */
  unconfirmed?: boolean;
}

/**
 * Removals no answer has settled. Shared by all provider instances: two can use one external
 * server, where a thread's registrations have the same names, and the last to add one owns it.
 */
const unsettled = new Map<string, { readonly entry: Registration; readonly session: object }>();

/** One provider session's registrations. `server` names the OpenCode server it uses. */
export const forSession = (server: () => string) => {
  const session = {};
  const keyOf = (entry: Registration) => JSON.stringify([server(), entry.directory, entry.name]);
  const forget = (matches: (entry: Registration) => boolean) => {
    for (const [key, removal] of unsettled) {
      if (removal.session === session && matches(removal.entry)) unsettled.delete(key);
    }
  };
  return {
    add: Effect.fnUntraced(function* (
      client: OpenCodeClient,
      entry: Registration,
      config: Mcp.ServerConfig,
    ) {
      unsettled.delete(keyOf(entry));
      entry.unconfirmed = true;
      yield* client.mcp.add({
        server: entry.name,
        location: { directory: entry.directory },
        config,
      });
      entry.unconfirmed = false;
    }),
    removing: (entry: Registration) => {
      unsettled.set(keyOf(entry), { entry, session });
    },
    /** OpenCode answers a DELETE before an add still in its queue, so neither 204 nor 404 settles one. */
    removed: (entry: Registration) => {
      if (!entry.unconfirmed) forget((other) => other === entry);
    },
    unsettled: () =>
      [...unsettled.values()].flatMap((removal) =>
        removal.session === session ? [removal.entry] : [],
      ),
    close: () => forget(() => true),
  };
};
