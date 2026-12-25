import { DPOP_MAX_CLOCK_SKEW_SECONDS } from "@t3tools/shared/dpop";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isStorageFullError } from "../storageFull.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

type SecretStore = ServerSecretStore.ServerSecretStore["Service"];

/** A proof dated ahead of this clock can pass the time check for up to twice the skew. */
const MEMORY_MARKER_MAX_AGE_MS = 3 * DPOP_MAX_CLOCK_SKEW_SECONDS * 1_000;

const memoryMarkers = new WeakMap<SecretStore, Map<string, number>>();

const memoryMarkersFor = (secrets: SecretStore) => {
  const existing = memoryMarkers.get(secrets);
  if (existing) return existing;
  const created = new Map<string, number>();
  memoryMarkers.set(secrets, created);
  return created;
};

/**
 * Records a single-use proof; false when it was already used. A full disk must not lock every
 * device out, so its markers stay in memory, where a server restart forgets them. An empty file
 * would not do: copy-on-write filesystems need free space to create one.
 */
export const recordReplayMarker = Effect.fn("replayMarkers.record")(function* (
  secrets: SecretStore,
  name: string,
  value: Uint8Array,
) {
  const inMemory = memoryMarkersFor(secrets);
  const now = yield* Clock.currentTimeMillis;
  // Oldest first, so this stops at the first marker still needed.
  for (const [marker, recordedAt] of inMemory) {
    if (now - recordedAt <= MEMORY_MARKER_MAX_AGE_MS) break;
    inMemory.delete(marker);
  }
  return yield* secrets.create(name, value).pipe(
    // Space can return between two uses of one proof, so a new file alone does not prove first use.
    Effect.map(() => !inMemory.has(name)),
    Effect.catchIf(ServerSecretStore.isSecretStoreError, (error) =>
      Effect.gen(function* () {
        if (ServerSecretStore.isSecretAlreadyExistsError(error)) return false;
        if (!isStorageFullError(error)) return yield* error;
        if (inMemory.has(name)) return false;
        inMemory.set(name, now);
        if (inMemory.size === 1) {
          yield* Effect.logWarning("Disk is full; keeping used sign-in proofs in memory", {
            cause: error,
          });
        }
        // Another request may have saved this proof just as space returned.
        const saved = yield* secrets.get(name);
        return Option.isNone(saved) || saved.value.length === 0;
      }),
    ),
  );
});
