import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { VcsProcessSpawnError } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

import * as Driver from "./driver.ts";
import * as JiraApi from "./JiraApi.ts";
import * as TwgJiraAuth from "./TwgJiraAuth.ts";

const SITE = "https://acme.atlassian.net";
const CLOUD = "00000000-0000-4000-8000-000000000042";
const GATEWAY = `https://api.atlassian.com/ex/jira/${CLOUD}`;
const RESOURCES = "https://api.atlassian.com/oauth/token/accessible-resources";
const TWG: IssueTrackerCredential = {
  authentication: "environment",
  token: "",
  fields: { site: SITE },
};
const SAM = { accountId: "account", displayName: "Sam Rivera" };
const target = { cwd: "/w", host: "acme.atlassian.net" };
const PROFILES = [
  { name: "named", profile: "work" },
  { name: "default", profile: null },
];

/** An unsigned access token carrying the account and expiry TWG's OAuth tokens do. */
const jwt = (subject = "account", exp = 4_102_444_800) =>
  `${btoa("{}").replaceAll("=", "")}.${btoa(JSON.stringify({ sub: subject, exp })).replaceAll("=", "")}.signature`;

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
}

/** A synthetic TWG CLI and Atlassian: no real login, site or token is involved. */
function setup(allowLinkedPullRequests = false) {
  const processes: SourceControlHost.SourceControlProcessInput[] = [];
  const requests: Seen[] = [];
  const state = {
    credential: TWG,
    token: jwt(),
    profile: "work" as string | null,
    exported: undefined as string | undefined,
    context: "",
    invalidContextUtf8: false,
    contextFailure: undefined as VcsProcessSpawnError | undefined,
    exitCode: 0,
    onRefresh: () => {},
    beforeRespond: undefined as ((seen: Seen) => Effect.Effect<void>) | undefined,
    respond: undefined as ((seen: Seen) => unknown) | undefined,
  };
  const first = state.token;
  const unexpected = () => Effect.die("Unexpected host call");
  const host = Layer.succeed(SourceControlHost.SourceControlHost, {
    settings: { get: unexpected(), getWithSecrets: unexpected, update: unexpected },
    git: {
      execute: unexpected,
      resolveCommit: unexpected,
      remotes: unexpected,
      readConfigValue: unexpected,
      resolvePrimaryRemoteName: unexpected,
      ensureRemote: unexpected,
      listLocalBranchNames: unexpected,
      fetchRemoteBranch: unexpected,
      fetchRemoteTrackingBranch: unexpected,
      setBranchUpstream: unexpected,
      createBranch: unexpected,
      writeConfigValue: unexpected,
      switchRef: unexpected,
    },
    process: {
      run: (input) =>
        Effect.gen(function* () {
          processes.push(input);
          if (input.args[0] === "context" && state.contextFailure !== undefined) {
            return yield* state.contextFailure;
          }
          if (input.args[0] === "auth") state.onRefresh();
          const exported =
            state.exported ??
            [
              `export TWG_OAUTH_ACCESS_TOKEN=$'${state.token}'`,
              `export TWG_SITE=$'${SITE}'`,
              ...(state.profile === null ? [] : [`export TWG_PROFILE=$'${state.profile}'`]),
            ].join("\n");
          return {
            exitCode: ChildProcessSpawner.ExitCode(state.exitCode),
            stdout:
              input.args[0] === "env" ? exported : input.args[0] === "context" ? state.context : "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: input.args[0] === "context" && state.invalidContextUtf8,
          };
        }),
    },
  });
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const seen = {
          method: request.method,
          url: request.url,
          authorization: request.headers.authorization,
        };
        requests.push(seen);
        if (state.beforeRespond) yield* state.beforeRespond(seen);
        const value = state.respond
          ? state.respond(seen)
          : request.url === RESOURCES
            ? [{ id: CLOUD, url: SITE }]
            : request.url.endsWith("/project/search")
              ? { values: [{ key: "ENG", name: "Engineering" }] }
              : SAM;
        return HttpClientResponse.fromWeb(
          request,
          value instanceof Response ? value : Response.json(value),
        );
      }),
    ),
  );
  const credentials = Layer.succeed(IssueTrackerHost.IssueTrackerHost, {
    credentials: { get: () => Effect.sync(() => Option.some(state.credential)) },
  });
  const dependencies = Layer.mergeAll(
    host,
    http,
    credentials,
    ConfigProvider.layer(
      ConfigProvider.fromUnknown(
        allowLinkedPullRequests ? { T3CODE_JIRA_TWG_LINKED_PULL_REQUESTS: true } : {},
      ),
    ),
  );
  const auth = TwgJiraAuth.make.pipe(Effect.provide(dependencies));
  /** A bare JiraApi with one operation's sessions, to drive a single request. */
  const operations = Effect.gen(function* () {
    const twg = yield* auth;
    return () =>
      JiraApi.make.pipe(
        Effect.provideService(JiraApi.JiraSessions, twg.forSite(SITE, false)),
        Effect.provide(dependencies),
      );
  });
  return {
    driver: Driver.make.pipe(Effect.provide(dependencies)),
    auth,
    operations,
    processes,
    requests,
    first,
    state,
  };
}

