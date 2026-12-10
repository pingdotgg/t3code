import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const EnvVarsRecord = Schema.Record(Schema.String, Schema.String);
const StoredEnvStateV2 = Schema.Struct({
  version: Schema.Literal(2),
  vars: EnvVarsRecord,
  cleared: Schema.Array(Schema.String),
});
const StoredEnvPayloadJson = Schema.fromJsonString(Schema.Union([StoredEnvStateV2, EnvVarsRecord]));
const StoredEnvStateV2Json = Schema.fromJsonString(StoredEnvStateV2);
const isStoredEnvStateV2 = Schema.is(StoredEnvStateV2);
const decodeStoredPayload = Schema.decodeUnknownEffect(StoredEnvPayloadJson);
const encodeStoredStateV2 = Schema.encodeEffect(StoredEnvStateV2Json);

const storeLocks = new WeakMap<
  typeof ProviderHost.ProviderHost.Service,
  Map<string, Semaphore.Semaphore>
>();

export interface AcpRegistryStoredEnvState {
  readonly vars: Readonly<Record<string, string>>;
  readonly cleared: ReadonlyArray<string>;
}

const EMPTY_STATE: AcpRegistryStoredEnvState = { vars: {}, cleared: [] };

interface AcpRegistryEnvCredentialStore {
  readonly read: Effect.Effect<Readonly<Record<string, string>>, ProviderSetupError>;
  readonly readState: Effect.Effect<AcpRegistryStoredEnvState, ProviderSetupError>;
  readonly hasStored: Effect.Effect<boolean, ProviderSetupError>;
  readonly mergeAndSave: (
    vars: Readonly<Record<string, string>>,
  ) => Effect.Effect<void, ProviderSetupError>;
  readonly clear: Effect.Effect<void, ProviderSetupError>;
}

function normalizeEnvName(name: string, windows: boolean): string {
  return windows ? name.toUpperCase() : name;
}

function mergeNormalizedRecord(
  records: ReadonlyArray<Readonly<Record<string, string>>>,
  windows: boolean,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const record of records) {
    for (const [name, value] of Object.entries(record)) {
      if (windows) {
        const upper = name.toUpperCase();
        for (const existing of Object.keys(next)) {
          if (existing.toUpperCase() === upper) delete next[existing];
        }
        next[upper] = value;
      } else {
        next[name] = value;
      }
    }
  }
  return next;
}

export function mergeAcpRegistryEnvVars(
  base: NodeJS.ProcessEnv,
  vars: Readonly<Record<string, string>>,
  windows: boolean,
  cleared?: ReadonlyArray<string>,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...base };
  if (cleared && cleared.length > 0) {
    for (const name of cleared) {
      if (windows) {
        const upper = name.toUpperCase();
        for (const existing of Object.keys(next)) {
          if (existing.toUpperCase() === upper) delete next[existing];
        }
      } else {
        delete next[name];
      }
    }
  }
  for (const [name, value] of Object.entries(vars)) {
    if (windows) {
      const upper = name.toUpperCase();
      for (const existing of Object.keys(next)) {
        if (existing.toUpperCase() === upper) delete next[existing];
      }
      next[upper] = value;
    } else {
      next[name] = value;
    }
  }
  return next;
}

export function readAcpRegistryEnvVar(
  env: NodeJS.ProcessEnv,
  name: string,
  windows: boolean,
): string | undefined {
  if (!windows) return env[name];
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast((key) => key.toUpperCase() === upper);
  return match === undefined ? undefined : env[match];
}

