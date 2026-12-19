import type { ProviderInstanceEnvironment, ProviderInstanceId } from "@t3tools/contracts";
import type { AcpRegistrySettings } from "../settings.ts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

const decodeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ binding: Schema.String, sessionId: Schema.NullOr(Schema.String) }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const hash = Effect.fn("AcpRegistryProbeSessionState.hash")(function* (value: unknown) {
  const crypto = yield* Digest.Digest;
  const json = yield* encodeJson(value).pipe(Effect.orDie);
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(json))
    .pipe(Effect.orDie);
  return Hex.encode(digest);
});

/** The session the probe reopens when the agent cannot delete the ones it creates. */
export const makeAcpRegistryProbeSessionState = Effect.fn("makeAcpRegistryProbeSessionState")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
    readonly settings: AcpRegistrySettings;
    readonly cwd: string;
    readonly environment: ProviderInstanceEnvironment;
    readonly processEnvironment: NodeJS.ProcessEnv;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(
      input.cacheDir,
      `acp-probe-session-${yield* hash(input.instanceId)}.json`,
    );
    // A session id only means something to the same agent reading the same history.
    const binding = yield* hash({
      source: input.settings.source,
      agentId: input.settings.agentId,
      commandPath: input.settings.commandPath,
      commandArgs: input.settings.commandArgs,
      distribution: input.settings.distribution,
      cwd: input.cwd,
      environment: [...input.environment].toSorted((a, b) => a.name.localeCompare(b.name)),
      profiles: [
        "HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "APPDATA",
        "LOCALAPPDATA",
      ].map((name) => input.processEnvironment[name] ?? null),
    });
    const saved = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeState),
      Effect.orElseSucceed(() => undefined),
    );
    const sessionId = yield* Ref.make(
      saved?.binding === binding ? (saved.sessionId ?? undefined) : undefined,
    );
    const lock = yield* Semaphore.make(1);
    return {
      get: Ref.get(sessionId),
      set: (next: string | undefined) =>
        lock.withPermit(
          Ref.getAndSet(sessionId, next).pipe(
            Effect.flatMap((previous) =>
              previous === next
                ? Effect.void
                : writeFileStringAtomically({
                    filePath,
                    contents: JSON.stringify({ binding, sessionId: next ?? null }),
                  }).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                    Effect.tapError(() => Effect.logWarning("Could not save ACP probe session.")),
                    Effect.ignore,
                  ),
            ),
          ),
        ),
    };
  },
);
