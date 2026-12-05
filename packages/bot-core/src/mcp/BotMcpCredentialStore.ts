import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeBotCredentialFile } from "../credentials.ts";

export const BotMcpCredentialAuthKind = Schema.Literals(["oauth", "static"]);
export type BotMcpCredentialAuthKind = typeof BotMcpCredentialAuthKind.Type;

/**
 * One credential entry per connection. OAuth entries predate `authKind`, so an absent value means
 * OAuth; static entries keep the operator's bearer token in `accessToken` and their extra request
 * headers in `staticHeaders`, and never carry refresh material.
 */
export const BotMcpOAuthCredentials = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.NullOr(Schema.String),
  expiresAtMs: Schema.NullOr(Schema.Number),
  tokenEndpoint: Schema.String,
  clientId: Schema.String,
  clientSecret: Schema.NullOr(Schema.String),
  resource: Schema.NullOr(Schema.String),
  authKind: Schema.optional(BotMcpCredentialAuthKind),
  staticHeaders: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type BotMcpOAuthCredentials = typeof BotMcpOAuthCredentials.Type;

export const credentialAuthKind = (credentials: BotMcpOAuthCredentials): BotMcpCredentialAuthKind =>
  credentials.authKind ?? "oauth";

export class BotMcpStaticHeaderError extends Schema.TaggedError<BotMcpStaticHeaderError>()(
  "BotMcpStaticHeaderError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `Invalid MCP auth header: ${this.reason}.`;
  }
}

// RFC 9110 field-name token characters only, so a name can never smuggle a second header.
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// Reserved and hop-by-hop fields are owned by the MCP transport; letting an operator set them
// would break framing, content negotiation, or session continuity.
const RESERVED_STATIC_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "connection",
  "content-length",
  "content-type",
  "host",
  "mcp-protocol-version",
  "mcp-session-id",
  "transfer-encoding",
]);

/**
 * Normalizes operator-supplied static headers to lowercase names and rejects anything that could
 * inject a second header line or collide with the transport's own fields.
 */
export const sanitizeStaticHeaders = (
  headers: Readonly<Record<string, string>>,
): Result.Result<Record<string, string>, BotMcpStaticHeaderError> => {
  const sanitized: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (name.length === 0) {
      return Result.fail(new BotMcpStaticHeaderError({ reason: "a header name is empty" }));
    }
    if (!HEADER_NAME_PATTERN.test(name)) {
      return Result.fail(
        new BotMcpStaticHeaderError({
          reason: `the header name ${JSON.stringify(name)} is invalid`,
        }),
      );
    }
    if (RESERVED_STATIC_HEADERS.has(name)) {
      return Result.fail(
        new BotMcpStaticHeaderError({ reason: `the header ${JSON.stringify(name)} is reserved` }),
      );
    }
    if (/[\r\n]/.test(rawValue)) {
      return Result.fail(
        new BotMcpStaticHeaderError({
          reason: `the header ${JSON.stringify(name)} has a line break`,
        }),
      );
    }
    sanitized[name] = rawValue;
  }
  return Result.succeed(sanitized);
};

/** Rejects a bearer token that could inject a header line or is not a token at all. */
export const sanitizeBearerToken = (
  token: string,
): Result.Result<string, BotMcpStaticHeaderError> => {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    return Result.fail(new BotMcpStaticHeaderError({ reason: "the bearer token is empty" }));
  }
  if (/[\r\n]/.test(trimmed)) {
    return Result.fail(
      new BotMcpStaticHeaderError({ reason: "the bearer token has a line break" }),
    );
  }
  return Result.succeed(trimmed);
};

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
    /** Static-auth entries live beside OAuth entries in the same `0600` file. */
    readonly setStatic: (
      connectionId: string,
      input: {
        readonly bearerToken?: string | undefined;
        readonly headers?: Readonly<Record<string, string>> | undefined;
      },
    ) => Effect.Effect<void, BotMcpCredentialStoreError>;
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

  const setStatic: BotMcpCredentialStore["Service"]["setStatic"] = Effect.fn(
    "BotMcpCredentialStore.setStatic",
  )(function* (connectionId, input) {
    yield* set(connectionId, {
      accessToken: input.bearerToken ?? "",
      refreshToken: null,
      expiresAtMs: null,
      tokenEndpoint: "",
      clientId: "",
      clientSecret: null,
      resource: null,
      authKind: "static",
      ...(input.headers === undefined ? {} : { staticHeaders: input.headers }),
    });
  });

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
    setStatic,
    delete: deleteCredentials,
    // @effect-diagnostics-next-line effectFnOpportunity:off -- the service method must preserve the generic effect signature.
    withConnectionLock: (connectionId, effect) =>
      connectionLock(connectionId).withPermits(1)(effect),
  });
});

export const layer = (input: { readonly stateDir: string }) =>
  Layer.effect(BotMcpCredentialStore, make(input));
