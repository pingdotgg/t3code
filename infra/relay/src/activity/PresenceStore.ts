import type { RelayPresenceState } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ActivityAccountStore from "./ActivityAccountStore.ts";

/** Who opened a presence socket. The relay decides this before the socket reaches the account. */
export type PresenceVisitor =
  | { readonly role: "client" }
  | {
      readonly role: "host";
      readonly environmentId: string;
      readonly credentialId: string;
      /** Who the host's signed updates must be addressed to. */
      readonly relayIssuer: string;
    };

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS presence_changes (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      environments INTEGER NOT NULL,
      host_requests INTEGER NOT NULL
    )
  `;
  // Sockets vanish without a word when the object restarts, so an absent socket proves nothing.
  // Only a host seen leaving is reported offline.
  yield* sql`
    CREATE TABLE IF NOT EXISTS presence_hosts (
      environment_id TEXT PRIMARY KEY,
      has_left INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
});

const changes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly environments: number; readonly host_requests: number }>`
    SELECT environments, host_requests FROM presence_changes
  `;
  return row ?? { environments: 0, host_requests: 0 };
});

export const recordChange = Effect.fn("PresenceStore.recordChange")(function* (
  what: "environments" | "host-requests",
) {
  const sql = yield* SqlClient.SqlClient;
  const { environments, host_requests } = yield* changes;
  yield* sql`INSERT OR REPLACE INTO presence_changes ${sql.insert({
    id: 1,
    environments: environments + (what === "environments" ? 1 : 0),
    host_requests: host_requests + (what === "host-requests" ? 1 : 0),
  })}`;
});

/** Returns whether this changes what clients see. */
export const recordHost = Effect.fn("PresenceStore.recordHost")(function* (
  environmentId: string,
  hasLeft: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const left = hasLeft ? 1 : 0;
  const changed = yield* sql`
    INSERT INTO presence_hosts (environment_id, has_left) VALUES (${environmentId}, ${left})
    ON CONFLICT (environment_id) DO UPDATE SET has_left = excluded.has_left
      WHERE has_left <> excluded.has_left
    RETURNING 1
  `;
  return changed.length > 0;
});

export const read = Effect.fn("PresenceStore.read")(function* (connected: ReadonlySet<string>) {
  const sql = yield* SqlClient.SqlClient;
  const { environments, host_requests } = yield* changes;
  const linked = (yield* ActivityAccountStore.links).map((link) => link.environmentId);
  const left = yield* sql<{ readonly environment_id: string }>`
    SELECT environment_id FROM presence_hosts WHERE has_left = 1
  `;
  const leftIds = new Set(left.map((row) => row.environment_id));
  return {
    type: "state",
    environments,
    hostRequests: host_requests,
    online: linked.filter((id) => connected.has(id)),
    offline: linked.filter((id) => !connected.has(id) && leftIds.has(id)),
  } satisfies RelayPresenceState;
});
