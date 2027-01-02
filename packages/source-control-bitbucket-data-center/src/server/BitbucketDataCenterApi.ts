import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import { requireSettingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import type { SourceControlProviderInfo } from "@t3tools/contracts/sourceControl";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { API_PROBE_TIMEOUT } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  parseGitRemoteHost,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import { decodeGitRemotePathSeparators } from "@t3tools/shared/git";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { definition, settings as settingsSchema } from "../shared/definition.ts";
import {
  parseHttpClonePath,
  parseTwoSegmentPath,
  parseWebPath,
  type RepositoryAddress,
} from "../shared/repositoryAddress.ts";
import { decodeProblem, page, Repository } from "./bitbucketDataCenterJson.ts";

const NO_REDIRECT: RequestInit = { redirect: "manual" };
const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_PROBLEM_TEXT = 1_000;
const TIMEOUT = "30 seconds";
/** A sweep over many repositories would otherwise reach a company's own server as one burst. */
const CONCURRENCY = 4;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
/** Invalid header values can throw errors that contain the token. */
const HEADER_SAFE = /^[\x21-\x7e]+$/u;

export const NOT_CONFIGURED =
  "Bitbucket Data Center isn't connected. Add your server URL and an HTTP access token in Settings → Source control & issues.";

export class BitbucketDataCenterError extends Schema.TaggedError<BitbucketDataCenterError>()(
  "BitbucketDataCenterError",
  {
    operation: Schema.String,
    reason: Schema.Literals([
      "unauthenticated",
      "forbidden",
      "rate-limited",
      "not-found",
      "conflict",
      "failed",
    ]),
    /** Written for the user: product text, or the short message Bitbucket wrote for them. */
    detail: Schema.String,
    status: Schema.optional(Schema.Int),
    exceptionName: Schema.optional(Schema.String),
    retryAt: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  get userFacingDetail(): string {
    return this.detail;
  }

  override get message(): string {
    return `Bitbucket Data Center failed in ${this.operation}: ${this.detail}`;
  }
}

class Server extends Data.Class<{
  /** Without a trailing slash; includes any path the server is mounted below. */
  readonly baseUrl: string;
  readonly token: string;
}> {}

export interface BitbucketRequest {
  readonly operation: string;
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  /** Below the server URL, starting with `/`. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
  readonly body?: unknown;
  readonly accept?: string;
  readonly maxBytes?: number;
}

export interface BitbucketResponse {
  readonly body: string;
  readonly truncated: boolean;
  /** The user name Bitbucket answered as. */
  readonly viewer: string | null;
}

export interface BitbucketPage<A> {
  readonly items: ReadonlyArray<A>;
  /** Null after the last page. */
  readonly next: number | null;
  /** The user name Bitbucket answered as. */
  readonly viewer: string | null;
}

export class BitbucketDataCenterApi extends Context.Service<
  BitbucketDataCenterApi,
  {
    /** The configured server's URL, or null while Settings name none. */
    readonly baseUrl: Effect.Effect<string | null, BitbucketDataCenterError>;
    readonly viewer: Effect.Effect<string, BitbucketDataCenterError>;
    readonly request: (
      input: BitbucketRequest,
    ) => Effect.Effect<BitbucketResponse, BitbucketDataCenterError>;
    readonly json: <A, I>(
      input: BitbucketRequest,
      schema: Schema.Codec<A, I>,
    ) => Effect.Effect<A, BitbucketDataCenterError>;
    readonly page: <A, I>(
      input: BitbucketRequest,
      schema: Schema.Codec<A, I>,
    ) => Effect.Effect<BitbucketPage<A>, BitbucketDataCenterError>;
    /** Every page, up to a bound that `truncated` reports. */
    readonly pages: <A, I>(
      input: BitbucketRequest,
      schema: Schema.Codec<A, I>,
    ) => Effect.Effect<
      Pick<BitbucketPage<A>, "items" | "viewer"> & { readonly truncated: boolean },
      BitbucketDataCenterError
    >;
    /**
     * The repository a remote names on the configured server, or null when it is elsewhere.
     * `probe` is for a remote that may belong to another service: it gives up on a stalled server early.
     */
    readonly repositoryOfRemote: (
      remoteUrl: string,
      options?: { readonly probe: boolean },
    ) => Effect.Effect<RepositoryAddress | null, BitbucketDataCenterError>;
    readonly recognizeRemote: (
      remoteUrl: string,
    ) => Effect.Effect<SourceControlProviderInfo | null, BitbucketDataCenterError>;
  }
>()("@t3tools/source-control-bitbucket-data-center/server/BitbucketDataCenterApi") {}

/** The server URL as saved, tolerating a missing scheme and trailing slashes. */
function normalizeBaseUrl(value: string): string | null {
  const written = trimAsciiWhitespace(value);
  if (written === "") return null;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//iu.test(written) ? written : `https://${written}`);
  return url?.protocol === "https:" || url?.protocol === "http:"
    ? `${url.origin}${url.pathname.replace(/\/+$/u, "")}`
    : null;
}

const decodeUserName = Option.liftThrowable(decodeURIComponent);

const mountOf = (baseUrl: string) => new URL(baseUrl).pathname.replace(/\/+$/u, "");

function sshEndpoint(
  remoteUrl: string,
): { hostname: string; port: string | null; path: string } | null {
  const hostname = parseGitRemoteHost(remoteUrl)?.hostname;
  if (hostname === undefined) return null;
  const url = /^ssh:\/\//iu.test(remoteUrl)
    ? URL.parse(decodeGitRemotePathSeparators(remoteUrl))
    : null;
  return url === null
    ? { hostname, port: null, path: remoteUrl.slice(remoteUrl.indexOf(":") + 1) }
    : { hostname, port: url.port || null, path: url.pathname };
}

const boundedText = (text: string) => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > MAX_PROBLEM_TEXT ? `${line.slice(0, MAX_PROBLEM_TEXT)}…` : line;
};

/** Bitbucket names the wait in `retry-after`, or only the interval its token bucket refills in. */
function retryAt(headers: Readonly<Record<string, string | undefined>>, now: number) {
  return (
    SourceControlRateLimit.retryAtFromHeader(headers["retry-after"], now) ??
    SourceControlRateLimit.retryAtFromHeader(headers["x-ratelimit-interval-seconds"], now)
  );
}

function problemError(input: {
  readonly operation: string;
  readonly status: number;
  readonly body: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly now: number;
}): BitbucketDataCenterError {
  const { operation, status } = input;
  const problem = decodeProblem(input.body);
  const exceptionName = problem?.exceptionName;
  const written = problem === null ? "" : boundedText(problem.message);
  const make = (reason: BitbucketDataCenterError["reason"], detail: string, at?: number) =>
    new BitbucketDataCenterError({
      operation,
      status,
      reason,
      detail,
      ...(exceptionName === undefined ? {} : { exceptionName }),
      ...(at === undefined ? {} : { retryAt: at }),
    });
  // Bitbucket answers 401 both to a rejected token and to an accepted one without permission.
  if (status === 401 && exceptionName?.endsWith(".AuthorisationException") !== true) {
    return make(
      "unauthenticated",
      "Bitbucket rejected the HTTP access token. It may have expired or been revoked. Save a new one in Settings → Source control & issues.",
    );
  }
  if (status === 401 || status === 403) {
    return make("forbidden", written || "Your Bitbucket account can't access this.");
  }
  if (status === 429) {
    return make(
      "rate-limited",
      "Bitbucket's rate limit was reached. Try again later.",
      retryAt(input.headers, input.now),
    );
  }
  if (status === 404) return make("not-found", written || "Bitbucket did not find this.");
  if (status === 409) return make("conflict", written || "Bitbucket refused this change.");
  if (status >= 300 && status < 400) {
    return make(
      "failed",
      "The server redirected the request to another address. Check the server URL in Settings → Source control & issues.",
    );
  }
  return make("failed", written || `Bitbucket returned HTTP ${status}.`);
}

const timedOut = (operation: string, cause: unknown) =>
  Effect.fail(
    new BitbucketDataCenterError({
      operation,
      reason: "failed",
      detail: "Bitbucket did not answer in time.",
      cause,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const host = yield* SourceControlHost.SourceControlHost;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
  const slots = yield* Semaphore.make(CONCURRENCY);

  const readSettings = host.settings.getWithSecrets(definition.kind).pipe(
    // Logged without its cause, and not passed on: a decode error can quote a hand-edited token.
    Effect.tapError(({ operation }) =>
      Effect.logWarning("failed to read Bitbucket Data Center settings", { operation }),
    ),
    Effect.mapError(
      () =>
        new BitbucketDataCenterError({
          operation: "readSettings",
          reason: "failed",
          detail: "The Bitbucket Data Center settings could not be read.",
        }),
    ),
    Effect.map((settings) => ({
      saved: readSourceControlHostSettings(
        settingsSchema,
        settings.sourceControlHosts[definition.kind],
      ),
      secretProviders: settings.secretProviders,
    })),
  );

  const baseUrl = readSettings.pipe(Effect.map(({ saved }) => normalizeBaseUrl(saved.serverUrl)));

  const requireServer = Effect.fn("BitbucketDataCenterApi.requireServer")(function* (
    operation: string,
  ) {
    const { saved, secretProviders } = yield* readSettings;
    const configured = normalizeBaseUrl(saved.serverUrl);
    const token = yield* requireSettingsSecretLiteral(saved.accessToken, secretProviders).pipe(
      Effect.mapError(
        (error) =>
          new BitbucketDataCenterError({
            operation,
            reason: "unauthenticated",
            // Fixed text naming the secret provider, never the secret or its reference.
            detail: error.message,
            cause: error,
          }),
      ),
    );
    if (configured === null || !HEADER_SAFE.test(token)) {
      return yield* new BitbucketDataCenterError({
        operation,
        reason: "unauthenticated",
        detail: NOT_CONFIGURED,
      });
    }
    return new Server({ baseUrl: configured, token });
  });

  // The token goes only below the configured server URL: paths come from this package, and a
  // redirect is followed by hand and only for a read that stays there.
  const send = Effect.fnUntraced(function* (server: Server, input: BitbucketRequest) {
    const method = input.method ?? "GET";
    const start = new URL(`${server.baseUrl}${input.path}`);
    for (const [name, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined) start.searchParams.append(name, String(value));
    }
    let url = start.href;
    for (let redirects = 0; ; redirects += 1) {
      const bare = HttpClientRequest.make(method)(url).pipe(
        HttpClientRequest.accept(input.accept ?? "application/json"),
        HttpClientRequest.bearerToken(server.token),
        // Bitbucket refuses a write that could have come from a browser form without this.
        HttpClientRequest.setHeader("x-atlassian-token", "no-check"),
      );
      const response = yield* httpClient
        .execute(
          input.body === undefined ? bare : bare.pipe(HttpClientRequest.bodyJsonUnsafe(input.body)),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
          Effect.mapError(
            (cause) =>
              new BitbucketDataCenterError({
                operation: input.operation,
                reason: "failed",
                detail: `Could not reach Bitbucket at ${new URL(server.baseUrl).host}.`,
                cause,
              }),
          ),
        );
      const location = response.headers.location;
      const target =
        method === "GET" && response.status >= 300 && response.status < 400 && location
          ? URL.parse(location, url)
          : null;
      if (
        target === null ||
        redirects >= MAX_REDIRECTS ||
        target.username !== "" ||
        target.password !== "" ||
        !`${target.origin}${target.pathname}`.startsWith(`${server.baseUrl}/rest/`)
      ) {
        return response;
      }
      url = target.href;
    }
  });

  const requestOn = Effect.fn("BitbucketDataCenterApi.request")(
    function* (server: Server, input: BitbucketRequest) {
      const method = input.method ?? "GET";
      yield* Effect.annotateCurrentSpan({
        "bitbucket.operation": input.operation,
        "http.request.method": method,
      });
      const key = { provider: definition.kind, host: new URL(server.baseUrl).host };
      const interactive = yield* SourceControlRateLimit.Interactive;
      // Background reads honor a pause; writes and interactive reads have a user waiting on them.
      const lease = yield* limits.check(key, { allowPaused: interactive || method !== "GET" }).pipe(
        Effect.mapError(
          (error) =>
            new BitbucketDataCenterError({
              operation: input.operation,
              reason: "rate-limited",
              detail: error.detail,
              retryAt: error.retryAt,
            }),
        ),
      );
      const response = yield* send(server, input);
      const collected = yield* collectUint8StreamText({
        stream: response.stream,
        maxBytes: input.maxBytes ?? MAX_RESPONSE_BYTES,
      }).pipe(
        // Many writes answer 204, and proxies refuse without a word; the status still counts.
        Effect.catchIf(
          (error) => error.reason._tag === "EmptyBodyError",
          () => Effect.succeed({ text: "", truncated: false }),
        ),
        Effect.mapError(
          (cause) =>
            new BitbucketDataCenterError({
              operation: input.operation,
              reason: "failed",
              status: response.status,
              detail: "Bitbucket's response ended early.",
              cause,
            }),
        ),
      );
      if (response.status < 200 || response.status >= 300) {
        const error = problemError({
          operation: input.operation,
          status: response.status,
          body: collected.text,
          headers: response.headers,
          now: yield* Clock.currentTimeMillis,
        });
        if (error.reason === "rate-limited") {
          yield* limits.recordRateLimit({ ...key, lease, retryAt: error.retryAt });
        }
        return yield* error;
      }
      yield* limits.recordSuccess({ ...key, lease });
      const viewer = response.headers["x-ausername"];
      return {
        body: collected.text,
        truncated: collected.truncated,
        viewer: viewer ? Option.getOrElse(decodeUserName(viewer), () => viewer) : null,
      } satisfies BitbucketResponse;
    },
    (effect, _server, input) =>
      slots.withPermit(
        effect.pipe(
          Effect.scoped,
          Effect.timeout(TIMEOUT),
          Effect.catchTags({ TimeoutError: (cause) => timedOut(input.operation, cause) }),
        ),
      ),
  );

  const request: BitbucketDataCenterApi["Service"]["request"] = (input) =>
    requireServer(input.operation).pipe(Effect.flatMap((server) => requestOn(server, input)));

  const decode = <A, I>(operation: string, schema: Schema.Codec<A, I>, body: string) =>
    Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
      Effect.mapError(
        (cause) =>
          new BitbucketDataCenterError({
            operation,
            reason: "failed",
            detail:
              "Bitbucket sent a response T3 Code could not read. Check that the server URL in Settings is the address of Bitbucket itself.",
            cause,
          }),
      ),
    );

  const json: BitbucketDataCenterApi["Service"]["json"] = (input, schema) =>
    request(input).pipe(Effect.flatMap(({ body }) => decode(input.operation, schema, body)));

  const readPage: BitbucketDataCenterApi["Service"]["page"] = (input, schema) =>
    request(input).pipe(
      Effect.flatMap(({ body, viewer }) =>
        decode(input.operation, page(schema), body).pipe(
          Effect.map(({ values, isLastPage, nextPageStart }) => ({
            items: values,
            next: isLastPage === true ? null : (nextPageStart ?? null),
            viewer,
          })),
        ),
      ),
    );

  const pages: BitbucketDataCenterApi["Service"]["pages"] = Effect.fnUntraced(function* <A, I>(
    input: BitbucketRequest,
    schema: Schema.Codec<A, I>,
  ) {
    const items: Array<A> = [];
    let start = 0;
    let viewer: string | null = null;
    for (let count = 0; count < MAX_PAGES; count += 1) {
      const current = yield* readPage(
        { ...input, query: { limit: PAGE_SIZE, ...input.query, start } },
        schema,
      );
      items.push(...current.items);
      viewer = current.viewer;
      if (current.next === null) return { items, viewer, truncated: false };
      start = current.next;
    }
    return { items, viewer, truncated: true };
  });

  // Only a repository's clone links name the SSH endpoint, which may be on another host name.
  const sshEndpoints = yield* Cache.makeWith(
    (server: Server) =>
      requestOn(server, {
        operation: "readSshEndpoint",
        path: "/rest/api/latest/repos",
        query: { limit: 1 },
      }).pipe(
        Effect.flatMap(({ body }) => decode("readSshEndpoint", page(Repository), body)),
        Effect.map(({ values }) => {
          const href = values[0]?.links.clone?.find(({ name }) => name === "ssh")?.href;
          return href === undefined ? null : sshEndpoint(href);
        }),
      ),
    {
      capacity: 4,
      timeToLive: (exit) =>
        Exit.isFailure(exit)
          ? Duration.zero
          : exit.value === null
            ? Duration.minutes(1)
            : Duration.hours(1),
    },
  );

  const repositoryOfRemote: BitbucketDataCenterApi["Service"]["repositoryOfRemote"] = Effect.fn(
    "BitbucketDataCenterApi.repositoryOfRemote",
  )(function* (written, options) {
    const remoteUrl = written.trim();
    const configured = yield* baseUrl;
    if (configured === null) return null;
    const base = new URL(configured);
    if (!isSshRemoteUrl(remoteUrl)) {
      const url = URL.parse(remoteUrl);
      if (url === null || url.host.toLowerCase() !== base.host.toLowerCase()) return null;
      const repository = parseHttpClonePath(url.pathname) ?? parseWebPath(url.pathname);
      return repository?.mount.toLowerCase() === mountOf(configured).toLowerCase()
        ? repository
        : null;
    }
    const remote = sshEndpoint(remoteUrl);
    const repository = remote && parseTwoSegmentPath(remote.path);
    if (!remote || !repository) return null;
    const onWebHost = remote.hostname === base.hostname.toLowerCase();
    // Without a port in the remote, `~/.ssh/config` may set it.
    if (onWebHost && remote.port === null) return repository;
    const readEndpoint = requireServer("readSshEndpoint").pipe(
      Effect.flatMap((server) => Cache.get(sshEndpoints, server)),
    );
    // The web host is the configured server's own, so an unreadable port does not disown it.
    const endpoint = yield* onWebHost
      ? readEndpoint.pipe(Effect.orElseSucceed(() => null))
      : options?.probe === true
        ? // Forked so that a late answer still fills the cache for the next lookup.
          Effect.forkIn(readEndpoint, scope, { startImmediately: true }).pipe(
            Effect.flatMap(Fiber.join),
            Effect.timeout(API_PROBE_TIMEOUT),
            Effect.catchTags({ TimeoutError: (cause) => timedOut("readSshEndpoint", cause) }),
          )
        : readEndpoint;
    if (endpoint === null) return onWebHost ? repository : null;
    return (onWebHost || endpoint.hostname === remote.hostname) &&
      (remote.port === null || remote.port === (endpoint.port ?? "22"))
      ? repository
      : null;
  });

  return BitbucketDataCenterApi.of({
    baseUrl,
    viewer: request({
      operation: "getViewer",
      path: "/rest/api/latest/application-properties",
    }).pipe(
      Effect.filterOrFail(
        (response): response is BitbucketResponse & { readonly viewer: string } =>
          response.viewer !== null,
        () =>
          new BitbucketDataCenterError({
            operation: "getViewer",
            // This page also answers signed-out readers.
            reason: "unauthenticated",
            detail:
              "Bitbucket did not say which account the HTTP access token belongs to. Check the server URL and token in Settings → Source control & issues.",
          }),
      ),
      Effect.map(({ viewer }) => viewer),
    ),
    request,
    json,
    page: readPage,
    pages,
    repositoryOfRemote,
    recognizeRemote: Effect.fn("BitbucketDataCenterApi.recognizeRemote")(function* (remoteUrl) {
      const configured = yield* baseUrl;
      return configured !== null && (yield* repositoryOfRemote(remoteUrl, { probe: true })) !== null
        ? { kind: definition.kind, name: definition.label, baseUrl: configured }
        : null;
    }),
  });
});

export const layer = Layer.effect(BitbucketDataCenterApi, make);
