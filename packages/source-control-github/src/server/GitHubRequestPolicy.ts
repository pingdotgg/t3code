import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";

const DEFAULT_TIMEOUT = Duration.seconds(30);
/** GitHub's secondary limits penalize concurrent bursts. */
const CONCURRENCY = 8;
const REQUEST_HEADERS = { "x-github-api-version": "2022-11-28", "user-agent": "t3code" };

/** Pin requests to this host's credential across account switches. Keep it out of RPCs/cache keys. */
export const PinnedGitHubCredential = Context.Reference<{
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly credentialFingerprint: string;
  readonly source?: GitHubCredentials.GitHubCredentialSource;
  readonly account?: string;
} | null>("@t3tools/source-control-github/server/GitHubRequestPolicy/PinnedGitHubCredential", {
  defaultValue: () => null,
});

/**
 * Which repository the requests inside are about, set by `withRepositoryAccount`, and the
 * credential chosen for it there; GraphQL batches split by its fingerprint so one batch never
 * mixes two credentials' lookups.
 */
export const GitHubCredentialRepository = Context.Reference<{
  readonly host: string;
  readonly repository: string;
  readonly held: GitHubHeldCredential | undefined;
} | null>("@t3tools/source-control-github/server/GitHubRequestPolicy/GitHubCredentialRepository", {
  defaultValue: () => null,
});

export class GitHubApiRequestError extends Schema.TaggedError<GitHubApiRequestError>()(
  "GitHubApiRequestError",
  { host: Schema.String, operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not reach GitHub at ${this.host}.`;
  }
}

export function refusedCredentialMessage(
  host: string,
  credential?: GitHubCredentials.GitHubCredentialSource,
): string {
  if (credential === "settings") return GitHubCredentials.savedTokenRefusedDetail(host);
  // It outranks the gh login and the account in Settings, and is read once at startup.
  if (credential === "env") {
    return `GitHub refused the server's environment token for ${host}. Replace or unset it, then restart the server.`;
  }
  return `GitHub refused the credential for ${host}. Run \`gh auth login --hostname ${host}\`, or check the account in Settings → Source control & issues.`;
}

export class GitHubApiAuthenticationError extends Schema.TaggedError<GitHubApiAuthenticationError>()(
  "GitHubApiAuthenticationError",
  {
    host: Schema.String,
    operation: Schema.String,
    /** The source of the refused credential, when known. */
    credential: Schema.optionalKey(GitHubCredentials.GitHubCredentialSource),
  },
) {
  override get message(): string {
    return refusedCredentialMessage(this.host, this.credential);
  }
}

export class GitHubApiRateLimitError extends Schema.TaggedError<GitHubApiRateLimitError>()(
  "GitHubApiRateLimitError",
  {
    host: Schema.String,
    operation: Schema.String,
    retryAt: Schema.optionalKey(Schema.Finite),
    resource: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return "GitHub API rate limit exceeded.";
  }
}

export class GitHubApiNotFoundError extends Schema.TaggedError<GitHubApiNotFoundError>()(
  "GitHubApiNotFoundError",
  {
    host: Schema.String,
    operation: Schema.String,
    githubErrors: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The source of the credential the refused request carried, when known. */
    credential: Schema.optionalKey(GitHubCredentials.GitHubCredentialSource),
    /** The login that credential belongs to, when known. */
    account: Schema.optionalKey(Schema.String),
    /** GitHub read the repository and missed something in it, so the credential is not why. */
    repositoryVisible: Schema.optionalKey(Schema.Boolean),
  },
) {
  /** Which credential was refused and where to change it; none when it read the repository. */
  get accessHint(): string | undefined {
    return this.repositoryVisible === true
      ? undefined
      : GitHubCredentials.credentialAccessHint({
          host: this.host,
          source: this.credential,
          account: this.account,
        });
  }

  /** What is missing, for a caller that knows the credential can read the repository. */
  get withinRepository(): string {
    return `GitHub could not find the requested resource.${this.said}`;
  }

  private get said(): string {
    return this.githubErrors !== undefined && this.githubErrors.length > 0
      ? ` GitHub said: ${this.githubErrors.join("; ")}`
      : "";
  }

  override get message(): string {
    const hint = this.accessHint;
    return hint === undefined
      ? this.withinRepository
      : `GitHub could not find the requested resource, or the credential cannot see it.${this.said} ${hint} ${GitHubCredentials.ACCESS_HINT_STAKES}`;
  }
}

