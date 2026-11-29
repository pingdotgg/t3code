import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeBotCredentialFile } from "../credentials.ts";

export const BotMcpOAuthCredentials = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.NullOr(Schema.String),
  expiresAtMs: Schema.NullOr(Schema.Number),
  tokenEndpoint: Schema.String,
  clientId: Schema.String,
  clientSecret: Schema.NullOr(Schema.String),
  resource: Schema.NullOr(Schema.String),
});
export type BotMcpOAuthCredentials = typeof BotMcpOAuthCredentials.Type;

const CredentialFile = Schema.Struct({
  version: Schema.Literal(1),
  credentials: Schema.Record(Schema.String, BotMcpOAuthCredentials),
});
type CredentialFile = typeof CredentialFile.Type;

const decodeCredentialFile = Schema.decodeEffect(Schema.fromJsonString(CredentialFile));
const encodeCredentialFile = Schema.encodeEffect(Schema.fromJsonString(CredentialFile));

export class BotMcpCredentialStoreError extends Schema.TaggedError<BotMcpCredentialStoreError>()(
  "BotMcpCredentialStoreError",
  {
    operation: Schema.Literals(["read", "write"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} the bot MCP credential store.`;
  }
}

export class BotMcpCredentialStore extends Context.Service<
  BotMcpCredentialStore,
  {
    readonly filePath: string;
    readonly get: (
      connectionId: string,
    ) => Effect.Effect<BotMcpOAuthCredentials | null, BotMcpCredentialStoreError>;
    readonly set: (
      connectionId: string,
      credentials: BotMcpOAuthCredentials,
    ) => Effect.Effect<void, BotMcpCredentialStoreError>;
    readonly delete: (connectionId: string) => Effect.Effect<void, BotMcpCredentialStoreError>;
    /** Serializes token refresh work for one connection while leaving other connections independent. */
    readonly withConnectionLock: <A, E, R>(
      connectionId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("@t3tools/bot-core/mcp/BotMcpCredentialStore") {}

const emptyFile: CredentialFile = { version: 1, credentials: {} };

const make = Effect.fn("BotMcpCredentialStore.make")(function* (input: {
  readonly stateDir: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(input.stateDir, "bot-mcp-credentials.json");
  const fileLock = yield* Semaphore.make(1);
  const connectionLocks = new Map<string, Semaphore.Semaphore>();

  const connectionLock = (connectionId: string): Semaphore.Semaphore => {
    const existing = connectionLocks.get(connectionId);
    if (existing !== undefined) return existing;
    const created = Semaphore.makeUnsafe(1);
    connectionLocks.set(connectionId, created);
    return created;
  };

  const readFile = Effect.fn("BotMcpCredentialStore.read")(
    function* () {
      const contents = yield* fileSystem
        .readFileString(filePath)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
      if (contents === null) return emptyFile;
      return yield* decodeCredentialFile(contents);
    },
    Effect.mapError((cause) => new BotMcpCredentialStoreError({ operation: "read", cause })),
  );

  const writeFile = Effect.fn("BotMcpCredentialStore.write")(
    function* (file: CredentialFile) {
      yield* fileSystem.makeDirectory(input.stateDir, { recursive: true });
      const contents = yield* encodeCredentialFile(file);
      yield* writeBotCredentialFile({ filePath, contents }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    },
    Effect.mapError((cause) => new BotMcpCredentialStoreError({ operation: "write", cause })),
  );

  const get: BotMcpCredentialStore["Service"]["get"] = Effect.fn("BotMcpCredentialStore.get")(
    function* (connectionId) {
      const file = yield* readFile();
      return file.credentials[connectionId] ?? null;
    },
  );

  const mutate = Effect.fn("BotMcpCredentialStore.mutate")(function* (
    update: (file: CredentialFile) => CredentialFile,
  ) {
    yield* fileLock.withPermits(1)(
      Effect.gen(function* () {
        yield* writeFile(update(yield* readFile()));
      }),
    );
  });

  const set: BotMcpCredentialStore["Service"]["set"] = Effect.fn("BotMcpCredentialStore.set")(
    function* (connectionId, credentials) {
      yield* mutate((file) => ({
        ...file,
        credentials: { ...file.credentials, [connectionId]: credentials },
      }));
    },
  );

  const deleteCredentials: BotMcpCredentialStore["Service"]["delete"] = Effect.fn(
    "BotMcpCredentialStore.delete",
  )(function* (connectionId) {
    yield* mutate((file) => {
      const credentials = { ...file.credentials };
      delete credentials[connectionId];
      return { ...file, credentials };
    });
  });

  return BotMcpCredentialStore.of({
    filePath,
    get,
    set,
    delete: deleteCredentials,
    // @effect-diagnostics-next-line effectFnOpportunity:off -- the service method must preserve the generic effect signature.
    withConnectionLock: (connectionId, effect) =>
      connectionLock(connectionId).withPermits(1)(effect),
  });
});

export const layer = (input: { readonly stateDir: string }) =>
  Layer.effect(BotMcpCredentialStore, make(input));
