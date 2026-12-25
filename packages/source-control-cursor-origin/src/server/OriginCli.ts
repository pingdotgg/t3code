/**
 * Requests borrow the `origin` CLI's session token and go straight to `api.cursor.com/v1/origin`
 * over kept-alive connections: spawning the CLI per request costs about 0.8s, a warm request
 * about 0.2s. A login bound to a key on this machine (DPoP) has no token to borrow, so its
 * requests do go through `origin api`.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import {
  CURSOR_ORIGIN_GIT_HOST,
  CURSOR_ORIGIN_REPOSITORY_PAGE_PATH,
} from "../shared/definition.ts";
import { retryAtFromHeader } from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import type { SourceControlProviderContext } from "@t3tools/source-control-core/server/SourceControlProvider";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";

const DEFAULT_TIMEOUT_MS = 30_000;
const MISSING_SESSION_TTL_MS = 10_000;
/** How long a session is trusted before the CLI is asked again, as the GitHub and GitCafe credentials are. */
const SESSION_TTL_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 8_000_000;
const API_BASE_URL = "https://api.cursor.com";

export const ORIGIN_COMMAND = "origin";

export class OriginCliError extends Schema.TaggedError<OriginCliError>()("OriginCliError", {
  operation: Schema.String,
  cwd: Schema.String,
  detail: Schema.String,
  userFacingDetail: Schema.optional(Schema.String),
  reason: Schema.Literals([
    "missing-tool",
    "unauthenticated",
    "rate-limited",
    "not-found",
    "invalid-response",
    "failed",
  ]),
  httpStatus: Schema.optional(Schema.Int),
  /** When a rate-limited request may be sent again, in epoch milliseconds. */
  retryAt: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Cursor Origin failed in ${this.operation}: ${this.detail}`;
  }
}

/** What `origin auth status --json` reports. Only the fields this package reads. */
const OriginAuthStatusSchema = Schema.Struct({
  authenticated: Schema.Boolean,
  tokenValid: Schema.optional(Schema.NullOr(Schema.Boolean)),
  account: Schema.optional(
    Schema.NullOr(Schema.Struct({ email: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});
type OriginAuthStatus = typeof OriginAuthStatusSchema.Type;

/** Origin CLI 2026.11.03 exits 1 on a bare `--json`; it wants the fields named. */
export const ORIGIN_AUTH_STATUS_ARGS = [
  "auth",
  "status",
  "--json",
  "authenticated,tokenValid,account",
] as const;

const OriginSessionBindingSchema = Schema.Struct({
  sessionBinding: Schema.NullOr(Schema.String),
});

export function parseOriginAuthStatus(raw: string): OriginAuthStatus | null {
  const decoded = decodeJsonResult(OriginAuthStatusSchema)(raw);
  return Result.isSuccess(decoded) ? decoded.success : null;
}

/** The signed-in account's email, which is what `origin auth status` names it by. */
export function originAccount(status: OriginAuthStatus | null): string | null {
  if (!status?.authenticated || status.tokenValid === false) return null;
  return status.account?.email?.trim() || null;
}

const OriginNamespaceListSchema = Schema.Struct({
  namespaces: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({ namespace: Schema.Struct({ slug: Schema.String, type: Schema.String }) }),
      ),
    ),
  ),
});

/** `owner/repo` for a REST path, each segment escaped. */
export function originRepositoryPath(repository: string): string {
  return `/v1/origin/repos/${repository.split("/").map(encodeURIComponent).join("/")}`;
}

const INVALID_REPOSITORY_SEGMENT = /[\s:@?#\\]/u;

function normalizeOriginRepositoryPath(path: string): string | null {
  const segments = path
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "")
    .split("/");
  if (
    segments.length !== 2 ||
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        INVALID_REPOSITORY_SEGMENT.test(segment),
    )
  ) {
    return null;
  }
  return segments.join("/");
}

/** Parses `owner/name` or a Cursor Origin git/web URL into `owner/name`. */
export function parseOriginRepository(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  if (parseGitRemoteHost(trimmed)?.hostname === CURSOR_ORIGIN_GIT_HOST) {
    const remotePath = repositoryPathFromRemoteUrl(trimmed);
    return remotePath === null ? null : normalizeOriginRepositoryPath(remotePath);
  }
  const url = URL.parse(trimmed);
  if (url !== null) {
    const hostname = url.hostname.toLowerCase();
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      (hostname !== "cursor.com" && hostname !== "www.cursor.com")
    ) {
      return null;
    }
    const webPath = CURSOR_ORIGIN_REPOSITORY_PAGE_PATH.exec(url.pathname)?.[1];
    return webPath === undefined ? null : normalizeOriginRepositoryPath(webPath);
  }
  return normalizeOriginRepositoryPath(trimmed);
}

/** The message an Origin error body carries, Connect-style or REST-style. */
function errorBodyMessage(body: string): string | null {
  const decoded = decodeJsonResult(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      error: Schema.optional(
        Schema.Union([Schema.String, Schema.Struct({ message: Schema.optional(Schema.String) })]),
      ),
    }),
  )(body);
  if (Result.isFailure(decoded)) return null;
  const { message, error } = decoded.success;
  return message ?? (typeof error === "string" ? error : error?.message) ?? null;
}

const UNREACHABLE_DETAIL = "Could not reach Cursor Origin.";
const TOO_LARGE_DETAIL = "Cursor Origin sent a response too large to read.";
const UNAUTHENTICATED_DETAIL =
  "Cursor Origin CLI is not signed in. Run `origin auth login` and retry.";

/** A failed `origin` command, read from its exit and output. */
function classifyOriginFailure(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly stdout: string;
  readonly stderr: string;
}): OriginCliError {
  const text = `${input.stderr}\n${input.stdout}`;
  const reason: OriginCliError["reason"] =
    /not authenticated|not (?:logged|signed) in|origin auth login|unauthenticated|unauthorized/iu.test(
      text,
    )
      ? "unauthenticated"
      : /rate.?limit|too many requests|\b429\b/iu.test(text)
        ? "rate-limited"
        : /\bnot[_ ]found\b/iu.test(text)
          ? "not-found"
          : "failed";
  const firstLine = input.stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return new OriginCliError({
    operation: input.operation,
    cwd: input.cwd,
    reason,
    detail:
      reason === "unauthenticated"
        ? UNAUTHENTICATED_DETAIL
        : input.operation === "authToken"
          ? "Cursor Origin CLI could not hand over a session token. Check `origin auth status`."
          : (errorBodyMessage(input.stdout) ??
            firstLine?.replace(/^Error:\s*/u, "") ??
            "Cursor Origin CLI command failed."),
  });
}

/** A non-2xx API response. */
function classifyOriginResponse(input: {
  readonly operation: string;
  readonly cwd: string;
  readonly status: number;
  readonly body: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly now: number;
}): OriginCliError {
  const reason: OriginCliError["reason"] =
    input.status === 401
      ? "unauthenticated"
      : input.status === 429
        ? "rate-limited"
        : input.status === 404
          ? "not-found"
          : "failed";
  const reset = Number(input.headers["x-ratelimit-reset"]) * 1_000;
  const retryAt =
    reason !== "rate-limited"
      ? undefined
      : (retryAtFromHeader(input.headers["retry-after"], input.now) ??
        (Number.isFinite(reset) && reset > input.now ? reset : undefined));
  return new OriginCliError({
    operation: input.operation,
    cwd: input.cwd,
    reason,
    httpStatus: input.status,
    ...(retryAt === undefined ? {} : { retryAt }),
    detail:
      reason === "unauthenticated"
        ? UNAUTHENTICATED_DETAIL
        : reason === "rate-limited"
          ? "Cursor Origin API rate limit exceeded."
          : (errorBodyMessage(input.body) ??
            `Cursor Origin request failed (HTTP ${input.status}).`),
  });
}

interface OriginResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

const encodeJsonBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isSuccessStatus = (status: number) => status >= 200 && status < 300;

/**
 * The last response in what `origin api --verbose` wrote to stderr, or null before one arrives.
 * It prints `< ` header lines closed by a bare `<`. A refused request's body follows them; a
 * successful one's goes to stdout.
 */
function parseVerboseResponse(stderr: string): OriginResponse | null {
  const block = [...stderr.matchAll(/^< HTTP\/\S+ (\d{3}).*\n((?:< .*\n)*)<\r?\n/gmu)].at(-1);
  if (block === undefined) return null;
  const headers: Record<string, string> = {};
  for (const [, name = "", value = ""] of (block[2] ?? "").matchAll(/^< ([^:\n]+):(.*)$/gmu))
    headers[name.toLowerCase()] = value.trim();
  return {
    status: Number(block[1]),
    headers,
    body: stderr.slice(block.index + block[0].length).replace(/^Error: origin api:.*$/mu, ""),
  };
}

/** How requests are signed in: with the login's own token, or by the CLI that holds its key. */
type OriginSession =
  | { readonly kind: "bearer"; readonly token: Redacted.Redacted<string> }
  | { readonly kind: "cli" };

interface OriginApiInput {
  readonly cwd: string;
  readonly operation: string;
  /** A full `/v1/origin/...` path, query included. */
  readonly path: string;
  readonly method?: "GET" | "POST" | "PATCH";
  readonly body?: unknown;
}

export class OriginCli extends Context.Service<
  OriginCli,
  {
    /** Runs `origin …args` and fails with a classified error on a non-zero exit. */
    readonly execute: (input: {
      readonly cwd: string;
      readonly operation: string;
      readonly args: ReadonlyArray<string>;
    }) => Effect.Effect<string, OriginCliError>;
    /** One REST request, decoded with `schema`. */
    readonly api: <S extends Schema.Codec<unknown, unknown, never, never>>(
      input: OriginApiInput,
      schema: S,
    ) => Effect.Effect<S["Type"], OriginCliError>;
    /** The signed-in account, held a few minutes or until the session is refused. */
    readonly viewer: (cwd: string) => Effect.Effect<string, OriginCliError>;
    /** The signed-in user's own namespace slug, which owns their repositories and pull requests. */
    readonly personalNamespace: (cwd: string) => Effect.Effect<string, OriginCliError>;
    /** `owner/repo` for the checkout, from the caller's remote or the checkout's primary remote. */
    readonly resolveRepository: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProviderContext;
    }) => Effect.Effect<string, OriginCliError>;
  }
>()("@t3tools/source-control-cursor-origin/server/OriginCli") {}

const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const httpClient = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;

  const run = (
    input: Parameters<OriginCli["Service"]["execute"]>[0] &
      Pick<SourceControlHost.SourceControlProcessInput, "stdin" | "onStderrChunk">,
  ) =>
    host.process
      .run({
        operation: `CursorOrigin.${input.operation}`,
        command: ORIGIN_COMMAND,
        args: input.args,
        cwd: input.cwd,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        ...(input.onStderrChunk === undefined ? {} : { onStderrChunk: input.onStderrChunk }),
        env: { NO_COLOR: "1" },
        allowNonZeroExit: true,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        outputMode: "error",
      })
      .pipe(
        Effect.mapError((cause) => {
          const missing =
            cause._tag === "VcsProcessSpawnError" &&
            cause.cause instanceof PlatformError.PlatformError &&
            cause.cause.reason._tag === "NotFound";
          return new OriginCliError({
            operation: input.operation,
            cwd: input.cwd,
            reason: missing ? "missing-tool" : "failed",
            detail: missing
              ? "Cursor Origin CLI (`origin`) is required but not available on PATH."
              : cause._tag === "VcsProcessTimeoutError"
                ? "Cursor Origin CLI did not answer in time."
                : cause._tag === "VcsProcessOutputLimitError"
                  ? TOO_LARGE_DETAIL
                  : "Cursor Origin CLI could not be run.",
            cause,
          });
        }),
      );

  const execute: OriginCli["Service"]["execute"] = Effect.fn("OriginCli.execute")(
    function* (input) {
      const result = yield* run(input);
      if (result.exitCode !== 0) return yield* classifyOriginFailure({ ...input, ...result });
      return result.stdout;
    },
  );

  const readSession = Effect.fn("OriginCli.readSession")(function* (cwd: string) {
    const read = { cwd, operation: "authToken" };
    const result = yield* run({ ...read, args: ["auth", "token"] });
    if (result.exitCode === 0) {
      const token = result.stdout.trim();
      if (token.length > 0)
        return { kind: "bearer", token: Redacted.make(token) } satisfies OriginSession;
      return yield* new OriginCliError({
        ...read,
        reason: "unauthenticated",
        detail: UNAUTHENTICATED_DETAIL,
      });
    }
    // The refusal for a key-bound login also suggests `origin auth login`, so its text reads as
    // signed out. A CLI too old to know this field has no such logins.
    const status = yield* run({ ...read, args: ["auth", "status", "--json", "sessionBinding"] });
    const binding = decodeJsonResult(OriginSessionBindingSchema)(status.stdout);
    if (Result.isSuccess(binding) && binding.success.sessionBinding === "dpop")
      return { kind: "cli" } satisfies OriginSession;
    return yield* classifyOriginFailure({ ...read, ...result });
  });

  // The CLI's session, kept a few minutes or until Origin refuses it. One read at a time, so a burst of
  // requests on a cold server reads it once; a failed read is shared for a few seconds, so a burst
  // while signed out does not queue CLI processes per request either.
  const sessionLock = yield* Semaphore.make(1);
  let session: Result.Result<OriginSession, OriginCliError> | null = null;
  let sessionExpiresAt = 0;
  let viewerAccount: string | null = null;
  let viewerExpiresAt = 0;
  let sessionEpoch = 0;
  const currentSession = (cwd: string) =>
    sessionLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (session !== null && sessionExpiresAt > now) return yield* Effect.fromResult(session);
        session = yield* Effect.result(readSession(cwd));
        sessionExpiresAt =
          (yield* Clock.currentTimeMillis) +
          (Result.isSuccess(session) ? SESSION_TTL_MS : MISSING_SESSION_TTL_MS);
        return yield* Effect.fromResult(session);
      }),
    );
  const forgetSession = (refused: OriginSession) =>
    sessionLock.withPermits(1)(
      Effect.sync(() => {
        // A late 401 from an old request must not discard another request's fresh session.
        if (session !== null && Result.isSuccess(session) && session.success === refused) {
          session = null;
          viewerAccount = null;
          viewerExpiresAt = 0;
          sessionEpoch += 1;
        }
      }),
    );

  const sendWithToken = (input: OriginApiInput, token: Redacted.Redacted<string>) => {
    const request = HttpClientRequest.make(input.method ?? "GET")(
      `${API_BASE_URL}${input.path}`,
    ).pipe(HttpClientRequest.bearerToken(token), HttpClientRequest.acceptJson);
    return httpClient
      .execute(
        input.body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, input.body),
      )
      .pipe(
        Effect.flatMap((response) =>
          collectUint8StreamText({ stream: response.stream, maxBytes: MAX_OUTPUT_BYTES }).pipe(
            Effect.map((collected) => ({ response, collected })),
          ),
        ),
        Effect.timeout(DEFAULT_TIMEOUT_MS),
        Effect.mapError(
          (cause) =>
            new OriginCliError({
              operation: input.operation,
              cwd: input.cwd,
              reason: "failed",
              detail: UNREACHABLE_DETAIL,
              cause,
            }),
        ),
        Effect.flatMap(({ response, collected }) =>
          collected.truncated
            ? Effect.fail(
                new OriginCliError({
                  operation: input.operation,
                  cwd: input.cwd,
                  reason: "failed",
                  detail: TOO_LARGE_DETAIL,
                }),
              )
            : Effect.succeed<OriginResponse>({
                status: response.status,
                headers: response.headers,
                body: collected.text,
              }),
        ),
      );
  };

  const sendThroughCli = Effect.fnUntraced(function* (input: OriginApiInput) {
    // The CLI waits out a rate limit itself, for up to a minute, and says so only on stderr. Every
    // caller needs to know at once, so the CLI is stopped when the refusal arrives.
    const rateLimited = yield* Deferred.make<OriginResponse>();
    const decoder = new TextDecoder();
    let received = "";
    const exchange = run({
      cwd: input.cwd,
      operation: input.operation,
      args: [
        "api",
        "--verbose",
        "-X",
        input.method ?? "GET",
        ...(input.body === undefined ? [] : ["--input", "-"]),
        input.path,
      ],
      ...(input.body === undefined ? {} : { stdin: encodeJsonBody(input.body) }),
      onStderrChunk: (chunk) => {
        received += decoder.decode(chunk, { stream: true });
        const response = parseVerboseResponse(received);
        if (response?.status === 429) Deferred.doneUnsafe(rateLimited, Exit.succeed(response));
      },
    }).pipe(
      Effect.flatMap((output): Effect.Effect<OriginResponse, OriginCliError> => {
        const response = parseVerboseResponse(output.stderr);
        if (response === null)
          return Effect.fail(
            classifyOriginFailure({
              ...input,
              stdout: output.stdout,
              stderr: output.stderr.replace(/^>.*$/gmu, ""),
            }),
          );
        if (!isSuccessStatus(response.status)) return Effect.succeed(response);
        // The headers print before the body is read, so a connection lost in between still shows
        // a success. Its missing body must not pass for an empty answer.
        return output.exitCode === 0
          ? Effect.succeed({ ...response, body: output.stdout })
          : Effect.fail(
              new OriginCliError({
                operation: input.operation,
                cwd: input.cwd,
                reason: "failed",
                detail: UNREACHABLE_DETAIL,
              }),
            );
      }),
    );
    return yield* Effect.raceFirst(exchange, Deferred.await(rateLimited));
  });

  const send = (input: OriginApiInput, current: OriginSession) =>
    current.kind === "bearer"
      ? sendWithToken(input, current.token)
      : sendThroughCli(input).pipe(
          // Signed out, the CLI fails without asking Origin, so there is no 401 to notice.
          Effect.tapError((error) =>
            error.reason === "unauthenticated" ? forgetSession(current) : Effect.void,
          ),
        );

  const api: OriginCli["Service"]["api"] = Effect.fn("OriginCli.api")(function* (input, schema) {
    const current = yield* currentSession(input.cwd);
    let response = yield* send(input, current);
    // `origin auth login` may have replaced a refused session; read it again once.
    if (response.status === 401) {
      yield* forgetSession(current);
      response = yield* send(input, yield* currentSession(input.cwd));
    }
    if (!isSuccessStatus(response.status))
      return yield* classifyOriginResponse({
        operation: input.operation,
        cwd: input.cwd,
        ...response,
        now: yield* Clock.currentTimeMillis,
      });
    const body = response.body.trim().length === 0 ? "{}" : response.body;
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
      Effect.mapError(
        (cause) =>
          new OriginCliError({
            operation: input.operation,
            cwd: input.cwd,
            reason: "invalid-response",
            detail: "Cursor Origin returned a response this version cannot read.",
            cause,
          }),
      ),
    );
  });

  const authStatus = (cwd: string) =>
    run({ cwd, operation: "authStatus", args: ORIGIN_AUTH_STATUS_ARGS }).pipe(
      Effect.flatMap((result) => {
        const status = parseOriginAuthStatus(result.stdout);
        if (status !== null) return Effect.succeed(status);
        return Effect.fail(
          result.exitCode !== 0
            ? classifyOriginFailure({ cwd, operation: "authStatus", ...result })
            : new OriginCliError({
                cwd,
                operation: "authStatus",
                reason: "invalid-response",
                detail: "Cursor Origin returned an unreadable auth status.",
              }),
        );
      }),
    );

  // A session's first question is who is signed in, which the CLI answers in most of a second.
  // The session read and the API connection's TLS handshake happen meanwhile, so the request that
  // follows starts warm. The API's root takes no credentials and counts against no limit. A login
  // known to go through the CLI never uses that connection.
  const warmUp = (cwd: string) => {
    const throughCli =
      session !== null && Result.isSuccess(session) && session.success.kind === "cli";
    return Effect.all(
      [
        currentSession(cwd),
        throughCli
          ? Effect.void
          : httpClient
              .execute(HttpClientRequest.get(API_BASE_URL))
              .pipe(Effect.flatMap((r) => r.text)),
      ],
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.timeout(DEFAULT_TIMEOUT_MS), Effect.ignore);
  };

  const viewer: OriginCli["Service"]["viewer"] = Effect.fn("OriginCli.viewer")(function* (cwd) {
    if (viewerAccount !== null && viewerExpiresAt > (yield* Clock.currentTimeMillis))
      return viewerAccount;
    yield* Effect.forkIn(warmUp(cwd), scope);
    // Callers cache the returned account too. Retry once if a 401 invalidated this read.
    for (let attempt = 0; attempt < 2; attempt++) {
      const epoch = sessionEpoch;
      const account = originAccount(yield* authStatus(cwd));
      const now = yield* Clock.currentTimeMillis;
      if (sessionEpoch !== epoch) continue;
      if (account === null)
        return yield* new OriginCliError({
          operation: "viewer",
          cwd,
          reason: "unauthenticated",
          detail: UNAUTHENTICATED_DETAIL,
        });
      viewerAccount = account;
      viewerExpiresAt = now + SESSION_TTL_MS;
      return account;
    }
    return yield* new OriginCliError({
      operation: "viewer",
      cwd,
      reason: "failed",
      detail: "The Cursor Origin session changed. Retry the request.",
    });
  });

  const resolveRepository: OriginCli["Service"]["resolveRepository"] = Effect.fn(
    "OriginCli.resolveRepository",
  )(function* (input) {
    const remoteUrl =
      input.context?.remoteUrl ??
      (yield* host.git.resolvePrimaryRemoteName(input.cwd).pipe(
        Effect.flatMap((remote) => host.git.readConfigValue(input.cwd, `remote.${remote}.url`)),
        Effect.orElseSucceed(() => null),
      ));
    const repository =
      remoteUrl && parseGitRemoteHost(remoteUrl)?.hostname === CURSOR_ORIGIN_GIT_HOST
        ? repositoryPathFromRemoteUrl(remoteUrl)
        : null;
    if (!repository)
      return yield* new OriginCliError({
        operation: "resolveRepository",
        cwd: input.cwd,
        reason: "not-found",
        detail: "This checkout has no Cursor Origin remote.",
      });
    return repository;
  });

  const personalNamespace: OriginCli["Service"]["personalNamespace"] = (cwd) =>
    api(
      { cwd, operation: "personalNamespace", path: "/v1/origin/namespaces" },
      OriginNamespaceListSchema,
    ).pipe(
      Effect.flatMap((list) => {
        const slug = list.namespaces?.find((entry) => entry.namespace.type === "user")?.namespace
          .slug;
        return slug
          ? Effect.succeed(slug)
          : Effect.fail(
              new OriginCliError({
                operation: "personalNamespace",
                cwd,
                reason: "not-found",
                detail:
                  "This Cursor account has no Origin namespace. Claim one at cursor.com/codebase.",
              }),
            );
      }),
    );

  return OriginCli.of({ execute, api, viewer, personalNamespace, resolveRepository });
});

/**
 * Origin answers from a few hundred milliseconds away, so a new TLS connection doubles a request.
 * A keep-alive agent holds idle connections until Origin closes them. Undici would add HTTP/2, but
 * the single-executable CLI cannot resolve its static import.
 */
const httpClientLayer = NodeHttpClient.layerNodeHttpOptions({ keepAlive: true });

export const layer = Layer.effect(OriginCli, make).pipe(Layer.provide(httpClientLayer));
