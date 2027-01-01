import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { type AzureLogin, azureDevOpsRestRead, makeAzureDevOpsRest } from "./azureDevOpsRest.ts";

const ACME = "https://dev.azure.com/acme";
const scoped = (command: string, organization = ACME) => [
  ...command.split(" "),
  "--detect",
  "false",
  "--only-show-errors",
  "--output",
  "json",
  "--organization",
  organization,
];
const show = (organization?: string) => scoped("repos pr show --id 42", organization);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const login = (accessToken: string): AzureLogin => ({
  tokenJson: JSON.stringify({ accessToken, expires_on: 86_400 }),
});

/** A reader that has asked `az` for its login and the organization for the pull request. */
const setup = Effect.fnUntraced(function* (input: {
  readonly login: Effect.Effect<AzureLogin>;
  readonly pat?: string;
  readonly account?: () => string;
  readonly respond: (url: URL) => Response | Effect.Effect<Response>;
}) {
  const requests: Array<{ readonly url: URL; readonly authorization: string | undefined }> = [];
  const rest = yield* makeAzureDevOpsRest({
    readLogin: input.login,
    readAccount: Effect.sync(() => input.account?.() ?? "one"),
    environmentPat: input.pat,
    httpClient: HttpClient.make((request, url) => {
      requests.push({ url, authorization: request.headers.authorization });
      const response = input.respond(url);
      return (Effect.isEffect(response) ? response : Effect.succeed(response)).pipe(
        Effect.map((answer) => HttpClientResponse.fromWeb(request, answer)),
      );
    }),
  });
  expect(yield* rest.read({ args: show() })).toBeNull();
  yield* TestClock.adjust(0);
  const asked = requests.splice(0).map(({ authorization }) => authorization);
  return { rest, requests, asked };
});

describe("azureDevOpsRestRead", () => {
  it.each([
    {
      command:
        "repos pr list --source-branch=refs/pull/a%23b --status all --top 20 --project=web --repository=api",
      path: "web/_apis/git/repositories/api/pullrequests",
      query: [
        ["searchCriteria.status", "all"],
        ["searchCriteria.sourceRefName", "refs/pull/a#b"],
        ["$top", "20"],
      ],
    },
    {
      command:
        "devops invoke --area git --resource pullRequestIterationChanges --route-parameters project=web repositoryId=api pullRequestId=42 iterationId=3 --query-parameters $top=5",
      path: "web/_apis/git/repositories/api/pullRequests/42/iterations/3/changes",
      query: [["$top", "5"]],
    },
  ])("asks for what az would: $command", ({ command, path, query }) => {
    expect(azureDevOpsRestRead(scoped(command))).toMatchObject({ path, query });
  });

  it.each([
    show("https://dev.azure.com.example/acme"),
    show("https://dev.azure.com/acme/../other"),
    scoped("repos pr update --id 42 --status abandoned"),
    scoped("repos pr list --project=web --repository=api --creator me"),
    scoped(
      "devops invoke --area git --resource pullRequestThreads --route-parameters project=web repositoryId=api pullRequestId=42 --http-method POST",
    ),
  ])("leaves other hosts, writes and unknown options to az: %j", (...args) => {
    expect(azureDevOpsRestRead(args)).toBeNull();
  });
});

