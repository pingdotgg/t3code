// The desktop's DPoP proof key. Saved sign-ins are bound to it, so it is kept beside the
// connection catalog and protected the same way. Chromium can delete an origin's whole IndexedDB,
// which would leave the catalog holding sign-ins no key can use.
// oxlint-disable effecttsgo/node-builtin-import -- `node:crypto` keeps the private key in the main process.
import * as NodeCrypto from "node:crypto";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { DpopPublicJwk } from "@t3tools/shared/dpopCommon";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const KEY_FILE_NAME = "dpop-key.encrypted";
const REPLACED_SUFFIX = ".undecryptable";
const decodePublicJwk = Schema.decodeUnknownEffect(DpopPublicJwk);

export class DesktopDpopKeyStoreError extends Schema.TaggedError<DesktopDpopKeyStoreError>()(
  "DesktopDpopKeyStoreError",
  {
    operation: Schema.Literals(["load", "create", "sign"]),
    keyPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop DPoP key store failed to ${this.operation} the key at ${this.keyPath}.`;
  }
}

/** A locked keyring can come back, so this must not look like a missing key. */
export class DesktopDpopKeyLockedError extends Schema.TaggedError<DesktopDpopKeyLockedError>()(
  "DesktopDpopKeyLockedError",
  { keyPath: Schema.String },
) {
  override get message(): string {
    return `OS encryption is unavailable, so the desktop DPoP key at ${this.keyPath} cannot be read.`;
  }
}

export class DesktopDpopKeyMissingError extends Schema.TaggedError<DesktopDpopKeyMissingError>()(
  "DesktopDpopKeyMissingError",
  { keyPath: Schema.String },
) {
  override get message(): string {
    return `No desktop DPoP key is saved at ${this.keyPath}.`;
  }
}

interface LoadedKey {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicJwk: DpopPublicJwk;
}

export class DesktopDpopKeyStore extends Context.Service<
  DesktopDpopKeyStore,
  {
    /** None when no key is saved and `create` is false, or when the OS cannot protect a new one. */
    readonly publicJwk: (
      create: boolean,
    ) => Effect.Effect<
      Option.Option<DpopPublicJwk>,
      DesktopDpopKeyStoreError | DesktopDpopKeyLockedError
    >;
    /** The raw `r‖s` ES256 signature. */
    readonly sign: (
      input: Uint8Array,
    ) => Effect.Effect<
      Uint8Array,
      DesktopDpopKeyStoreError | DesktopDpopKeyLockedError | DesktopDpopKeyMissingError
    >;
  }
>()("@t3tools/desktop/app/DesktopDpopKeyStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const keyPath = path.join(environment.stateDir, KEY_FILE_NAME);
  const loaded = yield* Ref.make(Option.none<LoadedKey>());
  const lock = yield* Semaphore.make(1);

  const failed = (operation: DesktopDpopKeyStoreError["operation"]) => (cause: unknown) =>
    new DesktopDpopKeyStoreError({ operation, keyPath, cause });

  const parseKey = Effect.fn("desktop.dpopKeyStore.parseKey")(function* (pem: string) {
    const privateKey = yield* Effect.try({
      try: () => NodeCrypto.createPrivateKey(pem),
      catch: failed("load"),
    });
    const publicJwk = yield* decodePublicJwk(
      NodeCrypto.createPublicKey(privateKey).export({ format: "jwk" }),
    ).pipe(Effect.mapError(failed("load")));
    return { privateKey, publicJwk } satisfies LoadedKey;
  });

  const readFile = (filePath: string) =>
    fileSystem.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
    );

  /**
   * None when `contents` holds no key the current OS key can read. A wrong OS key can also decrypt
   * to garbage instead of failing, so contents that do not parse count the same.
   */
  const decryptKey = (contents: string) =>
    Effect.fromResult(Base64.decode(contents.trim())).pipe(
      Effect.flatMap(safeStorage.decryptString),
      Effect.flatMap(parseKey),
      Effect.option,
    );

  // Each key replaced below stays under its own name, so an OS key that comes back finds its key.
  const readReplacedKey = Effect.gen(function* () {
    const names = yield* fileSystem.readDirectory(environment.stateDir);
    for (const name of names) {
      if (!name.startsWith(`${KEY_FILE_NAME}.`) || !name.endsWith(REPLACED_SUFFIX)) continue;
      const contents = yield* readFile(path.join(environment.stateDir, name));
      if (Option.isNone(contents)) continue;
      const key = yield* decryptKey(contents.value);
      if (Option.isSome(key)) return key;
    }
    return Option.none<LoadedKey>();
  });

  const readKey = Effect.gen(function* () {
    const contents = yield* readFile(keyPath).pipe(Effect.mapError(failed("load")));
    if (Option.isNone(contents)) return Option.none<LoadedKey>();
    const available = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.mapError(failed("load")),
    );
    if (!available) return yield* new DesktopDpopKeyLockedError({ keyPath });
    const key = yield* decryptKey(contents.value);
    if (Option.isSome(key)) return key;
    // Chromium caches the OS key, so trying again cannot help: this launch has another OS key, or
    // the file is damaged. Linux can make a new OS key while the old one is only locked, which is
    // why `createKey` keeps the file it replaces.
    yield* Effect.logWarning("The desktop DPoP key can no longer be decrypted.", { keyPath });
    return yield* readReplacedKey.pipe(Effect.mapError(failed("load")));
  });

  const createKey = Effect.gen(function* () {
    const available = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.mapError(failed("create")),
    );
    if (!available) return Option.none<LoadedKey>();
    const pem = yield* Effect.try({
      try: () =>
        NodeCrypto.generateKeyPairSync("ec", {
          namedCurve: "P-256",
          privateKeyEncoding: { format: "pem", type: "pkcs8" },
          publicKeyEncoding: { format: "pem", type: "spki" },
        }).privateKey,
      catch: failed("create"),
    });
    const key = yield* parseKey(pem);
    const undecryptable = yield* readFile(keyPath).pipe(Effect.mapError(failed("create")));
    if (Option.isSome(undecryptable)) {
      const digest = NodeCrypto.createHash("sha256").update(undecryptable.value).digest("hex");
      yield* writeFileStringAtomically({
        filePath: `${keyPath}.${digest}${REPLACED_SUFFIX}`,
        contents: undecryptable.value,
      }).pipe(Effect.provideContext(context), Effect.mapError(failed("create")));
    }
    const encrypted = yield* safeStorage.encryptString(pem).pipe(Effect.mapError(failed("create")));
    // Used only once it is on disk: a sign-in must never be bound to a key a restart would lose.
    yield* writeFileStringAtomically({
      filePath: keyPath,
      contents: `${Base64.encode(encrypted)}\n`,
    }).pipe(Effect.provideContext(context), Effect.mapError(failed("create")));
    return Option.some(key);
  });

  const load = Effect.fn("desktop.dpopKeyStore.load")(function* (create: boolean) {
    const cached = yield* Ref.get(loaded);
    if (Option.isSome(cached)) return cached;
    const saved = yield* readKey;
    const key = Option.isNone(saved) && create ? yield* createKey : saved;
    yield* Ref.set(loaded, key);
    return key;
  }, lock.withPermits(1));

  return DesktopDpopKeyStore.of({
    publicJwk: Effect.fn("desktop.dpopKeyStore.publicJwk")(function* (create) {
      return Option.map(yield* load(create), (key) => key.publicJwk);
    }),
    sign: Effect.fn("desktop.dpopKeyStore.sign")(function* (input) {
      const key = yield* load(false);
      if (Option.isNone(key)) return yield* new DesktopDpopKeyMissingError({ keyPath });
      const { privateKey } = key.value;
      return yield* Effect.try({
        try: () =>
          new Uint8Array(
            NodeCrypto.sign("sha256", input, { key: privateKey, dsaEncoding: "ieee-p1363" }),
          ),
        catch: failed("sign"),
      });
    }),
  });
});

export const layer = Layer.effect(DesktopDpopKeyStore, make);