export const makeAcpRegistryEnvCredentialStore = Effect.fn("makeAcpRegistryEnvCredentialStore")(
  function* (instanceId: ProviderInstanceId) {
    const host = yield* ProviderHost.ProviderHost;
    const windows = (yield* HostProcess.Platform) === "win32";
    const store = yield* host.credentials("acp-registry-env", instanceId);
    const hostLocks = storeLocks.get(host) ?? new Map<string, Semaphore.Semaphore>();
    storeLocks.set(host, hostLocks);
    const lock = hostLocks.get(store.binding.key) ?? (yield* Semaphore.make(1));
    hostLocks.set(store.binding.key, lock);

    const readStateOrFail = store.get.pipe(
      Effect.flatMap((bytes) => {
        if (Option.isNone(bytes)) return Effect.succeed<AcpRegistryStoredEnvState>(EMPTY_STATE);
        return decodeStoredPayload(new TextDecoder().decode(bytes.value)).pipe(
          Effect.map((parsed): AcpRegistryStoredEnvState =>
            isStoredEnvStateV2(parsed)
              ? { vars: parsed.vars, cleared: parsed.cleared }
              : { vars: parsed, cleared: [] },
          ),
        );
      }),
    );

    const readState: Effect.Effect<AcpRegistryStoredEnvState, ProviderSetupError> =
      readStateOrFail.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "read",
              detail: "Could not read saved credentials. Try again.",
              cause,
            }),
        ),
      );

    const read: Effect.Effect<
      Readonly<Record<string, string>>,
      ProviderSetupError
    > = readState.pipe(Effect.map((state) => state.vars));

    const hasStored: Effect.Effect<boolean, ProviderSetupError> = read.pipe(
      Effect.map((vars) => Object.keys(vars).length > 0),
    );

    const writeState = Effect.fn("AcpRegistryEnvCredentialStore.writeState")(function* (
      state: AcpRegistryStoredEnvState,
      operation: "save" | "logout",
      encodeDetail: string,
      saveDetail: string,
    ) {
      const encoded = yield* encodeStoredStateV2({
        version: 2,
        vars: { ...state.vars },
        cleared: [...state.cleared],
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation,
              detail: encodeDetail,
              cause,
            }),
        ),
      );
      yield* store.set(new TextEncoder().encode(encoded)).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation,
              detail: saveDetail,
              cause,
            }),
        ),
      );
    });

    const mergeAndSave = Effect.fn("AcpRegistryEnvCredentialStore.mergeAndSave")(function* (
      vars: Readonly<Record<string, string>>,
    ) {
      yield* lock.withPermit(
        Effect.gen(function* () {
          const existing = yield* readStateOrFail.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "save",
                  detail: "Could not read existing saved credentials. Try again.",
                  cause,
                }),
            ),
          );
          const merged = mergeNormalizedRecord([existing.vars, vars], windows);
          const savedNames = new Set(
            Object.keys(merged).map((name) => normalizeEnvName(name, windows)),
          );
          const nextCleared = existing.cleared.filter(
            (name) => !savedNames.has(normalizeEnvName(name, windows)),
          );
          yield* writeState(
            { vars: merged, cleared: nextCleared },
            "save",
            "Could not encode the entered credentials. Try again.",
            "Could not save the entered credentials. Try again.",
          );
        }),
      );
    });

    const clear = lock.withPermit(
      Effect.gen(function* () {
        const existing = yield* readStateOrFail.pipe(Effect.result);
        if (existing._tag === "Failure") {
          yield* store.remove.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "logout",
                  detail: "Could not clear the saved credentials. Try again.",
                  cause,
                }),
            ),
          );
          return;
        }
        const clearedSet = new Set<string>();
        for (const name of existing.success.cleared) {
          clearedSet.add(normalizeEnvName(name, windows));
        }
        for (const name of Object.keys(existing.success.vars)) {
          clearedSet.add(normalizeEnvName(name, windows));
        }
        if (clearedSet.size === 0) {
          yield* store.remove.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSetupError({
                  instanceId,
                  operation: "logout",
                  detail: "Could not clear the saved credentials. Try again.",
                  cause,
                }),
            ),
          );
          return;
        }
        yield* writeState(
          { vars: {}, cleared: [...clearedSet] },
          "logout",
          "Could not clear the saved credentials. Try again.",
          "Could not clear the saved credentials. Try again.",
        );
      }),
    );

    return {
      read,
      readState,
      hasStored,
      mergeAndSave,
      clear,
    } satisfies AcpRegistryEnvCredentialStore;
  },
);
