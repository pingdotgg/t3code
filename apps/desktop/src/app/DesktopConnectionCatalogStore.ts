// @effect-diagnostics nodeBuiltinImport:off - `node:crypto` names the backup of an undecryptable catalog by its content.
import * as NodeCrypto from "node:crypto";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  ConnectionCatalogDocument as RuntimeConnectionCatalogDocument,
  type ConnectionCatalogDocument as RuntimeConnectionCatalogDocumentType,
} from "@t3tools/client-runtime/platform";
import type { PersistedSavedEnvironmentRecord } from "@t3tools/contracts";
import { writeFileBytesAtomically } from "@t3tools/shared/atomicWrite";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopSavedEnvironments from "../settings/DesktopSavedEnvironments.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const EncryptedConnectionCatalogDocument = Schema.Struct({
  version: Schema.Literal(1),
  encryptedCatalog: Schema.String,
});
type EncryptedConnectionCatalogDocument = typeof EncryptedConnectionCatalogDocument.Type;

const EncryptedConnectionCatalogDocumentJson = fromLenientJson(EncryptedConnectionCatalogDocument);
const decodeCatalogJson = Schema.decodeEffect(fromLenientJson(Schema.Unknown));
const decodeEncryptedConnectionCatalogDocument = Schema.decodeUnknownEffect(
  EncryptedConnectionCatalogDocument,
);
const encodeEncryptedConnectionCatalogDocumentJson = Schema.encodeEffect(
  EncryptedConnectionCatalogDocumentJson,
);
const RuntimeConnectionCatalogDocumentJson = Schema.fromJsonString(
  RuntimeConnectionCatalogDocument,
);
const encodeRuntimeConnectionCatalogDocumentJson = Schema.encodeEffect(
  RuntimeConnectionCatalogDocumentJson,
);
const decodeRuntimeConnectionCatalogDocumentJson = Schema.decodeEffect(
  RuntimeConnectionCatalogDocumentJson,
);

const DesktopConnectionCatalogStoreWriteOperation = Schema.Literals([
  "create-temporary-file-name",
  "encode-document",
  "create-directory",
  "write-temporary-file",
  "replace-catalog-file",
  "preserve-corrupt-catalog",
  "preserve-undecryptable-catalog",
  "keep-unreadable-catalog",
]);

const DesktopConnectionCatalogStoreMigrationOperation = Schema.Literals([
  "read-legacy-registry",
  "read-legacy-secret",
  "encode-catalog",
  "persist-catalog",
]);

const DesktopConnectionCatalogStoreProtectionOperation = Schema.Literals([
  "check-encryption-availability",
  "encrypt-catalog",
]);

