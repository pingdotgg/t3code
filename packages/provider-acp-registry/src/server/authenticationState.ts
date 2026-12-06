import type { ProviderInstanceEnvironment, ProviderInstanceId } from "@t3tools/contracts";
import { PROVIDER_SESSION_ACCESS_DENIED_CODE } from "@t3tools/contracts";
import type { AcpRegistrySettings } from "../settings.ts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isAcpSessionAccessDenied } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AcpRequestError, type AcpError } from "effect-acp/errors";

const decodeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      binding: Schema.String,
      agent: Schema.optionalKey(Schema.String),
      authenticated: Schema.Boolean,
      deniedSessions: Schema.optionalKey(Schema.Array(Schema.String)),
      recoveringSessions: Schema.optionalKey(Schema.Array(Schema.String)),
      missingRecoverySessions: Schema.optionalKey(Schema.Array(Schema.String)),
      sessionDirectories: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      recoveredSessionId: Schema.optionalKey(Schema.String),
      removedDiscoverySession: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const cacheWriters = new Map<string, { lock: Semaphore.Semaphore; owner: symbol }>();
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
  startCheck?: (
    id: string,
    cwd?: string,
    track?: boolean,
  ) => Effect.Effect<(readable: boolean) => Effect.Effect<unknown>, never, Scope.Scope>,
) {
  return Effect.fn("AcpRegistryAuthenticationState.guardSessionAccess")(
    function* <A, R>(
      id: string | undefined,
      operation: Effect.Effect<A, AcpError, R>,
      cwd?: string,
      track?: boolean,
    ) {
      if (id === undefined) return yield* operation;
      if (denied.has(id))
        return yield* new AcpRequestError({
          method: "session/load",
          code: -32000,
          errorMessage: "Session access denied.",
        });
      const record = startCheck ? yield* startCheck(id, cwd, track) : undefined;
      return yield* operation.pipe(
        Effect.tap(() => record?.(true) ?? Effect.void),
        Effect.tapError((cause) =>
          !isAcpSessionAccessDenied(cause)
            ? Effect.void
            : (record?.(false) ?? Effect.sync(() => denied.add(id))),
        ),
      );
    },
    (effect) =>
      effect.pipe(
        Effect.mapError((error) =>
          error._tag === "AcpRequestError" && isAcpSessionAccessDenied(error)
            ? Object.assign(new AcpRequestError(error), {
                providerFailureCode: PROVIDER_SESSION_ACCESS_DENIED_CODE,
              })
            : error,
        ),
        Effect.scoped,
      ),
  );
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
    const owner = Symbol();
    const writer = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const current = cacheWriters.get(filePath) ?? { lock: Semaphore.makeUnsafe(1), owner };
        current.owner = owner;
        cacheWriters.set(filePath, current);
        return current;
      }),
      (current) =>
        current.lock.withPermit(
          Effect.sync(() => {
            if (current.owner === owner) cacheWriters.delete(filePath);
          }),
        ),
    );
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
    const saved = yield* writer.lock.withPermit(
      fs.readFileString(filePath).pipe(
        Effect.flatMap(decodeState),
        Effect.orElseSucceed(() => undefined),
      ),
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
    const missing = new Set(saved?.agent === agent ? saved.missingRecoverySessions : []);
    const revisions = new Map<
      string,
      { active: number; next: number; revision: number; readable: boolean }
    >();
    const directories = new Map(
      Object.entries(saved?.agent === agent ? (saved.sessionDirectories ?? {}) : {}),
    );
    let recoveredSessionId = saved?.binding === binding ? saved.recoveredSessionId : undefined;
    let removedDiscoverySession =
      saved?.binding === binding && saved.removedDiscoverySession === true;
    const recovering = new Set(
      saved?.binding === binding || saved?.agent === agent
        ? (saved.recoveringSessions ?? saved.deniedSessions)
        : [],
    );
    let replacedRecoveringAgent =
      recovering.size === 0 && (saved?.recoveringSessions?.length ?? 0) > 0;
    for (const id of directories.keys()) {
      if (id !== recoveredSessionId && !recovering.has(id)) directories.delete(id);
    }
    const lock = yield* Semaphore.make(1);
    const persist = (authenticated: boolean) =>
      writer.lock.withPermit(
        Effect.gen(function* () {
          if (cacheWriters.get(filePath)?.owner !== owner) return;
          yield* writeFileStringAtomically({
            filePath,
            contents: yield* encodeJson({
              binding,
              agent,
              authenticated,
              deniedSessions: [...denied],
              recoveringSessions: [...recovering],
              missingRecoverySessions: [...missing],
              sessionDirectories: Object.fromEntries(directories),
              recoveredSessionId,
              removedDiscoverySession,
            }).pipe(Effect.orDie),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.tapError(() => Effect.logWarning("Could not save ACP sign-in confirmation.")),
            Effect.ignore,
          );
        }),
      );
    if (saved && saved.binding !== binding) yield* persist(false);
    const beginVerification = Effect.fn("AcpRegistryAuthenticationState.beginVerification")(
      function* (id: string, cwd?: string, track = true) {
        const state = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const state = revisions.get(id) ?? { active: 0, next: 0, revision: 0, readable: false };
            state.active++;
            revisions.set(id, state);
            return state;
          }),
          (state) =>
            Effect.sync(() => {
              if (--state.active === 0) revisions.delete(id);
            }),
        );
        const revision = ++state.next;
        return (readable: boolean | "missing" | "deleted") =>
          lock.withPermit(
            Effect.gen(function* () {
              if (state.revision > revision) return state.readable;
              state.revision = revision;
              state.readable = readable === true;
              if (
                readable === true &&
                !recovering.has(id) &&
                !missing.has(id) &&
                (!track ||
                  (recoveredSessionId === id && (cwd === undefined || cwd === directories.get(id))))
              )
                return true;
              if (cwd !== undefined) directories.set(id, cwd);
              if (readable === "missing" || readable === "deleted") {
                const wasRecovering = recovering.delete(id);
                if (readable === "deleted") missing.delete(id);
                else if (wasRecovering) missing.add(id);
                if (recoveredSessionId === id) {
                  recoveredSessionId = undefined;
                  removedDiscoverySession = true;
                }
                if (!recoveredSessionId && wasRecovering) removedDiscoverySession = true;
                denied.delete(id);
                directories.delete(id);
              } else if (readable) {
                missing.delete(id);
                denied.delete(id);
                recovering.delete(id);
                if (
                  recoveredSessionId &&
                  recoveredSessionId !== id &&
                  !recovering.has(recoveredSessionId)
                )
                  directories.delete(recoveredSessionId);
                recoveredSessionId = id;
                removedDiscoverySession = false;
              } else {
                denied.add(id);
                recovering.add(id);
              }
              yield* persist(yield* Ref.get(confirmed));
              return readable === true;
            }),
          );
      },
    );
    const needsSessionVerification = (id: string) => recovering.has(id) || missing.has(id);
    return {
      get: Ref.get(confirmed),
      recoverySessionIds: Effect.sync(() => [...recovering]),
      sessionDirectory: (id: string, current?: string) => current ?? directories.get(id),
      recoveredSession: Effect.sync(() => recoveredSessionId),
      forgetSession: (id: string) =>
        beginVerification(id).pipe(
          Effect.flatMap((record) => record("deleted")),
          Effect.scoped,
        ),
      beginVerification,
      usePassiveStatusCheck: Effect.sync(() => {
        const passive = recovering.size > 0 || replacedRecoveringAgent || removedDiscoverySession;
        replacedRecoveringAgent = false;
        return passive;
      }),
      isSessionAccessDenied: (nativeThreadId: string) => denied.has(nativeThreadId),
      canSendToSession: (id: string) => !denied.has(id) && !needsSessionVerification(id),
      guardSessionAccess: guardSessionAccess(denied, (id, cwd, track) =>
        beginVerification(id, cwd, track === true),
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
