import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
// One OpenCode 2 process serves all directories; share it across instance threads.
import type { OpenCodeClient } from "@opencode/client/effect";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64Url from "effect/encoding/Base64Url";
import * as P from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "../OpenCodeServerOwner.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";

const INFO_TIMEOUT_MS = 5_000;

export interface OpenCode2Connection extends OpenCode2Client.OpenCode2Api {
  readonly url: string;
  readonly version: string;
  readonly external: boolean;
  /** Only owned processes have an authoritative lifetime signal. */
  readonly processExit?: Effect.Effect<void>;
  /** Ends an owned process once its borrowers let go, and lends it to no one else. */
  readonly retire?: Effect.Effect<void>;
}

export class OpenCode2Server extends Context.Service<
  OpenCode2Server,
  {
    readonly withConnection: <A, E, R>(
      use: (connection: OpenCode2Connection) => Effect.Effect<A, E, R>,
      options?: { readonly extraEnvironment?: Readonly<Record<string, string>> },
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Drops a configured server's verified connection, so the next use reads its version again. */
    readonly forget: Effect.Effect<void>;
    /** Stops an owned server no one is borrowing; a configured server is not T3's to stop. */
    readonly closeIdle: Effect.Effect<void>;
    /** Each newly verified connection; borrowing a running server publishes nothing. */
    readonly connections: Stream.Stream<OpenCode2Connection>;
  }
>()("@t3tools/provider-opencode/server/v2/OpenCode2Server") {}

/**
 * OpenCode 2 always requires one and prints a generated one to stdout
 * otherwise, so T3 supplies its own and keeps it in memory.
 */
const generatePassword = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(32);
  return Redacted.make(Base64Url.encode(bytes), { label: "OPENCODE_PASSWORD" });
});

/** OPENCODE_PASSWORD overrides OPENCODE_SERVER_PASSWORD; drop the inherited 1.x variable. */
export const serverEnvironment = (
  environment: NodeJS.ProcessEnv,
  password: Redacted.Redacted,
): NodeJS.ProcessEnv => {
  const { OPENCODE_SERVER_PASSWORD: _inherited, ...rest } = environment;
  return { ...rest, OPENCODE_PASSWORD: Redacted.value(password) };
};

export const httpFailureOf = (cause: unknown): HttpClientError.HttpClientError | undefined => {
  if (HttpClientError.isHttpClientError(cause)) return cause;
  if (
    P.isTagged(cause, "ClientError") &&
    P.hasProperty(cause, "cause") &&
    HttpClientError.isHttpClientError(cause.cause)
  ) {
    return cause.cause;
  }
  return undefined;
};

// Empty 401s still reject passwords; undecodable 2xx may be 1.x HTML, not OpenCode 2.
const describeInfoFailure = (cause: unknown) => {
  const failure = httpFailureOf(cause);
  if (failure?.reason._tag === "TransportError") {
    return "Could not reach the OpenCode server.";
  }
  const status = failure?.response?.status;
  if (status === 401) return "The OpenCode server rejected the server password.";
  if (status !== undefined && (status < 200 || status >= 300)) {
    return `The OpenCode server returned HTTP ${status}.`;
  }
  return "The server is not an OpenCode 2 server.";
};

/** Only server info proves readiness; keep credential-bearing failure details out of client text. */
export const verifyServer = (client: OpenCodeClient, environment?: NodeJS.ProcessEnv) =>
  client.server.info().pipe(
    Effect.timeoutOrElse({
      duration: resolveProviderProbeTimeoutMs("opencode", INFO_TIMEOUT_MS, environment),
      orElse: () =>
        Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: "Timed out waiting for the OpenCode server.",
          }),
        ),
    }),
    Effect.catchTags({
      UnauthorizedError: (cause) =>
        Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: "The OpenCode server rejected the server password.",
            cause,
          }),
        ),
    }),
    Effect.mapError((cause) =>
      OpenCodeRuntime.isOpenCodeRuntimeError(cause)
        ? cause
        : new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "server.info",
            detail: describeInfoFailure(cause),
            cause,
          }),
    ),
    Effect.map((info) => info.version),
  );

