import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
// One OpenCode 2 process serves all directories; share it across instance threads.
import type { OpenCodeClient } from "@opencode/client/effect";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "../OpenCodeServerOwner.ts";
import * as OpenCode2Client from "./OpenCode2ClientService.ts";

const INFO_TIMEOUT_MS = 5_000;
/**
 * OpenCode waits 5 seconds for the database lock before it listens, so only a start this slow can
 * have lost it. Probing every start would boot a project location while a turn waits.
 */
const LOCK_SUSPECTED_STARTUP_MS = 4_000;
/** Each request to such a server can wait for the lock again, server info included. */
const LOCK_SUSPECTED_TIMEOUT_MS = 20_000;
const STORAGE_IN_USE = "Storage is in use by another process";

export interface OpenCode2Connection extends OpenCode2Client.OpenCode2Api {
  readonly url: string;
  readonly version: string;
  readonly external: boolean;
  /** What a server T3 started inherits. An external one has its own. */
  readonly environment: NodeJS.ProcessEnv;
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
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Drops a configured server's verified connection, so the next use reads its version again. */
    readonly forget: Effect.Effect<void>;
    /** Stops an owned server no one is borrowing; a configured server is not T3's to stop. */
    readonly closeIdle: Effect.Effect<void>;
    /** Whether a borrow would reuse a server instead of starting one. */
    readonly isRunning: Effect.Effect<boolean>;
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

const decodeInlineConfig = Schema.decodeOption(fromLenientJson(Schema.Unknown));

/** OPENCODE_PASSWORD overrides OPENCODE_SERVER_PASSWORD; drop the inherited 1.x variable. */
const serverEnvironment = (
  environment: NodeJS.ProcessEnv,
  password: Redacted.Redacted,
  disableBackgroundCompaction: boolean,
): NodeJS.ProcessEnv => {
  const { OPENCODE_SERVER_PASSWORD: _inherited, ...rest } = environment;
  const env: NodeJS.ProcessEnv = { ...rest, OPENCODE_PASSWORD: Redacted.value(password) };
  // OpenCode 2.3.1+ precomputes by default. When enabled, leave its own config
  // (including explicit opt-outs) alone. Never replace unrecognized inline config.
  if (disableBackgroundCompaction) {
    const config = Option.getOrUndefined(decodeInlineConfig(env.OPENCODE_CONFIG_CONTENT ?? "{}"));
    if (
      P.isReadonlyObject(config) &&
      (config.compaction === undefined || P.isReadonlyObject(config.compaction))
    ) {
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        ...config,
        compaction: { ...config.compaction, background: false },
      });
    }
  }
  return env;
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
const verifyServer = (client: OpenCodeClient, timeoutMs: number, environment?: NodeJS.ProcessEnv) =>
  client.server.info().pipe(
    Effect.timeoutOrElse({
      duration: resolveProviderProbeTimeoutMs("opencode", timeoutMs, environment),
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

/**
 * OpenCode answers server info even after its startup lost the shared database lock, then fails
 * every location request until it exits. Other failures pass: they may belong to one project.
 */
const rejectLockedStartup = Effect.fn("OpenCode2Server.rejectLockedStartup")(function* (
  client: OpenCodeClient,
  directory: string,
) {
  yield* client.provider.list({ location: { directory } }).pipe(
    Effect.catch((cause) =>
      Effect.gen(function* () {
        const response = httpFailureOf(cause)?.response;
        if (response?.status !== 500) return;
        const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        if (!body.includes(STORAGE_IN_USE)) return;
        return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
          operation: "server.startup",
          detail: "The OpenCode server could not start because its database is locked.",
          reason: "databaseLocked",
          cause,
        });
      }),
    ),
  );
});

export const make = Effect.fn("OpenCode2Server.make")(function* (input: {
  readonly binaryPath: string;
  readonly serverUrl: string;
  readonly serverPassword: string;
  readonly directory: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly disableBackgroundCompaction?: Effect.Effect<boolean>;
}) {
  const opencode = yield* OpenCode2Client.OpenCode2Client;
  const connectTo = Effect.fn("OpenCode2Server.connectTo")(function* (
    url: string,
    password: Redacted.Redacted,
    external: boolean,
    infoTimeoutMs = INFO_TIMEOUT_MS,
  ) {
    const api = yield* opencode.connect({ baseUrl: url, password });
    const version = yield* verifyServer(api.client, infoTimeoutMs, input.environment);
    return {
      ...api,
      url,
      version,
      external,
      environment: input.environment,
    } satisfies OpenCode2Connection;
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
      isRunning: Effect.succeed(true),
      connections,
    });
  }

  const password = yield* generatePassword;
  const owner = yield* OpenCodeServerOwner.make({
    binaryPath: input.binaryPath,
    directory: input.directory,
    environment: Effect.map(input.disableBackgroundCompaction ?? Effect.succeed(false), (disable) =>
      serverEnvironment(input.environment, password, disable),
    ),
    verify: Effect.fnUntraced(function* (url, startupMs) {
      if (startupMs < LOCK_SUSPECTED_STARTUP_MS) {
        return yield* remember(yield* connectTo(url, password, false));
      }
      const connection = yield* connectTo(url, password, false, LOCK_SUSPECTED_TIMEOUT_MS);
      yield* rejectLockedStartup(connection.client, input.directory).pipe(
        Effect.timeoutOption(
          resolveProviderProbeTimeoutMs("opencode", LOCK_SUSPECTED_TIMEOUT_MS, input.environment),
        ),
      );
      return yield* remember(connection);
    }),
  });
  return OpenCode2Server.of({
    withConnection: Effect.fn("OpenCode2Server.withConnection")(function (use) {
      return owner.withServer((server) =>
        latest?.url === server.url
          ? use({
              ...latest,
              processExit: server.exitCode.pipe(Effect.asVoid),
              retire: owner.retire(server),
            })
          : Effect.die(new Error("OpenCode 2 server was lent before verification.")),
      );
    }),
    forget: Effect.void,
    closeIdle: owner.closeIdle,
    isRunning: owner.isRunning,
    connections,
  });
});
