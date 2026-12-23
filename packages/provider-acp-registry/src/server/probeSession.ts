import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import type { AcpRegistrySettings } from "../settings.ts";
import type { AcpRegistryProbeSession, AcpRegistryProbeSessionStore } from "./probe.ts";

const decodeStored = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      binding: Schema.String,
      sessionId: Schema.String,
      agentVersion: Schema.NullOr(Schema.String),
      modelId: Schema.NullOr(Schema.String),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const hash = Effect.fn("AcpRegistryProbeSessionStore.hash")(function* (value: unknown) {
  const crypto = yield* Digest.Digest;
  const json = yield* encodeJson(value).pipe(Effect.orDie);
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(json))
    .pipe(Effect.orDie);
  return Hex.encode(digest);
});

/** Keeps the probe's session across restarts, for the launch and directory it was opened in. */
export const makeAcpRegistryProbeSessionStore = Effect.fn("makeAcpRegistryProbeSessionStore")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
    readonly settings: AcpRegistrySettings;
    readonly cwd: string;
  }): Effect.fn.Return<
    AcpRegistryProbeSessionStore,
    never,
    Digest.Digest | FileSystem.FileSystem | Path.Path
  > {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(
      input.cacheDir,
      `acp-probe-session-${yield* hash(input.instanceId)}.json`,
    );
    const binding = yield* hash({
      source: input.settings.source,
      agentId: input.settings.agentId,
      commandPath: input.settings.commandPath,
      commandArgs: input.settings.commandArgs,
      distribution: input.settings.distribution,
      cwd: input.cwd,
    });
    return {
      get: fs.readFileString(filePath).pipe(
        Effect.flatMap(decodeStored),
        Effect.map(({ binding: savedBinding, ...session }) =>
          savedBinding === binding ? session : undefined,
        ),
        Effect.orElseSucceed(() => undefined),
      ),
      set: (session: AcpRegistryProbeSession | undefined) =>
        (session === undefined
          ? fs.remove(filePath, { force: true })
          : writeFileStringAtomically({
              filePath,
              contents: JSON.stringify({ binding, ...session }),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            )
        ).pipe(
          Effect.tapError(() => Effect.logWarning("Could not save the ACP probe session.")),
          Effect.ignore,
        ),
    };
  },
);
