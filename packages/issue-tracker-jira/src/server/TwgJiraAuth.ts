/**
 * Jira sessions from the TWG login (Atlassian's Teamwork Graph CLI) on the server's machine. TWG
 * keeps its credential store and refresh token; this reads its session export, holds the access
 * token in memory only, and sends an OAuth session through Atlassian's API gateway. The gateway
 * serves no private API, so such a session's linked pull requests are read with TWG itself.
 */
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

import * as JiraApi from "./JiraApi.ts";

/** How long an export is reused before TWG is asked again, so its own refresh is picked up. */
const SESSION_TTL = 5 * 60_000;
/** How long a failure is shared, so a signed-out TWG is not run once per request. */
const FAILURE_TTL = 10_000;
const GATEWAY = "https://api.atlassian.com";
const CLOUD_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const EXPORTED = new Set([
  "TWG_OAUTH_ACCESS_TOKEN",
  "TWG_TOKEN",
  "TWG_USER",
  "TWG_SITE",
  "TWG_PROFILE",
]);

/** Teamwork Graph's edge from a work item to a pull request linked to it, not only mentioning it. */
const LINKED_PULL_REQUEST = "jira_work_item_links_external_pull_request";

const Resources = Schema.Array(Schema.Struct({ id: Schema.String, url: Schema.String }));
const Text = Schema.optional(Schema.NullOr(Schema.String));
const ContextRelationships = Schema.optional(
  Schema.Array(
    Schema.Struct({
      relationshipName: Schema.String,
      targets: Schema.Array(
        Schema.Struct({
          title: Text,
          name: Text,
          url: Text,
          status: Text,
          displayId: Text,
          pullRequestId: Text,
        }),
      ),
    }),
  ),
);
/** What `twg context jira workitem -o json` prints: graph edges, read as data. */
const decodeContext = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Struct({
        relationships: ContextRelationships,
        relationshipSummary: ContextRelationships,
      }).check(
        Schema.makeFilter(
          ({ relationships, relationshipSummary }) =>
            relationships !== undefined || relationshipSummary !== undefined,
        ),
      ),
    }),
  ),
);
const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ sub: Schema.optional(Schema.String), exp: Schema.optional(Schema.Number) }),
  ),
);

/**
 * `twg env --export` prints shell assignments, which are read here and never run. Credentials and
 * sites need no escapes, so a value that would need unescaping or expanding is refused.
 */
function readExport(stdout: string): Record<string, string> | null {
  const values: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/u)) {
    const assignment = /^(?:export\s+|\$env:)([A-Z_]+)\s*=\s*(.*?)\s*;?$/u.exec(line);
    const key = assignment?.[1];
    if (key === undefined || !EXPORTED.has(key)) continue;
    const literal = assignment![2]!;
    const quoted = /^\$?'([^'\\\r\n]*)'$/u.exec(literal) ?? /^"([^"\\$`\r\n]*)"$/u.exec(literal);
    const value = quoted?.[1] ?? (/^[A-Za-z0-9_./:@+=~-]+$/u.test(literal) ? literal : null);
    if (value === null || Object.hasOwn(values, key)) return null;
    values[key] = value;
  }
  return values;
}

/** The account and expiry an OAuth access token carries, read without verifying it. */
function tokenClaims(token: string) {
  const payload = token.split(".")[1];
  const json = payload === undefined ? undefined : Base64Url.decodeString(payload);
  return Option.getOrUndefined(
    decodeClaims(json === undefined ? undefined : Result.getOrUndefined(json)),
  );
}

interface CacheEntry {
  readonly origin: string;
  readonly result: Result.Result<JiraApi.JiraSession, IssueTrackerError>;
  readonly until: number;
  /** A session Jira refused, so the next load refreshes TWG's login first. */
  readonly refused: JiraApi.JiraSession | null;
}

type TwgLogin = Omit<JiraApi.JiraSession, "apiOrigin">;

class TwgLoginChanged extends Schema.TaggedError<TwgLoginChanged>()("TwgLoginChanged", {}) {}

// Causes can be serialized to clients. Keep response bodies and subprocess details redacted.
function redactedDiagnostic(cause: { readonly _tag: string }) {
  return { kind: cause._tag, error: Redacted.make(cause) };
}

// A fresh probe can wrap the same token in a different session.
function sameAuthorization(left: JiraApi.JiraSession, right: JiraApi.JiraSession): boolean {
  return (
    left.origin === right.origin &&
    left.apiOrigin === right.apiOrigin &&
    Redacted.value(left.authorization) === Redacted.value(right.authorization)
  );
}

