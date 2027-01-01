import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
const POLICIES = scoped("repos pr policy list --id 42 --top 100 --skip 0");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const login = (accessToken: string): AzureLogin => ({
  tokenJson: JSON.stringify({ accessToken, expires_on: 86_400 }),
});

/** A reader whose background `az account get-access-token` has answered. */
const setup = Effect.fnUntraced(function* (input: {
  readonly login: Effect.Effect<AzureLogin>;
  readonly pat?: string;
  readonly respond: (url: URL) => Response | Effect.Effect<Response>;
}) {
  const requests: Array<{ readonly url: URL; readonly authorization: string | undefined }> = [];
  const rest = yield* makeAzureDevOpsRest({
    readLogin: input.login,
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
  yield* Effect.yieldNow;
  return { rest, requests };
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
      const { rest, requests } = yield* setup({
        login: Effect.succeed(login("entra")),
        pat: "pat",
        respond: () => json({ pullRequestId: 42 }),
      });
      expect(yield* rest.read({ args: show() })).toBe('{"pullRequestId":42}');
      expect(requests.map(({ authorization }) => authorization)).toEqual(["Bearer entra"]);
    }),
  );

  it.effect.each([
    { said: "signed-out" as const, sent: [`Basic ${btoa(":pat")}`] },
    // The login may be fine, and then az would not use the PAT.
    { said: "unavailable" as const, sent: [] },
  ])("uses the environment's PAT only when there is no login: $said", ({ said, sent }) =>
    Effect.gen(function* () {
      const { rest, requests } = yield* setup({
        login: Effect.succeed(said),
        pat: "pat",
        respond: () => json({}),
      });
      yield* rest.read({ args: show() });
      expect(requests.map(({ authorization }) => authorization)).toEqual(sent);
    }),
  );

  it.effect("leaves an organization that refuses the login to az, and only that one", () =>
    Effect.gen(function* () {
      const { rest, requests } = yield* setup({
        login: Effect.succeed(login("entra")),
        pat: "pat",
        respond: (url) =>
          url.pathname.startsWith("/acme/")
            ? new Response("<html>Sign in</html>", { status: 203 })
            : json({}),
      });
      expect(yield* rest.read({ args: show() })).toBeNull();
      expect(yield* rest.read({ args: show() })).toBeNull();
      expect(yield* rest.read({ args: show("https://globex.visualstudio.com") })).toBe("{}");
      expect(requests.map(({ authorization }) => authorization)).toEqual([
        "Bearer entra",
        "Bearer entra",
      ]);
    }),
  );

  it.effect("drops the token of an account az has left", () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<AzureLogin>();
      const answers = [Deferred.await(first), Effect.succeed(login("second"))];
      const { rest, requests } = yield* setup({
        login: Effect.suspend(() => answers.shift() ?? Effect.die("asked again")),
        respond: () => json({}),
      });
      rest.accountChanged();
      yield* Deferred.succeed(first, login("first"));
      yield* Effect.yieldNow;
      expect(yield* rest.read({ args: show() })).toBeNull();
      yield* Effect.yieldNow;
      expect(yield* rest.read({ args: show() })).toBe("{}");
      expect(requests.map(({ authorization }) => authorization)).toEqual(["Bearer second"]);
    }),
  );

  it.effect("files policies under the pull request's own project, looked up once", () =>
    Effect.gen(function* () {
      const { rest, requests } = yield* setup({
        login: Effect.succeed(login("entra")),
        respond: (url) =>
          url.pathname.includes("/policy/")
            ? json({ count: 1, value: [{ status: "approved" }] })
            : json({ pullRequestId: 42, repository: { project: { id: "p-1" } } }),
      });
      expect(yield* rest.read({ args: POLICIES })).toBe('[{"status":"approved"}]');
      yield* rest.read({ args: POLICIES });
      expect(requests.map(({ url }) => url.pathname)).toEqual([
        "/acme/_apis/git/pullrequests/42",
        "/acme/p-1/_apis/policy/evaluations",
        "/acme/p-1/_apis/policy/evaluations",
      ]);
      expect(requests[1]?.url.searchParams.get("artifactId")).toBe(
        "vstfs:///CodeReview/CodeReviewId/p-1/42",
      );
    }),
  );

  it.effect("hands az a response past the output limit, and a host that does not answer", () =>
    Effect.gen(function* () {
      let respond = (): Response | Effect.Effect<Response> => json({ title: "x".repeat(64) });
      const { rest, requests } = yield* setup({
        login: Effect.succeed(login("entra")),
        respond: () => respond(),
      });
      expect(yield* rest.read({ args: show(), maxOutputBytes: 16 })).toBeNull();
      respond = () => Effect.never;
      const stalled = yield* Effect.forkChild(rest.read({ args: show() }), {
        startImmediately: true,
      });
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(stalled)).toBeNull();
      // Later reads do not wait for the same timeout.
      expect(yield* rest.read({ args: show() })).toBeNull();
      expect(requests).toHaveLength(2);
    }),
  );
});