export const make = Effect.fn("OpenCode2Server.make")(function* (input: {
  readonly binaryPath: string;
  readonly serverUrl: string;
  readonly serverPassword: string;
  readonly directory: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const opencode = yield* OpenCode2Client.OpenCode2Client;
  const connectTo = Effect.fn("OpenCode2Server.connectTo")(function* (
    url: string,
    password: Redacted.Redacted,
    external: boolean,
  ) {
    const api = yield* opencode.connect({ baseUrl: url, password });
    const version = yield* verifyServer(api.client, input.environment);
    return { ...api, url, version, external } satisfies OpenCode2Connection;
  });
  let latest: OpenCode2Connection | undefined;
  const verified = yield* Effect.acquireRelease(
    PubSub.unbounded<OpenCode2Connection>(),
    PubSub.shutdown,
  );
  const connections = Stream.fromPubSub(verified);
  const remember = (connection: OpenCode2Connection) =>
    Effect.suspend(() => {
      latest = connection;
      return PubSub.publish(verified, connection);
    }).pipe(Effect.as(connection.version));

  const serverUrl = input.serverUrl.trim();
  if (serverUrl.length > 0) {
    const connect = connectTo(serverUrl, Redacted.make(input.serverPassword), true).pipe(
      Effect.tap(remember),
    );
    return OpenCode2Server.of({
      withConnection: Effect.fn("OpenCode2Server.withConnection")(function (use) {
        return Effect.suspend(() => (latest === undefined ? connect : Effect.succeed(latest))).pipe(
          Effect.flatMap(use),
        );
      }),
      forget: Effect.sync(() => {
        latest = undefined;
      }),
      closeIdle: Effect.void,
      connections,
    });
  }

  const password = yield* generatePassword;
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const serverScope = yield* Effect.scope;
  interface OwnedServerEntry {
    readonly owner: OpenCodeServerOwner.OpenCodeServerOwner["Service"];
    readonly getLatest: () => OpenCode2Connection | undefined;
    readonly scope: Scope.Closeable | undefined;
    borrowers: number;
  }
  const makeOwnedEntry = Effect.fn("OpenCode2Server.makeOwnedEntry")(function* (
    environment: NodeJS.ProcessEnv,
    scoped: boolean,
  ): Effect.fn.Return<OwnedServerEntry> {
    let entryLatest: OpenCode2Connection | undefined;
    const entryScope = scoped ? yield* Scope.fork(serverScope) : undefined;
    const entryOwner = yield* OpenCodeServerOwner.make({
      binaryPath: input.binaryPath,
      directory: input.directory,
      environment: serverEnvironment(environment, password),
      verify: (url) =>
        connectTo(url, password, false).pipe(
          Effect.tap((connection) =>
            Effect.sync(() => {
              entryLatest = connection;
            }),
          ),
          Effect.flatMap(remember),
        ),
    }).pipe(
      Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
      Effect.provideService(Scope.Scope, entryScope ?? serverScope),
      Effect.onError(() =>
        entryScope === undefined ? Effect.void : Scope.close(entryScope, Exit.void),
      ),
    );
    return {
      owner: entryOwner,
      getLatest: () => entryLatest,
      scope: entryScope,
      borrowers: 0,
    };
  });
  const defaultEntry = yield* makeOwnedEntry(input.environment, false);
  const ownersByEnvKey = new Map<string, OwnedServerEntry>();
  const ownersLock = yield* Semaphore.make(1);
  const acquireEntry = (extraEnvironment?: Readonly<Record<string, string>>) => {
    const entries = Object.entries(extraEnvironment ?? {});
    if (entries.length === 0) return Effect.succeed({ entry: defaultEntry, scoped: false });
    const envKey = ProviderAdapter.runtimePolicyEnvironmentKey({
      environment: Object.fromEntries(entries.map(([name, value]) => [name, Redacted.make(value)])),
    });
    return ownersLock.withPermits(1)(
      Effect.suspend(() => {
        const existing = ownersByEnvKey.get(envKey);
        if (existing !== undefined) {
          existing.borrowers += 1;
          return Effect.succeed({ entry: existing, scoped: true });
        }
        return makeOwnedEntry({ ...input.environment, ...extraEnvironment }, true).pipe(
          Effect.map((entry) => {
            entry.borrowers = 1;
            ownersByEnvKey.set(envKey, entry);
            return { entry, scoped: true };
          }),
        );
      }),
    );
  };
  const releaseEntry = (entry: OwnedServerEntry) =>
    ownersLock.withPermits(1)(
      Effect.sync(() => {
        entry.borrowers = Math.max(0, entry.borrowers - 1);
      }),
    );
  return OpenCode2Server.of({
    withConnection: Effect.fn("OpenCode2Server.withConnection")(function (use, options) {
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { entry, scoped } = yield* acquireEntry(options?.extraEnvironment);
          return yield* restore(
            entry.owner.withServer((server) => {
              const verifiedConnection = entry.getLatest();
              return verifiedConnection?.url === server.url
                ? use({
                    ...verifiedConnection,
                    processExit: server.exitCode.pipe(Effect.asVoid),
                    retire: entry.owner.retire(server),
                  })
                : Effect.die(new Error("OpenCode 2 server was lent before verification."));
            }),
          ).pipe(Effect.ensuring(scoped ? releaseEntry(entry) : Effect.void));
        }),
      );
    }),
    forget: Effect.void,
    closeIdle: Effect.suspend(() =>
      Effect.gen(function* () {
        yield* defaultEntry.owner.closeIdle;
        const idleEntries = yield* ownersLock.withPermits(1)(
          Effect.sync(() => {
            const pruned: Array<OwnedServerEntry> = [];
            for (const [envKey, entry] of ownersByEnvKey) {
              if (entry.borrowers === 0) {
                ownersByEnvKey.delete(envKey);
                pruned.push(entry);
              }
            }
            return pruned;
          }),
        );
        yield* Effect.forEach(
          idleEntries,
          (entry) =>
            entry.owner.closeIdle.pipe(
              Effect.ensuring(
                entry.scope === undefined ? Effect.void : Scope.close(entry.scope, Exit.void),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }),
    ),
    connections,
  });
});