const resources = (seen: Seen) => (seen.url === RESOURCES ? [{ id: CLOUD, url: SITE }] : null);
const encodeTrackerError = Schema.encodeSync(IssueTrackerError);

describe("TwgJiraAuth", () => {
  it.effect("keeps the site-access decoding failure type without leaking its response body", () =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.respond = () => mock.first;
      const driver = yield* mock.driver;
      const failure = yield* driver.getViewer(target).pipe(Effect.flip);
      expect(failure.detail).toBe("Atlassian returned unreadable site access.");
      const encoded = encodeTrackerError(failure);
      expect(encoded.cause).toMatchObject({ kind: "SchemaError" });
      expect(JSON.stringify(encoded)).not.toContain(mock.first);
    }),
  );

  it.effect("releases session acquisition when the accessible resources body stalls", () =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.respond = (seen) =>
        seen.url === RESOURCES ? new Response(new ReadableStream()) : SAM;
      const tracker = yield* mock.driver;
      const opening = yield* Effect.forkChild(tracker.getViewer(target).pipe(Effect.flip));
      yield* TestClock.adjust("30 seconds");
      const failure = yield* Fiber.join(opening);
      expect(failure.detail).toBe("Atlassian could not be reached.");
      mock.state.respond = (seen) => resources(seen) ?? SAM;
      yield* TestClock.adjust("10 seconds");
      expect(yield* tracker.getViewer(target)).toBe("Sam Rivera");
    }),
  );

  it.effect("connects with one export shared by the check's concurrent reads", () =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.profile = null;
      const driver = yield* mock.driver;
      expect(yield* driver.probeCredential(TWG)).toEqual({
        account: "Sam Rivera",
        workspace: "acme.atlassian.net",
        scopes: [{ key: "ENG", name: "Engineering" }],
      });
      yield* driver.getViewer(target);
      expect(mock.processes).toHaveLength(1);
      expect(mock.requests.filter((seen) => seen.url === RESOURCES)).toHaveLength(1);
    }),
  );

  it.effect(
    "sends OAuth requests through the gateway for duplicate grants and reuses one export",
    () =>
      Effect.gen(function* () {
        const mock = setup();
        mock.state.respond = (seen) =>
          seen.url === RESOURCES
            ? [
                { id: CLOUD, url: SITE },
                { id: CLOUD, url: `${SITE}/` },
              ]
            : SAM;
        const driver = yield* mock.driver;
        expect(yield* driver.getViewer(target)).toBe("Sam Rivera");
        expect(yield* driver.getViewer(target)).toBe("Sam Rivera");
        expect(mock.processes.map((call) => call.args)).toEqual([
          ["env", "--site", "acme.atlassian.net", "--export"],
        ]);
        expect(mock.requests.map((seen) => seen.url)).toEqual([
          RESOURCES,
          `${GATEWAY}/rest/api/3/myself`,
          `${GATEWAY}/rest/api/3/myself`,
        ]);
        expect(mock.requests.every((seen) => seen.authorization === `Bearer ${mock.first}`)).toBe(
          true,
        );
      }),
  );

  it.effect("coalesces cold requests and exports again before the token expires", () =>
    Effect.gen(function* () {
      const mock = setup();
      const now = yield* Clock.currentTimeMillis;
      mock.state.token = jwt("account", Math.floor(now / 1_000) + 60);
      const driver = yield* mock.driver;
      yield* Effect.all(
        Array.from({ length: 8 }, () => driver.getViewer(target)),
        { concurrency: "unbounded" },
      );
      expect(mock.processes).toHaveLength(1);
      yield* TestClock.adjust("56 seconds");
      mock.state.token = jwt();
      yield* driver.getViewer(target);
      expect(mock.processes).toHaveLength(2);
      expect(mock.requests.at(-1)?.authorization).toBe(`Bearer ${mock.state.token}`);
    }),
  );

  it.effect.each([
    { name: "same account", profile: "work", subject: "account", retryStatus: 200 },
    { name: "still refused", profile: null, subject: "account", retryStatus: 401 },
    { name: "changed account", profile: "work", subject: "someone-else", retryStatus: 200 },
  ])("refreshes a token refused by site discovery ($name)", ({ profile, subject, retryStatus }) =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.profile = profile;
      const replacement = jwt(subject, 4_102_444_900);
      mock.state.onRefresh = () => {
        mock.state.token = replacement;
      };
      mock.state.respond = (seen) => {
        if (seen.url !== RESOURCES) return SAM;
        if (seen.authorization === `Bearer ${replacement}` && retryStatus === 200) {
          return resources(seen);
        }
        return new Response(null, { status: 401 });
      };

      const driver = yield* mock.driver;
      if (subject !== "account" || retryStatus === 401) {
        const error = yield* driver.getViewer(target).pipe(Effect.flip);
        expect(error.reason).toBe("unauthenticated");
        expect(mock.requests.every((seen) => seen.url === RESOURCES)).toBe(true);
      } else {
        expect(yield* driver.getViewer(target)).toBe("Sam Rivera");
        expect(mock.requests.at(-1)?.authorization).toBe(`Bearer ${replacement}`);
      }
      expect(mock.processes.map((call) => call.args)).toEqual([
        ["env", "--site", "acme.atlassian.net", "--export"],
        [
          "auth",
          "refresh",
          ...(profile === null ? ["--site", "acme.atlassian.net"] : ["--profile", profile]),
          "--force",
        ],
        [
          "env",
          "--site",
          "acme.atlassian.net",
          ...(profile === null ? [] : ["--profile", profile]),
          "--export",
        ],
      ]);
      expect(mock.requests.filter((seen) => seen.url === RESOURCES)).toHaveLength(
        subject === "account" ? 2 : 1,
      );
    }),
  );

  it.effect.each(PROFILES)(
    "refreshes once for refused reads, which share the replacement ($name profile)",
    ({ profile }) =>
      Effect.gen(function* () {
        const mock = setup();
        mock.state.profile = profile;
        const replacement = jwt("account", 4_102_444_900);
        mock.state.onRefresh = () => {
          mock.state.token = replacement;
        };
        mock.state.respond = (seen) =>
          resources(seen) ??
          (seen.authorization === `Bearer ${mock.first}`
            ? new Response(null, { status: 401 })
            : SAM);
        const driver = yield* mock.driver;
        yield* Effect.all(
          Array.from({ length: 4 }, () => driver.getViewer(target)),
          { concurrency: "unbounded" },
        );
        expect(
          mock.processes.filter((call) => call.args[0] === "auth").map((call) => call.args),
        ).toEqual([
          [
            "auth",
            "refresh",
            ...(profile === null ? ["--site", "acme.atlassian.net"] : ["--profile", profile]),
            "--force",
          ],
        ]);
        expect(mock.processes.filter((call) => call.args[0] === "env")).toHaveLength(2);
        expect(mock.requests.at(-1)?.authorization).toBe(`Bearer ${replacement}`);
      }),
  );

  it.effect.each([
    { operation: "a retry", invalidate: false },
    { operation: "the next operation", invalidate: true },
  ])("refreshes a refused token for $operation after a fresh probe", ({ invalidate }) =>
    Effect.gen(function* () {
      const mock = setup();
      const auth = yield* mock.auth;
      const read = auth.forSite(SITE, false);
      const rejected = yield* read.resolve();
      const probed = yield* auth.forSite(SITE, true).resolve();
      expect(probed).not.toBe(rejected);
      expect(Redacted.value(probed.authorization)).toBe(`Bearer ${mock.first}`);

      const replacement = jwt("account", 4_102_444_900);
      mock.state.onRefresh = () => {
        mock.state.token = replacement;
      };
      if (invalidate) yield* read.reject(rejected);
      const session = invalidate
        ? yield* auth.forSite(SITE, false).resolve()
        : yield* read.resolve(rejected);
      expect(Redacted.value(session.authorization)).toBe(`Bearer ${replacement}`);
      expect(mock.processes.filter((call) => call.args[0] === "auth")).toHaveLength(1);
    }),
  );

  it.effect.each(PROFILES)(
    "refuses an account change mid-operation and uses the new login next time ($name profile)",
    ({ profile }) =>
      Effect.gen(function* () {
        const mock = setup();
        mock.state.profile = profile;
        const replacement = jwt("someone-else");
        mock.state.onRefresh = () => {
          mock.state.token = replacement;
        };
        mock.state.respond = (seen) =>
          resources(seen) ??
          (seen.authorization === `Bearer ${mock.first}`
            ? new Response(null, { status: 401 })
            : SAM);
        const driver = yield* mock.driver;
        const error = yield* driver.getViewer(target).pipe(Effect.flip);
        expect(error.detail).toContain("account changed");
        expect(mock.requests.filter((seen) => seen.url.endsWith("/myself"))).toHaveLength(1);
        expect(JSON.stringify(error)).not.toContain(mock.first);
        expect(JSON.stringify(error)).not.toContain(replacement);

        yield* TestClock.adjust("10 seconds");
        expect(yield* driver.getViewer(target)).toBe("Sam Rivera");
        expect(mock.requests.at(-1)?.authorization).toBe(`Bearer ${replacement}`);
        expect(mock.processes.filter((call) => call.args[0] === "auth")).toHaveLength(1);
      }),
  );

  it.effect("reports a missing OAuth scope without refreshing a working session", () =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.respond = (seen) =>
        resources(seen) ??
        Response.json({ message: "Unauthorized; scope does not match" }, { status: 401 });
      const driver = yield* mock.driver;
      const error = yield* driver.getViewer(target).pipe(Effect.flip);
      expect(error).toMatchObject({ reason: "failed", detail: expect.stringContaining("login") });
      expect(mock.processes).toHaveLength(1);
      expect(mock.requests.filter((seen) => seen.url.endsWith("/myself"))).toHaveLength(1);
    }),
  );

  it.effect.each([401, 403, 404, 429, 503])("never replays a refused write (HTTP %i)", (status) =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.respond = (seen) =>
        resources(seen) ??
        (seen.method === "GET"
          ? Response.json({ fields: { project: { key: "ENG", projectTypeKey: "software" } } })
          : Response.json({ errorMessages: ["echoed issue text"] }, { status }));
      const operation = yield* mock.operations;
      const api = yield* operation();
      const failure = yield* api
        .addComment("ENG-1", { type: "doc", content: [] }, undefined)
        .pipe(Effect.flip);
      expect(JSON.stringify(failure)).not.toContain("echoed issue text");
      if (status === 404) expect(failure.reason).toBe("not-found");
      expect(mock.requests.filter((seen) => seen.method === "POST")).toHaveLength(1);
      expect(mock.processes).toHaveLength(1);
      if (status === 401) {
        // The refused session is not handed to the next operation.
        mock.state.respond = (seen) => resources(seen) ?? SAM;
        yield* (yield* operation()).myself();
        expect(mock.processes.filter((call) => call.args[0] === "auth")).toHaveLength(1);
      }
    }),
  );

  it.effect.each([
    "export TWG_OAUTH_ACCESS_TOKEN=$(echo unsafe)",
    "export TWG_OAUTH_ACCESS_TOKEN='secret'\nexport TWG_OAUTH_ACCESS_TOKEN='duplicate'",
    `export TWG_OAUTH_ACCESS_TOKEN='secret'\nexport TWG_SITE='https://other.atlassian.net'`,
  ])("refuses an unsafe or other-site export without repeating it: %s", (exported) =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.exported = exported;
      const driver = yield* mock.driver;
      const error = yield* driver.getViewer(target).pipe(Effect.flip);
      expect(error.reason).toBe("unauthenticated");
      expect(mock.requests).toHaveLength(0);
      expect(JSON.stringify(error)).not.toContain("secret");
      expect(JSON.stringify(error)).not.toContain("unsafe");
    }),
  );

  it.effect.each([
    { name: "the site does not match exactly", grants: [{ id: CLOUD, url: `${SITE}.evil.test` }] },
    {
      name: "two cloud IDs match the site",
      grants: [
        { id: CLOUD, url: SITE },
        { id: "00000000-0000-4000-8000-000000000043", url: SITE },
      ],
    },
  ])("sends the token nowhere but Atlassian when $name", ({ grants }) =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.respond = () => grants;
      const driver = yield* mock.driver;
      expect((yield* driver.getViewer(target).pipe(Effect.flip)).reason).toBe("unauthenticated");
      expect(mock.requests.map((seen) => seen.url)).toEqual([RESOURCES]);
    }),
  );

  it.effect("shares a signed-out failure briefly instead of running TWG for every request", () =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.exitCode = 1;
      const driver = yield* mock.driver;
      yield* Effect.all(
        Array.from({ length: 8 }, () => driver.getViewer(target).pipe(Effect.flip)),
        { concurrency: "unbounded" },
      );
      expect(mock.processes).toHaveLength(1);
      expect(mock.requests).toHaveLength(0);
      yield* TestClock.adjust("10 seconds");
      mock.state.exitCode = 0;
      yield* driver.getViewer(target);
      expect(mock.processes).toHaveLength(2);
    }),
  );

  it.effect("honors Retry-After while finding the site, even for a connection check", () =>
    Effect.gen(function* () {
      const mock = setup();
      const now = yield* Clock.currentTimeMillis;
      mock.state.respond = () =>
        new Response(null, { status: 429, headers: { "Retry-After": "40" } });
      const driver = yield* mock.driver;
      expect((yield* driver.getViewer(target).pipe(Effect.flip)).retryAt).toBe(now + 40_000);
      yield* TestClock.adjust("10 seconds");
      yield* driver.probeCredential(TWG).pipe(Effect.flip);
      expect(mock.processes).toHaveLength(1);
      expect(mock.requests).toHaveLength(1);
      yield* TestClock.adjust("30 seconds");
      mock.state.respond = undefined;
      yield* driver.getViewer(target);
      expect(mock.processes).toHaveLength(2);
    }),
  );

  it.effect("signs a TWG API-token login against the site, keeping the token in TWG", () =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.exported = [
        "export TWG_TOKEN=$'api-key'",
        "export TWG_USER=$'sam@example.test'",
        `export TWG_SITE=$'${SITE}'`,
      ].join("\n");
      const driver = yield* mock.driver;
      yield* driver.getViewer(target);
      expect(mock.requests).toEqual([
        expect.objectContaining({
          url: `${SITE}/rest/api/3/myself`,
          authorization: `Basic ${btoa("sam@example.test:api-key")}`,
        }),
      ]);
      // The site serves its development panel to a token, so TWG is not asked for it.
      mock.state.respond = () => ({ summary: {} });
      const operation = yield* mock.operations;
      expect(yield* (yield* operation()).developmentPullRequests("10007")).toEqual([]);
      expect(mock.requests.at(-1)?.url).toBe(`${SITE}/rest/dev-status/latest/issue/summary`);
      expect(mock.processes.some((call) => call.args[0] === "context")).toBe(false);
    }),
  );

  it.effect("skips enriched TWG lookups without opt-in", () =>
    Effect.gen(function* () {
      const mock = setup();
      const operation = yield* mock.operations;
      expect(yield* (yield* operation()).developmentPullRequests("10007")).toEqual([]);
      expect(mock.processes.some((call) => call.args[0] === "context")).toBe(false);
    }),
  );

  it.effect("uses the issue response's login when a concurrent read refreshes it", () =>
    Effect.gen(function* () {
      const mock = setup(true);
      const issueStarted = yield* Deferred.make<void>();
      const refreshed = yield* Deferred.make<void>();
      const replacement = jwt("account", 4_102_444_900);
      const original = `Bearer ${mock.first}`;
      const isPermissions = (seen: Seen) => new URL(seen.url).pathname.endsWith("/mypermissions");
      const isIssue = (seen: Seen) => new URL(seen.url).pathname.endsWith("/issue/ENG-1");
      mock.state.onRefresh = () => {
        mock.state.token = replacement;
      };
      mock.state.beforeRespond = Effect.fnUntraced(function* (seen) {
        if (isIssue(seen)) {
          yield* Deferred.succeed(issueStarted, undefined);
          yield* Deferred.await(refreshed);
        } else if (isPermissions(seen)) {
          yield* Deferred.await(issueStarted);
          if (seen.authorization === `Bearer ${replacement}`) {
            yield* Deferred.succeed(refreshed, undefined);
          }
        }
      });
      mock.state.respond = (seen) => {
        if (isPermissions(seen)) {
          return seen.authorization === original
            ? new Response(null, { status: 401 })
            : { permissions: {} };
        }
        return (
          resources(seen) ?? {
            id: "10007",
            key: "ENG-1",
            fields: {
              summary: "Keep the issue's session",
              status: { id: "1", name: "Open" },
              created: "2026-01-01T00:00:00Z",
              updated: "2026-01-01T00:00:00Z",
            },
          }
        );
      };
      mock.state.context = '{"data":{"relationships":[]}}';
      const operation = yield* mock.operations;
      const api = yield* operation();
      const [detail] = yield* Effect.all(
        [api.getIssueWithPullRequests("ENG-1"), api.permissions("ENG-1", ["EDIT_ISSUES"])],
        { concurrency: "unbounded" },
      );
      expect(detail.issue.key).toBe("ENG-1");
      expect(mock.requests.filter(isPermissions).map((seen) => seen.authorization)).toEqual([
        original,
        `Bearer ${replacement}`,
      ]);
      expect(
        mock.processes.find((call) => call.args[0] === "context")?.env?.["TWG_OAUTH_ACCESS_TOKEN"],
      ).toBe(mock.first);
    }),
  );

  it.effect("pins and caches enriched TWG lookups when opted in", () =>
    Effect.gen(function* () {
      const mock = setup(true);
      const pullRequest = (number: number, title: string) => ({
        ari: `ari:cloud:jira:${CLOUD}:pull-request/${number}`,
        type: "ExternalPullRequest",
        title,
        name: title,
        url: `https://github.com/acme/web/pull/${number}`,
        status: "MERGED",
        displayId: `#${number}`,
        pullRequestId: String(number),
        provider: { name: "GitHub" },
      });
      mock.state.context = JSON.stringify({
        apiVersion: "1",
        command: "context.jira.workitem",
        data: {
          object: { ari: `ari:cloud:jira:${CLOUD}:issue/10007`, type: "JiraIssue" },
          relationships: [
            {
              relationshipName: "jira_work_item_links_external_pull_request",
              direction: "forward",
              targetType: "ExternalPullRequest",
              targets: [pullRequest(482, "Keep the return path")],
            },
            {
              relationshipName: "external_pull_request_mentions_jira_work_item",
              direction: "inverse",
              targetType: "ExternalPullRequest",
              targets: [pullRequest(9, "Only mentions it")],
            },
          ],
        },
        meta: {},
      });
      const operation = yield* mock.operations;
      const api = yield* operation();
      yield* api.myself();
      mock.state.token = jwt("different-account");
      const links = yield* api.developmentPullRequests("10007");
      expect(links).toEqual([
        {
          id: "#482",
          name: "Keep the return path",
          url: "https://github.com/acme/web/pull/482",
          status: "MERGED",
        },
      ]);
      expect(mock.processes.at(-1)?.args).toEqual([
        "context",
        "jira",
        "workitem",
        `ari:cloud:jira:${CLOUD}:issue/10007`,
        "--site",
        "acme.atlassian.net",
        "--relationships",
        "jira_work_item_links_external_pull_request",
        "--detail",
        "full",
        "--output-shape",
        "graph",
        "--output",
        "json",
        "--output-summary",
        "none",
      ]);
      expect(mock.processes.at(-1)?.env?.["TWG_OAUTH_ACCESS_TOKEN"]).toBe(mock.first);
      expect(yield* (yield* operation()).developmentPullRequests("10007")).toEqual(links);
      expect(mock.processes.filter((call) => call.args[0] === "context")).toHaveLength(1);
      expect(mock.requests.some((seen) => seen.url.includes("/rest/dev-status/"))).toBe(false);

      // Anything but a context answer is refused rather than read, and never echoed.
      yield* TestClock.adjust("61 seconds");
      mock.state.context = `export TWG_OAUTH_ACCESS_TOKEN=$'${mock.first}'`;
      const refused = yield* (yield* operation())
        .developmentPullRequests("10007")
        .pipe(Effect.flip);
      expect(refused.detail).toBe("TWG could not read the issue's linked pull requests.");
      expect(JSON.stringify(refused)).not.toContain(mock.first);

      mock.state.context = '{"data":{}}';
      const missing = yield* (yield* operation())
        .developmentPullRequests("10007")
        .pipe(Effect.flip);
      expect(missing.detail).toBe(refused.detail);

      mock.state.contextFailure = new VcsProcessSpawnError({
        operation: "TwgJiraAuth.linkedPullRequests",
        command: "twg",
        cwd: ".",
        cause: new Error(mock.first),
      });
      const spawn = yield* (yield* operation()).developmentPullRequests("10007").pipe(Effect.flip);
      expect(spawn.detail).toBe(refused.detail);
      const encoded = encodeTrackerError(spawn);
      expect(encoded.cause).toMatchObject({ kind: "VcsProcessSpawnError" });
      expect(JSON.stringify(encoded)).not.toContain(mock.first);

      // A valid empty response can replace the invalid response immediately.
      mock.state.contextFailure = undefined;
      mock.state.context = '{"data":{"relationshipSummary":[]}}';
      mock.state.invalidContextUtf8 = true;
      const invalidUtf8 = yield* (yield* operation())
        .developmentPullRequests("10007")
        .pipe(Effect.flip);
      expect(invalidUtf8.detail).toBe(refused.detail);
      mock.state.invalidContextUtf8 = false;
      expect(yield* (yield* operation()).developmentPullRequests("10007")).toEqual([]);
    }),
  );

  it.effect("keeps one login through a whole write, then follows what Settings saved next", () =>
    Effect.gen(function* () {
      const mock = setup();
      mock.state.respond = (seen) => {
        if (seen.url === RESOURCES) return [{ id: CLOUD, url: SITE }];
        if (seen.url.endsWith("/issue/ENG-1") && seen.method === "GET") {
          // Settings switches to an API token while the edit is under way.
          mock.state.credential = {
            token: "api-key",
            fields: { site: "other", email: "sam@example.test" },
          };
          return {
            id: "1",
            key: "ENG-1",
            fields: {
              summary: "Edit me",
              status: { name: "Open" },
              created: "2026-01-01T00:00:00.000+0000",
              updated: "2026-01-02T00:00:00.000+0000",
            },
          };
        }
        if (seen.method === "PUT") return new Response(null, { status: 204 });
        return SAM;
      };
      const driver = yield* mock.driver;
      yield* driver.update!({ ...target, scope: "ENG", key: "ENG-1", body: "New description" });
      expect(mock.requests.find((seen) => seen.method === "PUT")).toEqual({
        method: "PUT",
        url: `${GATEWAY}/rest/api/3/issue/ENG-1`,
        authorization: `Bearer ${mock.first}`,
      });
      yield* driver.getViewer(target);
      expect(mock.requests.at(-1)).toMatchObject({
        url: "https://other.atlassian.net/rest/api/3/myself",
        authorization: `Basic ${btoa("sam@example.test:api-key")}`,
      });
      expect(mock.processes).toHaveLength(1);
    }),
  );
});