describe("makeAzureDevOpsRest", () => {
  it.effect("reads as the az login even when the environment holds a PAT, as az does", () =>
    Effect.gen(function* () {
      const { rest, requests, asked } = yield* setup({
        login: Effect.succeed(login("entra")),
        pat: "pat",
        respond: () => json({ pullRequestId: 42 }),
      });
      expect(yield* rest.read({ args: show() })).toBe('{"pullRequestId":42}');
      expect([...asked, ...requests.map(({ authorization }) => authorization)]).toEqual([
        "Bearer entra",
        "Bearer entra",
      ]);
    }),
  );

  it.effect.each([
    { said: "signed-out" as const, sent: [`Basic ${btoa(":pat")}`] },
    // The login may be fine, and then az would not use the PAT.
    { said: "unavailable" as const, sent: [] },
  ])("uses the environment's PAT only when there is no login: $said", ({ said, sent }) =>
    Effect.gen(function* () {
      const { asked } = yield* setup({
        login: Effect.succeed(said),
        pat: "pat",
        respond: () => json({}),
      });
      expect(asked).toEqual(sent);
    }),
  );

  it.effect("leaves an organization that refuses the login to az, and only that one", () =>
    Effect.gen(function* () {
      const { rest, requests, asked } = yield* setup({
        login: Effect.succeed(login("entra")),
        pat: "pat",
        respond: (url) =>
          url.pathname.startsWith("/acme/")
            ? new Response("<html>Sign in</html>", { status: 203 })
            : json({}),
      });
      expect(asked).toEqual(["Bearer entra"]);
      expect(yield* rest.read({ args: show() })).toBeNull();
      expect(requests).toEqual([]);
      const globex = show("https://globex.visualstudio.com");
      yield* rest.read({ args: globex });
      yield* TestClock.adjust(0);
      expect(yield* rest.read({ args: globex })).toBe("{}");
    }),
  );

  it.effect("leaves a login that cannot list the projects to az, whatever else it can read", () =>
    Effect.gen(function* () {
      const { rest, requests } = yield* setup({
        login: Effect.succeed(login("entra")),
        respond: (url) => (url.pathname.endsWith("/_apis/projects") ? json({}, 403) : json({})),
      });
      expect(yield* rest.read({ args: show() })).toBeNull();
      expect(requests).toEqual([]);
    }),
  );

  it.effect("drops a token az issued before it changed accounts", () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<AzureLogin>();
      const answers = [Deferred.await(first), Effect.succeed(login("second"))];
      let account = "first";
      const { rest, requests } = yield* setup({
        login: Effect.suspend(() => answers.shift() ?? Effect.die("asked again")),
        account: () => account,
        respond: () => json({}),
      });
      account = "second";
      yield* Deferred.succeed(first, login("first"));
      yield* TestClock.adjust(0);
      yield* rest.read({ args: show() });
      yield* TestClock.adjust(0);
      expect(yield* rest.read({ args: show() })).toBe("{}");
      expect(new Set(requests.map(({ authorization }) => authorization))).toEqual(
        new Set(["Bearer second"]),
      );
    }),
  );

  it.effect("files policies under the project of the pull request read beside them", () =>
    Effect.gen(function* () {
      const { rest, requests } = yield* setup({
        login: Effect.succeed(login("entra")),
        respond: (url) =>
          url.pathname.includes("/policy/")
            ? json({ count: 1, value: [{ status: "approved" }] })
            : json({ pullRequestId: 7, repository: { project: { id: "p-1" } } }),
      });
      const [, policies] = yield* Effect.all(
        [
          rest.read({ args: scoped("repos pr show --id 7") }),
          rest.read({ args: scoped("repos pr policy list --id 7 --top 100 --skip 0") }),
        ],
        { concurrency: 2 },
      );
      expect(policies).toBe('[{"status":"approved"}]');
      expect(requests.map(({ url }) => url.pathname)).toEqual([
        "/acme/_apis/git/pullrequests/7",
        "/acme/p-1/_apis/policy/evaluations",
      ]);
      expect(requests[1]?.url.searchParams.get("artifactId")).toBe(
        "vstfs:///CodeReview/CodeReviewId/p-1/7",
      );
    }),
  );

  it.effect.each([
    { kind: "past the output limit", body: JSON.stringify({ title: "x".repeat(64) }) },
    { kind: "cut short", body: '{"value":[' },
  ])("hands az a response $kind", ({ body }) =>
    Effect.gen(function* () {
      const { rest } = yield* setup({
        login: Effect.succeed(login("entra")),
        respond: () => new Response(body, { headers: { "content-type": "application/json" } }),
      });
      const threads = scoped(
        "devops invoke --area git --resource pullRequestThreads --route-parameters project=web repositoryId=api pullRequestId=42",
      );
      expect(yield* rest.read({ args: threads, maxOutputBytes: 16 })).toBeNull();
    }),
  );

  it.effect("never waits for a host that does not answer", () =>
    Effect.gen(function* () {
      const { rest, requests } = yield* setup({
        login: Effect.succeed(login("entra")),
        respond: () => Effect.never,
      });
      // The clock does not move, so neither read waited for the host.
      expect(yield* rest.read({ args: show() })).toBeNull();
      yield* TestClock.adjust("10 seconds");
      expect(yield* rest.read({ args: show() })).toBeNull();
      expect(requests).toEqual([]);
    }),
  );
});