export class GitHubApiResponseError extends Schema.TaggedError<GitHubApiResponseError>()(
  "GitHubApiResponseError",
  {
    host: Schema.String,
    operation: Schema.String,
    status: Schema.Int,
    githubErrors: Schema.optionalKey(Schema.Array(Schema.String)),
    githubErrorTypes: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String))),
  },
) {
  override get message(): string {
    return this.githubErrors !== undefined && this.githubErrors.length > 0
      ? `GitHub returned an error: ${this.githubErrors.join("; ")}`
      : `GitHub returned HTTP ${this.status}.`;
  }
}

/** GraphQL reports a refusal as typed errors on an HTTP 200. */
export const isForbiddenResponse = (error: GitHubApiResponseError): boolean =>
  error.status === 403 ||
  (error.githubErrorTypes?.includes("FORBIDDEN") === true &&
    error.githubErrorTypes.every((type) => type === "FORBIDDEN" || type === "NOT_FOUND"));

export type GitHubApiError =
  | GitHubCredentials.GitHubCredentialUnavailableError
  | GitHubAppSignIn.GitHubAppSessionError
  | GitHubApiRequestError
  | GitHubApiAuthenticationError
  | GitHubApiRateLimitError
  | GitHubApiNotFoundError
  | GitHubApiResponseError
  | SourceControlRateLimit.SourceControlRateLimitPausedError;

export function gitHubApiUrls(host: string): { readonly rest: string; readonly graphql: string } {
  const normalized = normalizeHost(host);
  if (normalized === "github.com") {
    return { rest: "https://api.github.com", graphql: "https://api.github.com/graphql" };
  }
  if (normalized.endsWith(".ghe.com")) {
    return {
      rest: `https://api.${normalized}`,
      graphql: `https://api.${normalized}/graphql`,
    };
  }
  return { rest: `https://${normalized}/api/v3`, graphql: `https://${normalized}/api/graphql` };
}

function rateLimitAttributes(
  headers: Readonly<Record<string, string | undefined>>,
): Record<string, number | string> {
  const attributes: Record<string, number | string> = {};
  for (const [header, name] of [
    ["x-ratelimit-limit", "github.ratelimit.limit"],
    ["x-ratelimit-remaining", "github.ratelimit.remaining"],
    ["x-ratelimit-used", "github.ratelimit.used"],
    ["x-ratelimit-reset", "github.ratelimit.reset"],
  ] as const) {
    const value = Number(headers[header]);
    if (headers[header] !== undefined && Number.isFinite(value)) attributes[name] = value;
  }
  const resource = headers["x-ratelimit-resource"];
  if (resource !== undefined) attributes["github.ratelimit.resource"] = resource;
  return attributes;
}

function retryAtFrom(
  headers: Readonly<Record<string, string | undefined>>,
  now: number,
): number | undefined {
  const fromRetryAfter = SourceControlRateLimit.retryAtFromHeader(headers["retry-after"], now);
  if (fromRetryAfter !== undefined) return fromRetryAfter;
  const reset = Number(headers["x-ratelimit-reset"]) * 1_000;
  return Number.isFinite(reset) && reset > now ? reset : undefined;
}

/**
 * HTTP 200 GraphQL rate limits use RATE_LIMITED or untyped errors with quota headers. A 403 is a
 * limit only when its quota, body or GraphQL errors name one (older hosts say "abuse detection
 * mechanism"): a proxy in front of GitHub Enterprise can refuse with `Retry-After` alone.
 */
export function rateLimitTag(input: {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly graphqlErrors?: ReadonlyArray<{ readonly type?: unknown; readonly message?: unknown }>;
  readonly body?: string;
}): "RateLimited" | "SecondaryRateLimited" | undefined {
  const { status, headers, graphqlErrors: errors } = input;
  const limited =
    status === 429 ||
    (errors !== undefined &&
      (headers["x-ratelimit-remaining"] === "0" ||
        errors.some(
          (error) =>
            error.type === "RATE_LIMITED" ||
            (typeof error.message === "string" &&
              /rate limit (already )?exceeded/i.test(error.message)),
        ))) ||
    (status === 403 &&
      (headers["x-ratelimit-remaining"] === "0" ||
        namesLimit(input.body) ||
        (errors ?? []).some((error) => namesLimit(error.message))));
  if (!limited) return undefined;
  const secondary = (text: unknown) =>
    typeof text === "string" && /secondary rate limit|abuse detection mechanism/i.test(text);
  return headers["retry-after"] !== undefined ||
    secondary(input.body) ||
    errors?.some((error) => secondary(error.message))
    ? "SecondaryRateLimited"
    : "RateLimited";
}

