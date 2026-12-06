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
import { isAcpSessionAccessDenied } from "@t3tools/provider-core/server/failure";
import { AcpRequestError, type AcpError } from "effect-acp/errors";

const decodeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      binding: Schema.String,
      agent: Schema.optionalKey(Schema.String),
      authenticated: Schema.Boolean,
      deniedSessions: Schema.optionalKey(Schema.Array(Schema.String)),
      recoveringSessions: Schema.optionalKey(Schema.Array(Schema.String)),
      sessionDirectories: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      recoveredSessionId: Schema.optionalKey(Schema.String),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const hash = Effect.fn("AcpRegistryAuthenticationState.hash")(function* (value: unknown) {
  const crypto = yield* Digest.Digest;
  const json = yield* encodeJson(value).pipe(Effect.orDie);
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(json))
    .pipe(Effect.orDie);
  return Hex.encode(digest);
});

export function guardSessionAccess(
  denied: Set<string>,
  save: (id: string, cwd?: string) => Effect.Effect<void>,
  revisions?: ReadonlyMap<string, number>,
) {
  return <A, R>(id: string | undefined, operation: Effect.Effect<A, AcpError, R>, cwd?: string) =>
    Effect.suspend(() => {
      if (id === undefined) return operation;
      const revision = revisions?.get(id);
      if (denied.has(id))
        return Effect.fail(
          new AcpRequestError({
            method: "session/load",
            code: -32000,
            errorMessage: "Session access denied.",
          }),
        );
      return operation.pipe(
        Effect.tapError((cause) =>
          Effect.suspend(() => {
            if (
              !isAcpSessionAccessDenied(cause) ||
              revision !== revisions?.get(id) ||
              denied.has(id)
            )
              return Effect.void;
            denied.add(id);
            return save(id, cwd);
          }),
        ),
      );
    });
}

export const makeAcpRegistryAuthenticationState = Effect.fn("makeAcpRegistryAuthenticationState")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
    readonly settings: AcpRegistrySettings;
    readonly environment: ProviderInstanceEnvironment;
    readonly processEnvironment: NodeJS.ProcessEnv;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(input.cacheDir, `acp-auth-${yield* hash(input.instanceId)}.json`);
    // Cosmetic settings and model discovery do not change the account binding.
    const binding = yield* hash({
      ...(input.settings.source === "local"
        ? { source: "local", commandArgs: input.settings.commandArgs }
        : {}),
      agentId: input.settings.agentId,
      commandPath: input.settings.commandPath,
      distribution: input.settings.distribution,
      authMethodId: input.settings.authMethodId,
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
    const agent = yield* hash([
      input.settings.source,
      input.settings.agentId,
      input.settings.commandPath,
      input.settings.source === "local" ? input.settings.commandArgs : [],
      input.settings.distribution,
    ]);
    const confirmed = yield* Ref.make(saved?.binding === binding && saved.authenticated);
    const denied = new Set(saved?.binding === binding ? saved.deniedSessions : []);
    const revisions = new Map<string, number>();
    let nextRevision = 0;
    const directories = new Map(
      Object.entries(saved?.agent === agent ? (saved.sessionDirectories ?? {}) : {}),
    );
    let recoveredSessionId = saved?.binding === binding ? saved.recoveredSessionId : undefined;
    const recovering = new Set(
      saved?.binding === binding || saved?.agent === agent
        ? (saved.recoveringSessions ?? saved.deniedSessions)
        : [],
    );
    let replacedRecoveringAgent =
      recovering.size === 0 && (saved?.recoveringSessions?.length ?? 0) > 0;
    const lock = yield* Semaphore.make(1);
    const persist = (authenticated: boolean) =>
      writeFileStringAtomically({
        filePath,
        contents: JSON.stringify({
          binding,
          agent,
          authenticated,
          deniedSessions: [...denied],
          recoveringSessions: [...recovering],
          sessionDirectories: Object.fromEntries(directories),
          recoveredSessionId,
        }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.tapError(() => Effect.logWarning("Could not save ACP sign-in confirmation.")),
        Effect.ignore,
      );
    if (saved && saved.binding !== binding) yield* persist(false);
    const save = lock.withPermit(Ref.get(confirmed).pipe(Effect.flatMap(persist)));
    const guard = guardSessionAccess(
      denied,
      (id, cwd) =>
        Effect.suspend(() => {
          recovering.add(id);
          if (cwd !== undefined) directories.set(id, cwd);
          return save;
        }),
      revisions,
    );
    return {
      get: Ref.get(confirmed),
      recoverySessionIds: Effect.sync(() => [...recovering]),
      sessionDirectory: (id: string, current?: string) => current ?? directories.get(id),
      recoveredSession: Effect.sync(() => recoveredSessionId),
      beginVerification: (id: string, cwd?: string) => {
        const revision = ++nextRevision;
        return (readable: boolean) =>
          lock.withPermit(
            Effect.gen(function* () {
              if ((revisions.get(id) ?? 0) > revision) return !denied.has(id);
              revisions.set(id, revision);
              if (cwd !== undefined) directories.set(id, cwd);
              if (readable) {
                denied.delete(id);
                recovering.delete(id);
                recoveredSessionId = id;
              } else {
                denied.add(id);
                recovering.add(id);
              }
              yield* persist(yield* Ref.get(confirmed));
              return readable;
            }),
          );
      },
      usePassiveStatusCheck: Effect.sync(() => {
        const passive = recovering.size > 0 || replacedRecoveringAgent;
        replacedRecoveringAgent = false;
        return passive;
      }),
      isSessionAccessDenied: (nativeThreadId: string) => denied.has(nativeThreadId),
      canSendToSession: <E>(id: string, verify: Effect.Effect<boolean, E>) =>
        Effect.suspend(() => {
          if (denied.has(id)) return Effect.succeed(false);
          return recovering.has(id) ? verify : Effect.succeed(true);
        }),
      guardSessionAccess: <A, R>(
        id: string | undefined,
        operation: Effect.Effect<A, AcpError, R>,
        cwd?: string,
      ) =>
        guard(id, operation, cwd).pipe(
          Effect.tap(() => {
            if (id === undefined || denied.has(id) || !recovering.delete(id)) return Effect.void;
            revisions.set(id, ++nextRevision);
            recoveredSessionId = id;
            if (cwd !== undefined) directories.set(id, cwd);
            return save;
          }),
        ),
      set: (authenticated: boolean) =>
        lock.withPermit(
          Effect.gen(function* () {
            yield* Ref.set(confirmed, authenticated);
            yield* persist(authenticated);
          }),
        ),
    };
  },
);
