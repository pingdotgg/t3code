// Keeps the DPoP proof key beside the connection catalog and protected the same way. Saved
// sign-ins are bound to that key, and Chromium can delete the renderer's IndexedDB copy while the
// catalog survives. The renderer signs with its own copy and asks here only when it has none.
// oxlint-disable effecttsgo/node-builtin-import -- `node:crypto` generates the P-256 key.
import * as NodeCrypto from "node:crypto";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { DpopPrivateJwk } from "@t3tools/shared/dpopCommon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const DpopPrivateJwkJson = Schema.fromJsonString(DpopPrivateJwk);
const decodeKey = Schema.decodeEffect(DpopPrivateJwkJson);
const encodeKey = Schema.encodeEffect(DpopPrivateJwkJson);
const decodeGeneratedKey = Schema.decodeUnknownEffect(DpopPrivateJwk);

export class DesktopDpopKeyStoreError extends Schema.TaggedError<DesktopDpopKeyStoreError>()(
  "DesktopDpopKeyStoreError",
  {
    operation: Schema.Literals(["read", "create"]),
    keyPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop DPoP key store failed to ${this.operation} the key at ${this.keyPath}.`;
  }
}

/** The saved key cannot be read while OS encryption is unavailable, and must not be replaced. */
export class DesktopDpopKeyLockedError extends Schema.TaggedError<DesktopDpopKeyLockedError>()(
  "DesktopDpopKeyLockedError",
  { keyPath: Schema.String },
) {
  override get message(): string {
    return `OS encryption is unavailable, so the desktop DPoP key at ${this.keyPath} cannot be read.`;
  }
}

export class DesktopDpopKeyStore extends Context.Service<
  DesktopDpopKeyStore,
  {
    /** The saved key, or a new one once it is on disk. None when the OS cannot protect a new key. */
    readonly loadOrCreate: Effect.Effect<
      Option.Option<DpopPrivateJwk>,
      DesktopDpopKeyStoreError | DesktopDpopKeyLockedError
    >;
  }
>()("@t3tools/desktop/app/DesktopDpopKeyStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const keyPath = (yield* Path.Path).join(environment.stateDir, "dpop-key.encrypted");
  const lock = yield* Semaphore.make(1);
  const failed = (operation: DesktopDpopKeyStoreError["operation"]) => (cause: unknown) =>
    new DesktopDpopKeyStoreError({ operation, keyPath, cause });

  const create = Effect.gen(function* () {
    const key = yield* Effect.sync(() =>
      NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
        format: "jwk",
      }),
    ).pipe(Effect.flatMap(decodeGeneratedKey));
    const encrypted = yield* encodeKey(key).pipe(Effect.flatMap(safeStorage.encryptString));
    // Returned only once it is on disk: a sign-in must never be bound to a key a restart loses.
    yield* writeFileStringAtomically({
      filePath: keyPath,
      contents: `${Base64.encode(encrypted)}\n`,
    }).pipe(Effect.provideContext(context));
    return key;
  }).pipe(Effect.mapError(failed("create")));

  const loadOrCreate = Effect.gen(function* () {
    const saved = yield* fileSystem.readFileString(keyPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError(failed("read")),
    );
    const available = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.mapError(failed("read")),
    );
    if (Option.isNone(saved)) return available ? Option.some(yield* create) : Option.none();
    if (!available) return yield* new DesktopDpopKeyLockedError({ keyPath });
    const key = yield* Effect.fromResult(Base64.decode(saved.value.trim())).pipe(
      Effect.flatMap(safeStorage.decryptString),
      Effect.flatMap(decodeKey),
      Effect.option,
    );
    if (Option.isSome(key)) return key;
    // The OS key changed, which orphans the catalog's sign-ins too. Like the catalog, keep what
    // could not be read before replacing it.
    yield* fileSystem
      .copyFile(keyPath, `${keyPath}.undecryptable`)
      .pipe(Effect.mapError(failed("create")));
    yield* Effect.logWarning(
      "The desktop DPoP key can no longer be decrypted; creating a new one.",
      {
        keyPath,
      },
    );
    return Option.some(yield* create);
  }).pipe(lock.withPermits(1), Effect.withSpan("desktop.dpopKeyStore.loadOrCreate"));

  return DesktopDpopKeyStore.of({ loadOrCreate });
});

export const layer = Layer.effect(DesktopDpopKeyStore, make);