export class DesktopConnectionCatalogStoreWriteError extends Schema.TaggedError<DesktopConnectionCatalogStoreWriteError>()(
  "DesktopConnectionCatalogStoreWriteError",
  {
    operation: DesktopConnectionCatalogStoreWriteOperation,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop connection catalog write failed during ${this.operation} at ${this.path}.`;
  }
}

export class DesktopConnectionCatalogStoreDecodeError extends Schema.TaggedError<DesktopConnectionCatalogStoreDecodeError>()(
  "DesktopConnectionCatalogStoreDecodeError",
  {
    resource: Schema.Literal("encryptedCatalog"),
    catalogPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource} for the desktop connection catalog at ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStoreReadError extends Schema.TaggedError<DesktopConnectionCatalogStoreReadError>()(
  "DesktopConnectionCatalogStoreReadError",
  {
    catalogPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read the desktop connection catalog at ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStoreDocumentDecodeError extends Schema.TaggedError<DesktopConnectionCatalogStoreDocumentDecodeError>()(
  "DesktopConnectionCatalogStoreDocumentDecodeError",
  {
    catalogPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to decode the desktop connection catalog document at ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStoreMigrationError extends Schema.TaggedError<DesktopConnectionCatalogStoreMigrationError>()(
  "DesktopConnectionCatalogStoreMigrationError",
  {
    operation: DesktopConnectionCatalogStoreMigrationOperation,
    catalogPath: Schema.String,
    environmentId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const environment =
      this.environmentId === undefined ? "" : ` for environment ${this.environmentId}`;
    return `Legacy desktop saved-environment migration failed during ${this.operation}${environment} into ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStoreProtectionError extends Schema.TaggedError<DesktopConnectionCatalogStoreProtectionError>()(
  "DesktopConnectionCatalogStoreProtectionError",
  {
    operation: DesktopConnectionCatalogStoreProtectionOperation,
    catalogPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop connection catalog protection failed during ${this.operation} at ${this.catalogPath}.`;
  }
}

export class DesktopConnectionCatalogStore extends Context.Service<
  DesktopConnectionCatalogStore,
  {
    readonly get: Effect.Effect<
      Option.Option<string>,
      | DesktopConnectionCatalogStoreReadError
      | DesktopConnectionCatalogStoreDocumentDecodeError
      | DesktopConnectionCatalogStoreDecodeError
      | DesktopConnectionCatalogStoreMigrationError
      | DesktopConnectionCatalogStoreProtectionError
      | DesktopConnectionCatalogStoreWriteError
    >;
    readonly set: (
      catalog: string,
    ) => Effect.Effect<
      boolean,
      DesktopConnectionCatalogStoreWriteError | DesktopConnectionCatalogStoreProtectionError
    >;
  }
>()("@t3tools/desktop/app/DesktopConnectionCatalogStore") {}

function decodeSecretBytes(
  catalogPath: string,
  encoded: string,
): Effect.Effect<Uint8Array, DesktopConnectionCatalogStoreDecodeError> {
  return Effect.fromResult(Base64.decode(encoded)).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopConnectionCatalogStoreDecodeError({
          resource: "encryptedCatalog",
          catalogPath,
          cause,
        }),
    ),
  );
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

const parseCatalogJson = (catalogPath: string, bytes: Uint8Array) =>
  Effect.try({
    try: () => utf8Decoder.decode(bytes),
    catch: (cause) => new DesktopConnectionCatalogStoreDocumentDecodeError({ catalogPath, cause }),
  }).pipe(
    Effect.flatMap((raw) =>
      decodeCatalogJson(raw).pipe(
        Effect.mapError(
          (cause) => new DesktopConnectionCatalogStoreDocumentDecodeError({ catalogPath, cause }),
        ),
      ),
    ),
  );

function connectionId(prefix: "bearer" | "ssh", environmentId: string): string {
  return `${prefix}:${environmentId}`;
}

const migrateSavedEnvironmentRecords = Effect.fn(
  "desktop.connectionCatalogStore.migrateSavedEnvironmentRecords",
)(function* (
  records: readonly PersistedSavedEnvironmentRecord[],
  savedEnvironments: DesktopSavedEnvironments.DesktopSavedEnvironments["Service"],
  catalogPath: string,
): Effect.fn.Return<
  RuntimeConnectionCatalogDocumentType,
  DesktopConnectionCatalogStoreMigrationError
> {
  const targets: Array<RuntimeConnectionCatalogDocumentType["targets"][number]> = [];
  const profiles: Array<RuntimeConnectionCatalogDocumentType["profiles"][number]> = [];
  const credentials: Array<RuntimeConnectionCatalogDocumentType["credentials"][number]> = [];

  for (const record of records) {
    if (record.relayManaged !== undefined) {
      targets.push(
        new RelayConnectionTarget({
          environmentId: record.environmentId,
          label: record.label,
        }),
      );
      continue;
    }

    if (record.desktopSsh !== undefined) {
      const id = connectionId("ssh", record.environmentId);
      targets.push(
        new SshConnectionTarget({
          environmentId: record.environmentId,
          label: record.label,
          connectionId: id,
        }),
      );
      profiles.push(
        new SshConnectionProfile({
          connectionId: id,
          environmentId: record.environmentId,
          label: record.label,
          target: record.desktopSsh,
        }),
      );
      continue;
    }

    const id = connectionId("bearer", record.environmentId);
    targets.push(
      new BearerConnectionTarget({
        environmentId: record.environmentId,
        label: record.label,
        connectionId: id,
      }),
    );
    profiles.push(
      new BearerConnectionProfile({
        connectionId: id,
        environmentId: record.environmentId,
        label: record.label,
        httpBaseUrl: record.httpBaseUrl,
        wsBaseUrl: record.wsBaseUrl,
      }),
    );
    const token = yield* savedEnvironments.getSecret(record.environmentId).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreMigrationError({
            operation: "read-legacy-secret",
            catalogPath,
            environmentId: record.environmentId,
            cause,
          }),
      ),
    );
    if (Option.isSome(token)) {
      credentials.push({
        connectionId: id,
        credential: new BearerConnectionCredential({ token: token.value }),
      });
    }
  }

  return {
    schemaVersion: 1,
    targets,
    profiles,
    credentials,
    remoteDpopTokens: [],
    disabledEnvironmentIds: [],
    pinnedEnvironmentIds: [],
  };
});

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const savedEnvironments = yield* DesktopSavedEnvironments.DesktopSavedEnvironments;
  const preserveLock = yield* Semaphore.make(1);
  const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
  const encryptionAvailable = safeStorage.isEncryptionAvailable.pipe(
    Effect.mapError(
      (cause) =>
        new DesktopConnectionCatalogStoreProtectionError({
          operation: "check-encryption-availability",
          catalogPath,
          cause,
        }),
    ),
  );

  const writeDocument = Effect.fn("desktop.connectionCatalogStore.writeDocument")(function* (
    targetPath: string,
    contents: Uint8Array,
    operation:
      | "replace-catalog-file"
      | "preserve-corrupt-catalog"
      | "preserve-undecryptable-catalog",
  ) {
    yield* writeFileBytesAtomically({
      filePath: targetPath,
      contents,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreWriteError({
            operation,
            path: targetPath,
            cause,
          }),
      ),
    );
  });

  // An unreadable catalog may still hold another build's saved environments and credentials.
  const keepUnreadableCatalogFile = Effect.gen(function* () {
    const keptPath = `${catalogPath}.unreadable-${yield* Clock.currentTimeMillis}`;
    yield* fileSystem.copyFile(catalogPath, keptPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreWriteError({
            operation: "keep-unreadable-catalog",
            path: keptPath,
            cause,
          }),
      ),
    );
    yield* Effect.logWarning("Kept an unreadable connection catalog before replacing it.", {
      keptPath,
    });
  });

  const writeCatalog = Effect.fn("desktop.connectionCatalogStore.writeCatalog")(function* (
    catalog: string,
  ) {
    const encryptedCatalog = Base64.encode(
      yield* safeStorage.encryptString(catalog).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopConnectionCatalogStoreProtectionError({
              operation: "encrypt-catalog",
              catalogPath,
              cause,
            }),
        ),
      ),
    );
    const encoded = yield* encodeEncryptedConnectionCatalogDocumentJson({
      version: 1,
      encryptedCatalog,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreWriteError({
            operation: "encode-document",
            path: catalogPath,
            cause,
          }),
      ),
    );
    yield* writeDocument(catalogPath, textEncoder.encode(`${encoded}\n`), "replace-catalog-file");
  });

  const preserveCatalogBackup = Effect.fn("desktop.connectionCatalogStore.preserveCatalogBackup")(
    function* (input: {
      readonly backupPath: string;
      readonly contents: Uint8Array;
      readonly operation: "preserve-corrupt-catalog" | "preserve-undecryptable-catalog";
      readonly warningMessage: string;
      readonly warningAnnotations: Record<string, string>;
    }) {
      yield* preserveLock.withPermits(1)(
        Effect.gen(function* () {
          const alreadyPreserved = yield* fileSystem.stat(input.backupPath).pipe(
            Effect.map((info) => info.type === "File"),
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound",
              () => Effect.succeed(false),
            ),
            Effect.mapError(
              (cause) =>
                new DesktopConnectionCatalogStoreWriteError({
                  operation: input.operation,
                  path: input.backupPath,
                  cause,
                }),
            ),
          );
          if (alreadyPreserved) {
            return;
          }
          // Back up the snapshot we read, not `catalogPath`: a concurrent `set` may have replaced it.
          yield* writeDocument(input.backupPath, input.contents, input.operation);
          yield* Effect.logWarning(input.warningMessage, input.warningAnnotations);
        }),
      );
    },
  );

  // Keep corrupt bytes in a content-derived backup and leave `catalogPath` in place until the next
  // save replaces it, so repeated reads stay idempotent and never resurrect legacy environments.
  const preserveCorruptCatalog = Effect.fn("desktop.connectionCatalogStore.preserveCorruptCatalog")(
    function* (contents: Uint8Array) {
      const digest = NodeCrypto.createHash("sha256").update(contents).digest("hex");
      const backupPath = `${catalogPath}.${digest}.corrupt`;
      yield* preserveCatalogBackup({
        backupPath,
        contents,
        operation: "preserve-corrupt-catalog",
        warningMessage:
          "The desktop connection catalog is corrupt and could not be parsed; starting a new one.",
        warningAnnotations: { catalogPath, backupPath },
      });
    },
  );

  // Electron regenerates its key when the OS keyring entry is lost, orphaning the catalog for
  // good. Read it as empty so the user can reconnect, but keep a copy first: the catalog stays
  // in place until the next save replaces it, and the content-derived name keeps repeated and
  // concurrent reads to one backup.
  const preserveUndecryptableCatalog = Effect.fn(
    "desktop.connectionCatalogStore.preserveUndecryptableCatalog",
  )(function* (
    contents: Uint8Array,
    encryptedCatalog: Uint8Array,
    decryptError: ElectronSafeStorage.ElectronSafeStorageDecryptError,
  ) {
    const digest = NodeCrypto.createHash("sha256").update(encryptedCatalog).digest("hex");
    const backupPath = `${catalogPath}.${digest}.undecryptable`;
    yield* preserveCatalogBackup({
      backupPath,
      contents,
      operation: "preserve-undecryptable-catalog",
      warningMessage:
        "The desktop connection catalog can no longer be decrypted; starting a new one.",
      warningAnnotations: { catalogPath, backupPath, reason: decryptError._tag },
    });
  });

  const readCatalogBytes = fileSystem.readFile(catalogPath).pipe(
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed<Uint8Array | null>(null)
        : Effect.fail(
            new DesktopConnectionCatalogStoreReadError({
              catalogPath,
              cause: error,
            }),
          ),
    ),
  );

  const readOrPreserveDocument = Effect.fn("desktop.connectionCatalogStore.readOrPreserveDocument")(
    function* (): Effect.fn.Return<
      | { readonly _tag: "Missing" }
      | { readonly _tag: "Corrupt" }
      | {
          readonly _tag: "Document";
          readonly document: EncryptedConnectionCatalogDocument;
          readonly raw: Uint8Array;
        },
      | DesktopConnectionCatalogStoreReadError
      | DesktopConnectionCatalogStoreDocumentDecodeError
      | DesktopConnectionCatalogStoreWriteError
    > {
      const initialBytes = yield* readCatalogBytes;
      if (initialBytes === null) {
        return { _tag: "Missing" };
      }

      let raw = initialBytes;
      let parsed = yield* Effect.result(parseCatalogJson(catalogPath, raw));
      if (Result.isFailure(parsed)) {
        yield* preserveCorruptCatalog(raw);
        const currentBytes = yield* readCatalogBytes;
        if (currentBytes === null || bytesEqual(currentBytes, raw)) {
          return { _tag: "Corrupt" };
        }
        // A concurrent `set` replaced `catalogPath` while backing up; prefer the newer save.
        raw = currentBytes;
        parsed = yield* Effect.result(parseCatalogJson(catalogPath, raw));
        if (Result.isFailure(parsed)) {
          yield* preserveCorruptCatalog(raw);
          return { _tag: "Corrupt" };
        }
      }

      const document = yield* decodeEncryptedConnectionCatalogDocument(parsed.success).pipe(
        Effect.mapError(
          (cause) =>
            new DesktopConnectionCatalogStoreDocumentDecodeError({
              catalogPath,
              cause,
            }),
        ),
      );
      return { _tag: "Document", document, raw };
    },
  );

  const decryptDocument = Effect.fn("desktop.connectionCatalogStore.decryptDocument")(
    function* (snapshot: {
      readonly document: EncryptedConnectionCatalogDocument;
      readonly raw: Uint8Array;
    }) {
      const encryptedCatalog = yield* decodeSecretBytes(
        catalogPath,
        snapshot.document.encryptedCatalog,
      );
      return yield* safeStorage.decryptString(encryptedCatalog).pipe(
        Effect.asSome,
        Effect.catchTags({
          ElectronSafeStorageDecryptError: (error) =>
            preserveUndecryptableCatalog(snapshot.raw, encryptedCatalog, error).pipe(
              Effect.as(Option.none<string>()),
            ),
        }),
      );
    },
  );

  const keepUnreadableCatalog = readOrPreserveDocument().pipe(
    Effect.flatMap((loaded) =>
      loaded._tag === "Document" ? decryptDocument(loaded) : Effect.succeedNone,
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (catalog) =>
          decodeRuntimeConnectionCatalogDocumentJson(catalog).pipe(Effect.asVoid),
      }),
    ),
    Effect.catchTags({
      DesktopConnectionCatalogStoreReadError: () => keepUnreadableCatalogFile,
      DesktopConnectionCatalogStoreDocumentDecodeError: () => keepUnreadableCatalogFile,
      DesktopConnectionCatalogStoreDecodeError: () => keepUnreadableCatalogFile,
      SchemaError: () => keepUnreadableCatalogFile,
    }),
  );

  const migrateLegacyCatalog = Effect.gen(function* () {
    if (!(yield* encryptionAvailable)) {
      return Option.none<string>();
    }
    const records = yield* savedEnvironments.getRegistry.pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreMigrationError({
            operation: "read-legacy-registry",
            catalogPath,
            cause,
          }),
      ),
    );
    if (records.length === 0) {
      return Option.none<string>();
    }
    const catalog = yield* migrateSavedEnvironmentRecords(records, savedEnvironments, catalogPath);
    const encoded = yield* encodeRuntimeConnectionCatalogDocumentJson(catalog).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreMigrationError({
            operation: "encode-catalog",
            catalogPath,
            cause,
          }),
      ),
    );
    yield* writeCatalog(encoded).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopConnectionCatalogStoreMigrationError({
            operation: "persist-catalog",
            catalogPath,
            cause,
          }),
      ),
    );
    return Option.some(encoded);
  });

  return DesktopConnectionCatalogStore.of({
    get: Effect.gen(function* () {
      const loaded = yield* readOrPreserveDocument();
      if (loaded._tag === "Missing") {
        return yield* migrateLegacyCatalog;
      }
      if (loaded._tag === "Corrupt") {
        return Option.none<string>();
      }
      if (!(yield* encryptionAvailable)) {
        return Option.none<string>();
      }
      return yield* decryptDocument(loaded);
    }).pipe(Effect.withSpan("desktop.connectionCatalogStore.get")),
    set: Effect.fn("desktop.connectionCatalogStore.set")(function* (catalog) {
      if (!(yield* encryptionAvailable)) {
        return false;
      }
      yield* keepUnreadableCatalog;
      yield* writeCatalog(catalog);
      return true;
    }),
  });
});

export const layer = Layer.effect(DesktopConnectionCatalogStore, make);
