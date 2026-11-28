import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  type PersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";

/**
 * Leaves what a running server leaves: a migrated database, and `state` published
 * with an owner id while it holds the ownership lock until the scope closes.
 */
export const persistLiveServerRuntimeState = Effect.fn("persistLiveServerRuntimeState")(
  function* (input: {
    readonly path: string;
    readonly state: PersistedServerRuntimeState;
    /** For tests that prove the CLI never opens the database: any database file is then the CLI's. */
    readonly withoutDatabase?: boolean;
  }) {
    if (!input.withoutDatabase) {
      const path = yield* Path.Path;
      const dbPath = path.join(path.dirname(input.path), "statev2.sqlite");
      yield* Effect.scoped(Layer.build(SqlitePersistence.layerFromPath(dbPath)));
    }
    yield* persistServerRuntimeState({
      path: input.path,
      // After this process started, as a server's own record is; TestClock would say 1970.
      state: { ...input.state, ownerId: "test-owner", startedAt: "2100-01-01T00:00:00.000Z" },
    });
    yield* ServerOwnership.holdServerOwnershipLock(input.path);
  },
);
