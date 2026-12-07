import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

/**
 * The user's own secrets, each encrypted with Electron safe storage (the macOS keychain, DPAPI on
 * Windows, the secret service on Linux). A value is never written in the clear, and the vault
 * refuses to save when the system offers no encryption.
 */
const VaultDocument = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Record(
    Schema.String,
    Schema.Struct({ encrypted: Schema.String, updatedAt: Schema.String }),
  ),
});
type VaultDocument = typeof VaultDocument.Type;
const VaultDocumentJson = fromLenientJson(VaultDocument);
const decodeVault = Schema.decodeEffect(VaultDocumentJson);
const encodeVault = Schema.encodeEffect(VaultDocumentJson);

export class DesktopVaultError extends Schema.TaggedError<DesktopVaultError>()(
  "DesktopVaultError",
  { operation: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return `The local vault failed to ${this.operation}.`;
  }
}

const VaultName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

const vaultPath = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  return path.join(environment.stateDir, "vault.json");
});

const readVault = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const file = yield* vaultPath;
  if (!(yield* fileSystem.exists(file))) return { version: 1, entries: {} } as VaultDocument;
  const text = yield* fileSystem.readFileString(file);
  return yield* decodeVault(text);
}).pipe(Effect.mapError((cause) => new DesktopVaultError({ operation: "read", cause })));

const writeVault = Effect.fn("desktop.vault.write")(
  function* (document: VaultDocument) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = yield* vaultPath;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    const temporary = `${file}.${yield* Clock.currentTimeMillis}.tmp`;
    yield* fileSystem.writeFileString(temporary, yield* encodeVault(document));
    yield* fileSystem.chmod(temporary, 0o600);
    yield* fileSystem.rename(temporary, file);
  },
  Effect.mapError((cause) => new DesktopVaultError({ operation: "save", cause })),
);

const requireEncryption = Effect.gen(function* () {
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const available = yield* safeStorage.isEncryptionAvailable.pipe(
    Effect.orElseSucceed(() => false),
  );
  if (!available) return yield* new DesktopVaultError({ operation: "find system encryption" });
  return safeStorage;
});

export const listVaultSecrets = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LIST_VAULT_SECRETS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Struct({
    encryptionAvailable: Schema.Boolean,
    entries: Schema.Array(Schema.Struct({ name: Schema.String, updatedAt: Schema.String })),
  }),
  handler: Effect.fn("desktop.ipc.vault.list")(function* () {
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const encryptionAvailable = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.orElseSucceed(() => false),
    );
    const document = yield* readVault;
    return {
      encryptionAvailable,
      entries: Object.entries(document.entries)
        .map(([name, entry]) => ({ name, updatedAt: entry.updatedAt }))
        .toSorted((left, right) => left.name.localeCompare(right.name)),
    };
  }),
});

export const setVaultSecret = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_VAULT_SECRET_CHANNEL,
  payload: Schema.Struct({ name: VaultName, value: Schema.String }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.vault.set")(function* (input) {
    const safeStorage = yield* requireEncryption;
    const encrypted = yield* safeStorage
      .encryptString(input.value)
      .pipe(Effect.mapError((cause) => new DesktopVaultError({ operation: "encrypt", cause })));
    const document = yield* readVault;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* writeVault({
      version: 1,
      entries: {
        ...document.entries,
        [input.name]: { encrypted: Base64.encode(encrypted), updatedAt },
      },
    });
  }),
});

export const revealVaultSecret = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REVEAL_VAULT_SECRET_CHANNEL,
  payload: VaultName,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.vault.reveal")(function* (name) {
    const document = yield* readVault;
    const entry = document.entries[name];
    if (entry === undefined) return null;
    const safeStorage = yield* requireEncryption;
    const bytes = yield* Effect.fromResult(Base64.decode(entry.encrypted)).pipe(
      Effect.mapError((cause) => new DesktopVaultError({ operation: "decode", cause })),
    );
    return yield* safeStorage
      .decryptString(bytes)
      .pipe(Effect.mapError((cause) => new DesktopVaultError({ operation: "decrypt", cause })));
  }),
});

export const removeVaultSecret = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REMOVE_VAULT_SECRET_CHANNEL,
  payload: VaultName,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.vault.remove")(function* (name) {
    const document = yield* readVault;
    const { [name]: _removed, ...entries } = document.entries;
    yield* writeVault({ version: 1, entries });
  }),
});