function namesLimit(text: unknown): boolean {
  return typeof text === "string" && /rate limit|abuse detection mechanism/i.test(text);
}

export type GitHubAnswer<A> = {
  readonly status: number | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
} & (
  | {
      readonly _tag: "Ok";
      readonly value: A;
      /** GitHub left part of the answer out as not found or forbidden for this credential. */
      readonly withheld?: boolean;
    }
  | { readonly _tag: "RateLimited" | "SecondaryRateLimited" | "Unauthorized" | "NotFound" }
  | { readonly _tag: "Failed"; readonly messages?: ReadonlyArray<string> | undefined }
);

export interface GitHubRequest {
  readonly host: string;
  readonly operation: string;
  /** The quota the request spends: `core` for REST, `graphql` for GraphQL. */
  readonly resource: string;
  readonly anonymous?: "prefer" | "fallback" | undefined;
  readonly allowReserve: boolean;
  /** Covers sending and reading the answer. Defaults to 30 seconds. */
  readonly timeout?: Duration.Input | undefined;
}

/** REST/GraphQL share credentials, slots, quota reserves and host-wide pauses. */
export class GitHubRequestPolicy extends Context.Service<
  GitHubRequestPolicy,
  {
    /**
     * send receives auth/version headers and where the credential they carry came from; its
     * failures pass through unchanged.
     */
    readonly request: <A, E, R>(
      input: GitHubRequest,
      send: (
        headers: Readonly<Record<string, string>>,
        held: GitHubCredentialOrigin & { readonly fingerprint: string },
      ) => Effect.Effect<GitHubAnswer<A>, E, R>,
    ) => Effect.Effect<A, E | GitHubApiError, R>;
    /**
     * The credential requests to `host` use: a token saved in Settings, else the app sign-in,
     * else `GH_TOKEN` or `gh`. `personal` skips the app, for repositories it cannot reach.
     * `repository` (`owner/name`, or just an owner) picks the `gh` login Settings choose for it;
     * one with its own owner or repository rule skips the app too, since the rule names who acts.
     */
    readonly credential: (
      host: string,
      options?: { readonly personal?: boolean; readonly repository?: string | null },
    ) => Effect.Effect<GitHubHeldCredential, GitHubApiError>;
    /** The app sign-in's own credential, whatever else outranks it; none when not signed in. */
    readonly appCredential: (
      host: string,
    ) => Effect.Effect<Option.Option<GitHubHeldCredential>, GitHubAppSignIn.GitHubAppSessionError>;
    /**
     * Runs `effect` as the account Settings choose for `repository` (`owner/name`, or an owner).
     * A pinned credential still wins, and so does a repository set further out: a fork read
     * while checking out its pull request uses the account of the repository it targets.
     */
    readonly withRepositoryAccount: <A, E, R>(
      input: { readonly host: string; readonly repository: string | null },
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * The fingerprint of the credential `repository` is read with on `host`, after any chosen
     * login `gh` no longer holds gave way; empty when there is none, which the read then reports.
     */
    readonly credentialScope: (host: string, repository: string) => Effect.Effect<string>;
    /** Whether a background read would go out now, past both quota reserves and any pause. */
    readonly admitsRead: (host: string, repository: string) => Effect.Effect<boolean>;
  }
>()("@t3tools/source-control-github/server/GitHubRequestPolicy") {}

/** Where a credential came from and whose it is: safe to put in an error, unlike the token. */
export interface GitHubCredentialOrigin {
  readonly source?: GitHubCredentials.GitHubCredentialSource;
  readonly account?: string;
}

const originOf = (held: GitHubCredentialOrigin): GitHubCredentialOrigin => ({
  ...(held.source === undefined ? {} : { source: held.source }),
  ...(held.account === undefined ? {} : { account: held.account }),
});

export interface GitHubHeldCredential {
  readonly source?: GitHubCredentials.GitHubCredentialSource;
  readonly account?: string;
  readonly token: Redacted.Redacted<string>;
  readonly fingerprint: string;
}

interface ChosenCredential extends GitHubHeldCredential {
  readonly fromApp: boolean;
}

/**
 * The app reaches only repositories where it is installed. A not-found or "not accessible by
 * integration" answer to its token is worth one more try with the user's own credential.
 */
function refusedToApp<A>(answer: GitHubAnswer<A>): boolean {
  switch (answer._tag) {
    case "NotFound":
      return true;
    case "Ok":
      return answer.withheld === true;
    case "Failed":
      return (
        answer.status === 403 &&
        (answer.messages ?? []).some((message) => /not accessible by integration/i.test(message))
      );
    default:
      return false;
  }
}

const isLimit = Schema.is(
  Schema.Union([GitHubApiRateLimitError, SourceControlRateLimit.SourceControlRateLimitPausedError]),
);
const isDenied = Schema.is(Schema.Union([GitHubApiNotFoundError, GitHubApiAuthenticationError]));
const isResponseError = Schema.is(GitHubApiResponseError);

export const primaryLimit = (error: unknown, resource: "graphql" | "core") =>
  isLimit(error) && error.resource === resource;

export const canReadAnonymously = (error: GitHubApiError) =>
  error._tag === "GitHubCliMissingError" ||
  (error._tag === "GitHubNotSignedInError" && error.account === undefined);

/** @public */
export const make = Effect.gen(function* () {
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const appSignIn = yield* GitHubAppSignIn.GitHubAppSignIn;
  const quota = yield* GitHubQuota.GitHubQuota;
  const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
  const slots = yield* Semaphore.make(CONCURRENCY);

  const personalCredential = (host: string, repository: string | null) =>
    credentials.get(host, repository).pipe(
      Effect.map((held): ChosenCredential => ({
        token: held.token,
        fingerprint: held.fingerprint,
        ...originOf(held),
        fromApp: false,
      })),
    );

  const appCredential: GitHubRequestPolicy["Service"]["appCredential"] = Effect.fn(
    "GitHubRest.appCredential",
  )(function* (host) {
    const token = yield* appSignIn.token(normalizeHost(host));
    if (Option.isNone(token)) return Option.none();
    return Option.some({
      source: "app" as const,
      token: Redacted.make(token.value),
      fingerprint: yield* credentials.fingerprint(normalizeHost(host), token.value),
    });
  });

  const choose = Effect.fn("GitHubRest.credential")(function* (
    host: string,
    personal: boolean,
    explicitRepository: string | null | undefined,
  ) {
    const pinned = yield* PinnedGitHubCredential;
    if (pinned !== null) {
      if (pinned.host !== host) {
        return yield* new GitHubApiAuthenticationError({ host, operation: "credential" });
      }
      return {
        token: pinned.token,
        fingerprint: pinned.credentialFingerprint,
        ...originOf(pinned),
        fromApp: false,
      } satisfies ChosenCredential;
    }
    const selected = yield* GitHubCredentialRepository;
    const scoped = selected?.host === host ? selected : null;
    if (explicitRepository == null && scoped?.held !== undefined && !personal) {
      return { ...scoped.held, fromApp: scoped.held.source === "app" } satisfies ChosenCredential;
    }
    const repository = explicitRepository ?? scoped?.repository ?? null;
    const saved = yield* credentials.saved(host);
    if (Option.isSome(saved)) {
      return {
        token: saved.value.token,
        fingerprint: saved.value.fingerprint,
        source: saved.value.source,
        fromApp: false,
      };
    }
    // An owner or repository rule names who acts, so the login it picked outranks the app.
    const ruled =
      repository !== null &&
      !personal &&
      (yield* Effect.option(credentials.get(host, repository))).pipe(
        Option.exists((own) => own.ruled === true),
      );
    if (personal || ruled) return yield* personalCredential(host, repository);
    const app = yield* Effect.result(appCredential(host));
    // An app session that cannot refresh right now steps aside for the user's own credential.
    if (Result.isFailure(app)) {
      return yield* personalCredential(host, repository).pipe(Effect.mapError(() => app.failure));
    }
    if (Option.isNone(app.success)) return yield* personalCredential(host, repository);
    return { ...app.success.value, fromApp: true } satisfies ChosenCredential;
  });

  const credential: GitHubRequestPolicy["Service"]["credential"] = (host, options) =>
    choose(normalizeHost(host), options?.personal === true, options?.repository).pipe(
      Effect.map((held) => ({
        token: held.token,
        fingerprint: held.fingerprint,
        ...originOf(held),
      })),
    );

  const credentialScope: GitHubRequestPolicy["Service"]["credentialScope"] = (host, repository) =>
    credential(host, { repository }).pipe(
      Effect.map((held) => held.fingerprint),
      Effect.orElseSucceed(() => ""),
    );

  // Sends nothing, so it adds no span of its own.
  const admitsRead: GitHubRequestPolicy["Service"]["admitsRead"] = Effect.fnUntraced(
    function* (input, repository) {
      const host = normalizeHost(input);
      const held = yield* credential(host, { repository });
      // The app can hand a read over to the user's own credential, which has a quota of its own.
      if (held.source === "app") return false;
      const scope = (yield* SourceControlRateLimit.CredentialScope) || held.fingerprint;
      const key = { provider: SourceControlProviderKind.make("github"), host };
      yield* Effect.all(
        [quota.admit(host, "graphql"), quota.admit(host, "core"), limits.check(key)],
        { discard: true },
      ).pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, scope));
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  // Runs around every repository read, so it adds no span of its own.
  const withRepositoryAccount: GitHubRequestPolicy["Service"]["withRepositoryAccount"] =
    Effect.fnUntraced(function* <A, E, R>(
      input: { readonly host: string; readonly repository: string | null },
      effect: Effect.Effect<A, E, R>,
    ) {
      const host = normalizeHost(input.host);
      if (input.repository === null || (yield* GitHubCredentialRepository)?.host === host) {
        return yield* effect;
      }
      const held = yield* choose(host, false, input.repository).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      return yield* effect.pipe(
        Effect.provideService(GitHubCredentialRepository, {
          host,
          repository: input.repository,
          held,
        }),
      );
    });

  // The REST/GraphQL transport span owns request and quota metadata.
  const request: GitHubRequestPolicy["Service"]["request"] = Effect.fnUntraced(function* <A, E, R>(
    input: GitHubRequest,
    send: (
      headers: Readonly<Record<string, string>>,
      held: GitHubCredentialOrigin & { readonly fingerprint: string },
    ) => Effect.Effect<GitHubAnswer<A>, E, R>,
  ) {
    const host = normalizeHost(input.host);
    const context = { host, operation: input.operation };
    yield* Effect.annotateCurrentSpan({
      "github.host": host,
      "github.operation": input.operation,
    });
    const scope = yield* SourceControlRateLimit.CredentialScope;
    const key = { provider: SourceControlProviderKind.make("github"), host };

    const chosen = yield* Effect.result(choose(host, false, undefined));
    const anonymous =
      host === "github.com" && input.resource === "core" ? input.anonymous : undefined;
    if (Result.isFailure(chosen) && (!anonymous || !canReadAnonymously(chosen.failure))) {
      return yield* chosen.failure;
    }

    // Settlement annotates the request span with status and rate-limit attributes.
    const settle = Effect.fnUntraced(function* (
      lease: number,
      answer: GitHubAnswer<A>,
      held: ChosenCredential | null,
    ) {
      const exhausted = yield* quota.observe(host, answer.headers);
      yield* Effect.annotateCurrentSpan({
        ...(answer.status === undefined ? {} : { "http.response.status_code": answer.status }),
        ...rateLimitAttributes(answer.headers),
      });
      switch (answer._tag) {
        case "Ok":
          yield* limits.recordSuccess({ ...key, lease });
          return answer.value;
        case "SecondaryRateLimited":
        case "RateLimited": {
          const retryAt = retryAtFrom(answer.headers, yield* Clock.currentTimeMillis);
          // Only a confirmed primary limit is fully enforced by quota.admit.
          const primary = answer._tag === "RateLimited" && exhausted === input.resource;
          if (!primary) yield* limits.recordRateLimit({ ...key, lease, retryAt });
          yield* Effect.annotateCurrentSpan({
            "github.rate_limited": true,
            ...(retryAt === undefined ? {} : { "github.retry_at": retryAt }),
          });
          return yield* new GitHubApiRateLimitError({
            ...context,
            ...(primary ? { resource: input.resource } : {}),
            ...(retryAt === undefined ? {} : { retryAt }),
          });
        }
        case "Unauthorized":
          // The source may hold a newer token than the one that was refused.
          if (held === null) return yield* new GitHubApiAuthenticationError(context);
          yield* appSignIn.invalidate(host, Redacted.value(held.token));
          yield* credentials.invalidate(host);
          return yield* new GitHubApiAuthenticationError({
            ...context,
            ...(held.source === undefined ? {} : { credential: held.source }),
          });
        case "NotFound":
          // GitHub hides private repositories behind a 404. Preserve the sign-in prompt.
          if (Result.isFailure(chosen)) return yield* chosen.failure;
          return yield* new GitHubApiNotFoundError({
            ...context,
            ...(held?.source === undefined ? {} : { credential: held.source }),
            ...(held?.account === undefined ? {} : { account: held.account }),
          });
        case "Failed":
          return yield* new GitHubApiResponseError({
            ...context,
            status: answer.status ?? 200,
            ...(answer.messages === undefined ? {} : { githubErrors: answer.messages }),
          });
      }
    });

    /** One send under `held`; `Retry` hands an app-refused request to the user's credential. */
    const attempt = (held: ChosenCredential | null) =>
      slots
        .withPermit(
          Effect.gen(function* () {
            const allowReserve = input.allowReserve && (held !== null || Result.isFailure(chosen));
            const lease = yield* quota.admit(host, input.resource, { allowReserve }).pipe(
              Effect.andThen(limits.check(key, allowReserve ? { allowPaused: true } : undefined)),
              Effect.tapError((paused) =>
                Effect.annotateCurrentSpan({
                  "github.paused": true,
                  "github.retry_at": paused.retryAt,
                }),
              ),
            );
            // One deadline covers the headers and the body: a host that answers headers and then
            // stalls must not hold a shared slot for undici's own five-minute body timeout.
            const answer = yield* send(
              held === null
                ? REQUEST_HEADERS
                : { ...REQUEST_HEADERS, authorization: `Bearer ${Redacted.value(held.token)}` },
              held === null
                ? { fingerprint: "anonymous" }
                : { ...originOf(held), fingerprint: held.fingerprint },
            ).pipe(
              Effect.timeoutOrElse({
                duration: input.timeout ?? DEFAULT_TIMEOUT,
                orElse: () =>
                  Effect.fail(
                    new GitHubApiRequestError({ ...context, cause: new Cause.TimeoutError() }),
                  ),
              }),
            );
            if (held?.fromApp && refusedToApp(answer)) {
              const personal = yield* Effect.option(
                personalCredential(host, (yield* GitHubCredentialRepository)?.repository ?? null),
              );
              if (Option.isSome(personal)) {
                yield* quota.observe(host, answer.headers);
                yield* limits.recordSuccess({ ...key, lease });
                yield* Effect.annotateCurrentSpan({ "github.app_refused": true });
                return { _tag: "Retry", with: personal.value } as const;
              }
            }
            return { _tag: "Done", value: yield* settle(lease, answer, held) } as const;
          }),
        )
        // The rate-limit scope follows the credential, so a pause on one account never blocks another.
        .pipe(
          Effect.provideService(
            SourceControlRateLimit.CredentialScope,
            held === null ? "anonymous" : scope || held.fingerprint,
          ),
        );

    // Public metadata can fall back to the selected account, then an app refusal to a personal login.
    const account = Result.isSuccess(chosen) ? chosen.success : null;
    let held = anonymous === "prefer" ? null : account;
    while (true) {
      const outcome = yield* attempt(held).pipe(
        Effect.catchIf(
          (error) =>
            held === null &&
            account !== null &&
            (isDenied(error) ||
              (isResponseError(error) && error.status === 403) ||
              primaryLimit(error, "core")),
          () => Effect.succeed({ _tag: "Retry", with: account } as const),
        ),
      );
      if (outcome._tag === "Done") return outcome.value;
      held = outcome.with;
    }
  });

  return GitHubRequestPolicy.of({
    request,
    credential,
    appCredential,
    withRepositoryAccount,
    credentialScope,
    admitsRead,
  });
});

export const layer = Layer.effect(GitHubRequestPolicy, make);