class PullRequestsCacheKey extends Data.Class<{
  readonly session: JiraApi.JiraSession;
  readonly issueId: string;
}> {}

export const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const http = yield* HttpClient.HttpClient;
  const allowLinkedPullRequests = yield* Config.Boolean(
    "T3CODE_JIRA_TWG_LINKED_PULL_REQUESTS",
  ).pipe(Effect.orElseSucceed(() => false));
  const gate = yield* Semaphore.make(1);
  let cache: CacheEntry | undefined;

  const refuse = (detail: string) => JiraApi.fail("authenticate", "unauthenticated", detail);
  const accountChanged = () => refuse("The TWG account changed during this operation. Try again.");

  const run = Effect.fn("TwgJiraAuth.run")(function* (args: ReadonlyArray<string>) {
    const result = yield* host.process
      .run({
        operation: "TwgJiraAuth.run",
        command: "twg",
        args,
        cwd: ".",
        env: { TWG_AGENT_DEFAULTS: "1" },
        allowNonZeroExit: true,
        timeoutMs: 30_000,
        maxOutputBytes: 64 * 1024,
        outputMode: "error",
      })
      .pipe(
        Effect.mapError((cause) =>
          JiraApi.fail(
            "authenticate",
            cause._tag === "VcsProcessSpawnError" ? "missing-tool" : "failed",
            "TWG could not supply a session. Check that it is installed on this environment.",
            { cause },
          ),
        ),
      );
    // Never attach the output: it carries the access token.
    if (result.exitCode !== 0 || result.stdoutInvalidUtf8 === true) {
      return yield* refuse("TWG could not supply a session. Check its login on this environment.");
    }
    return result.stdout;
  });

  /** The pull requests Teamwork Graph links to an issue, as TWG reads them for this login. */
  const readLinkedPullRequests = Effect.fn("TwgJiraAuth.linkedPullRequests")(function* (
    session: JiraApi.JiraSession,
    issueId: string,
  ) {
    const failed = (cause?: { readonly _tag: string }) =>
      JiraApi.fail(
        "linkedPullRequests",
        "failed",
        "TWG could not read the issue's linked pull requests.",
        cause === undefined ? {} : { cause: redactedDiagnostic(cause) },
      );
    if (!session.oauth || !/^\d+$/u.test(issueId)) return yield* failed();
    const cloud = new URL(session.apiOrigin).pathname.split("/").at(-1);
    if (cloud === undefined || !CLOUD_ID.test(cloud)) return yield* failed();
    const result = yield* host.process
      .run({
        operation: "TwgJiraAuth.linkedPullRequests",
        command: "twg",
        args: [
          "context",
          "jira",
          "workitem",
          `ari:cloud:jira:${cloud}:issue/${issueId}`,
          "--site",
          new URL(session.origin).hostname,
          "--relationships",
          LINKED_PULL_REQUEST,
          "--detail",
          "full",
          "--output-shape",
          "graph",
          "--output",
          "json",
          "--output-summary",
          "none",
        ],
        cwd: ".",
        env: {
          TWG_AGENT_DEFAULTS: "1",
          // TWG's delegated OAuth uses the same access token as the Jira REST read.
          TWG_OAUTH_ACCESS_TOKEN: Redacted.value(session.authorization).slice("Bearer ".length),
          TWG_PROFILE: undefined,
          TWG_TOKEN: undefined,
          TWG_USER: undefined,
        },
        allowNonZeroExit: true,
        timeoutMs: 30_000,
        maxOutputBytes: 4 * 1024 * 1024,
        outputMode: "error",
      })
      .pipe(Effect.mapError(failed));
    const context =
      result.exitCode === 0 && !result.stdoutInvalidUtf8
        ? decodeContext(result.stdout)
        : Option.none();
    if (Option.isNone(context)) return yield* failed();
    const { relationships, relationshipSummary } = context.value.data;
    return (relationships ?? relationshipSummary ?? [])
      .flatMap((edge) => (edge.relationshipName === LINKED_PULL_REQUEST ? edge.targets : []))
      .map((target) => ({
        id: target.displayId ?? target.pullRequestId ?? null,
        name: target.title ?? target.name ?? null,
        url: target.url ?? null,
        status: target.status ?? null,
      }));
  });

  const pullRequests = yield* Cache.makeWith(
    ({ session, issueId }: PullRequestsCacheKey) => readLinkedPullRequests(session, issueId),
    {
      capacity: 128,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 minute" : 0),
    },
  );

  const readLogin = Effect.fn("TwgJiraAuth.readLogin")(function* (
    origin: string,
    profile: string | null,
  ) {
    const site = new URL(origin).hostname;
    const exported = readExport(
      yield* run(["env", "--site", site, ...(profile ? ["--profile", profile] : []), "--export"]),
    );
    const selected = exported?.["TWG_SITE"];
    // TWG names no profile when it exports its default login.
    const exportedProfile = exported?.["TWG_PROFILE"] || null;
    if (!exported || !selected || JiraApi.siteOrigin(selected) !== origin) {
      return yield* refuse("TWG did not provide a session for this Jira site.");
    }
    const now = yield* Clock.currentTimeMillis;
    const oauth = exported["TWG_OAUTH_ACCESS_TOKEN"];
    if (!oauth) {
      // A TWG login with an API token signs Basic requests to the site, as Settings' token does.
      const token = exported["TWG_TOKEN"];
      const user = exported["TWG_USER"];
      if (!token || !user) return yield* refuse("TWG did not provide usable Jira credentials.");
      return {
        origin,
        profile: exportedProfile,
        oauth: false,
        identity: user.toLowerCase(),
        authorization: Redacted.make(`Basic ${Base64.encode(`${user}:${token}`)}`),
        expiresAt: now + SESSION_TTL,
      } satisfies TwgLogin;
    }
    if (!/^[A-Za-z0-9._~+/-]+=*$/u.test(oauth)) {
      return yield* refuse("TWG provided an invalid OAuth session.");
    }
    const claims = tokenClaims(oauth);
    const identity = claims?.sub ?? exported["TWG_USER"];
    const expiresAt = claims?.exp === undefined ? now + 60_000 : claims.exp * 1_000;
    if (!identity || !Number.isFinite(expiresAt) || expiresAt <= now + 5_000) {
      return yield* refuse("TWG's session has expired. Run twg login on this environment.");
    }
    return {
      origin,
      profile: exportedProfile,
      oauth: true,
      identity,
      authorization: Redacted.make(`Bearer ${oauth}`),
      expiresAt,
    } satisfies TwgLogin;
  });

  const refreshLogin = Effect.fn("TwgJiraAuth.refreshLogin")(function* (previous: TwgLogin) {
    yield* run([
      "auth",
      "refresh",
      ...(previous.profile
        ? ["--profile", previous.profile]
        : ["--site", new URL(previous.origin).hostname]),
      "--force",
    ]);
    const login = yield* readLogin(previous.origin, previous.profile);
    if (
      !login.oauth ||
      login.identity !== previous.identity ||
      login.profile !== previous.profile
    ) {
      return yield* new TwgLoginChanged();
    }
    return login;
  });

  const findCloud = Effect.fn("TwgJiraAuth.findCloud")(function* (login: TwgLogin) {
    // The gateway addresses a site by its cloud id; the token's grants list the ids it reaches.
    const resources = yield* Effect.gen(function* () {
      const response = yield* http
        .execute(
          HttpClientRequest.get(`${GATEWAY}/oauth/token/accessible-resources`).pipe(
            HttpClientRequest.setHeader("authorization", Redacted.value(login.authorization)),
            HttpClientRequest.acceptJson,
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.mapError((cause) =>
            JiraApi.fail("authenticate", "failed", "Atlassian could not be reached.", { cause }),
          ),
        );
      if (response.status === 429) {
        const delay = Number(response.headers["retry-after"]);
        const now = yield* Clock.currentTimeMillis;
        return yield* JiraApi.fail(
          "authenticate",
          "rate-limited",
          "Jira's rate limit was reached.",
          Number.isFinite(delay) && delay >= 0 ? { retryAt: now + delay * 1_000 } : {},
        );
      }
      if (response.status === 401) return null;
      if (response.status !== 200) {
        return yield* refuse("TWG's session cannot reach Jira. Check its login and permissions.");
      }
      return yield* HttpClientResponse.schemaBodyJson(Resources)(response).pipe(
        Effect.mapError((cause) =>
          JiraApi.fail(
            "authenticate",
            "unauthenticated",
            "Atlassian returned unreadable site access.",
            {
              cause: redactedDiagnostic(cause),
            },
          ),
        ),
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.fail(JiraApi.fail("authenticate", "failed", "Atlassian could not be reached.")),
      }),
    );
    if (resources === null) return null;
    const cloudIds = new Set(
      resources
        .filter((resource) => JiraApi.siteOrigin(resource.url) === login.origin)
        .map((resource) => resource.id.toLowerCase()),
    );
    const [cloud] = cloudIds;
    if (cloudIds.size !== 1 || cloud === undefined || !CLOUD_ID.test(cloud)) {
      return yield* refuse("TWG's session does not reach this Jira site.");
    }
    return cloud;
  });

  const load = Effect.fn("TwgJiraAuth.load")(function* (
    origin: string,
    refused: JiraApi.JiraSession | null,
  ) {
    let login = refused?.oauth
      ? yield* refreshLogin(refused)
      : yield* readLogin(origin, refused?.profile ?? null);
    if (!login.oauth) return { ...login, apiOrigin: origin } satisfies JiraApi.JiraSession;

    // Site discovery can reject a token before any Jira session exists.
    let cloud = yield* findCloud(login);
    if (cloud === null && !refused?.oauth) {
      login = yield* refreshLogin(login);
      cloud = yield* findCloud(login);
    }
    if (cloud === null) {
      return yield* refuse("TWG's session cannot reach Jira. Check its login and permissions.");
    }
    return { ...login, apiOrigin: `${GATEWAY}/ex/jira/${cloud}` } satisfies JiraApi.JiraSession;
  });

  /** One load at a time; concurrent operations share its result. */
  const acquire = Effect.fn("TwgJiraAuth.acquire")(function* (
    origin: string,
    rejected: JiraApi.JiraSession | undefined,
    fresh: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const entry = cache?.origin === origin ? cache : undefined;
    if (
      entry !== undefined &&
      entry.until > now &&
      // A connection check asks TWG again, unless Atlassian asked to wait.
      (!fresh ||
        (Result.isFailure(entry.result) && entry.result.failure.reason === "rate-limited")) &&
      // Another operation may already have replaced the refused session.
      !(
        rejected !== undefined &&
        Result.isSuccess(entry.result) &&
        sameAuthorization(entry.result.success, rejected)
      )
    ) {
      return yield* Effect.fromResult(entry.result);
    }
    let refused = rejected ?? entry?.refused ?? null;
    const result = yield* load(origin, refused).pipe(
      Effect.catchTags({
        TwgLoginChanged: () => {
          // A new operation can use the site's current login after the failure cooldown.
          refused = null;
          return accountChanged();
        },
      }),
      Effect.result,
    );
    const loadedAt = yield* Clock.currentTimeMillis;
    cache = {
      origin,
      result,
      refused: Result.isFailure(result) ? refused : null,
      until: Result.isSuccess(result)
        ? Math.min(loadedAt + SESSION_TTL, result.success.expiresAt - 5_000)
        : Math.max(loadedAt + FAILURE_TTL, result.failure.retryAt ?? 0),
    };
    return yield* Effect.fromResult(result);
  }, gate.withPermits(1));

  return {
    /**
     * Sessions for one operation on `origin`: it keeps the first it resolves, and a refresh must
     * keep its account. `fresh` asks TWG again rather than reusing another operation's session.
     */
    forSite: (origin: string, fresh: boolean): JiraApi.JiraSessions["Service"] => {
      let pinned: JiraApi.JiraSession | undefined;
      const operationGate = Semaphore.makeUnsafe(1);
      return JiraApi.JiraSessions.of({
        resolve: Effect.fn("TwgJiraAuth.resolve")(function* (rejected) {
          if (pinned !== undefined && rejected === undefined) return pinned;
          const session = yield* acquire(origin, rejected, fresh && pinned === undefined);
          if (
            pinned !== undefined &&
            (pinned.identity !== session.identity ||
              pinned.profile !== session.profile ||
              pinned.apiOrigin !== session.apiOrigin)
          ) {
            return yield* accountChanged();
          }
          pinned = session;
          return session;
        }, operationGate.withPermits(1)),
        reject: Effect.fn("TwgJiraAuth.reject")(function* (session) {
          if (
            cache &&
            Result.isSuccess(cache.result) &&
            sameAuthorization(cache.result.success, session)
          ) {
            cache = { ...cache, until: 0, refused: cache.result.success };
          }
        }, gate.withPermits(1)),
        linkedPullRequests: Effect.fn("TwgJiraAuth.lookupLinkedPullRequests")(
          (session: JiraApi.JiraSession, issueId: string) =>
            allowLinkedPullRequests
              ? Cache.get(pullRequests, new PullRequestsCacheKey({ session, issueId }))
              : Effect.succeed([]),
        ),
      });
    },
  };
});
