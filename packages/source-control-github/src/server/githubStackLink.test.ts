import { expect, it } from "@effect/vitest";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";
import { linkGitHubPullRequestStack } from "./githubStackLink.ts";

const signedIn = Layer.mergeAll(
  Layer.succeed(
    GitHubCredentials.GitHubCredentials,
    GitHubCredentials.GitHubCredentials.of({
      get: (host) =>
        Effect.succeed({
          host,
          token: Redacted.make("token"),
          source: "gh" as const,
          fingerprint: "fp",
        }),
      saved: () => Effect.succeedNone,
      fingerprint: () => Effect.succeed("fp"),
      invalidate: () => Effect.void,
    }),
  ),
  Layer.succeed(
    GitHubAppSignIn.GitHubAppSignIn,
    GitHubAppSignIn.GitHubAppSignIn.of({
      enabled: false,
      token: () => Effect.succeedNone,
      invalidate: () => Effect.void,
      start: () => Effect.die("GitHub App sign-in is off"),
      wait: () => Effect.void,
      cancel: () => Effect.void,
    }),
  ),
);

interface FakePullRequest {
  readonly number: number;
  readonly head: string;
  readonly base: string;
}

/** A repository whose open PRs, stacks and branch protections answer the REST endpoints. */
const fakeRepository = (
  pullRequests: ReadonlyArray<FakePullRequest>,
  stacks: Array<{ number: number; layers: Array<number> }>,
  protections: {
    readonly classic?: ReadonlyArray<string>;
    readonly rules?: Readonly<Record<string, ReadonlyArray<string>>>;
  } = {},
) => {
  const posts: Array<{ readonly path: string; readonly body: unknown }> = [];
  const toPull = (pr: FakePullRequest) => ({
    number: pr.number,
    head: { ref: pr.head },
    base: { ref: pr.base, repo: { default_branch: "main" } },
  });
  const toStack = (stack: { number: number; layers: Array<number> }) => ({
    id: stack.number,
    number: stack.number,
    url: `https://api.github.com/stacks/${stack.number}`,
    base: "main",
    pull_requests: stack.layers.map((number) => ({
      number,
      state: "open",
      head: { ref: pullRequests.find((pr) => pr.number === number)!.head },
    })),
  });
  const answer = (path: string, body: unknown): unknown => {
    const [encodedRoute, query = ""] = path.replace("repos/acme/app/", "").split("?");
    const route = decodeURIComponent(encodedRoute!);
    const params = new URLSearchParams(query);
    const ruled = /^rules\/branches\/(.+)$/.exec(route);
    if (ruled) return (protections.rules?.[ruled[1]!] ?? []).map((type) => ({ type }));
    const branch = /^branches\/(.+)$/.exec(route);
    if (branch)
      return { name: branch[1], protected: protections.classic?.includes(branch[1]!) ?? false };
    if (route === "stacks" && body === undefined) {
      const number = Number(params.get("pull_request"));
      return stacks.filter((stack) => stack.layers.includes(number)).map(toStack);
    }
    const added = (body as { pull_requests: Array<number> } | undefined)?.pull_requests ?? [];
    if (route === "stacks") {
      const stack = { number: 900 + stacks.length, layers: added };
      stacks.push(stack);
      return toStack(stack);
    }
    const addTo = /^stacks\/(\d+)\/add$/.exec(route!);
    if (addTo) {
      const stack = stacks.find((candidate) => candidate.number === Number(addTo[1]))!;
      stack.layers.push(...added);
      return toStack(stack);
    }
    if (route === "pulls") {
      const head = params.get("head")!.replace("acme:", "");
      return pullRequests.filter((pr) => pr.head === head).map(toPull);
    }
    return toPull(pullRequests.find((pr) => `pulls/${pr.number}` === route)!);
  };
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const path = `${url.pathname.slice(1)}${url.search}`;
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as unknown)
          : undefined;
      if (request.method === "POST") posts.push({ path, body });
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(answer(path, body)), {
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  const layer = GitHubRest.layer.pipe(
    Layer.provide(Layer.mergeAll(signedIn, Layer.succeed(HttpClient.HttpClient, http))),
    Layer.provideMerge(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
  );
  return { layer, posts, stacks };
};

const link = (number: number, repository: ReturnType<typeof fakeRepository>) =>
  linkGitHubPullRequestStack({ repository: "acme/app", host: "github.com", number }).pipe(
    Effect.provide(repository.layer),
  );

const chain: ReadonlyArray<FakePullRequest> = [
  { number: 1, head: "one", base: "main" },
  { number: 2, head: "two", base: "one" },
  { number: 3, head: "three", base: "two" },
];

it.effect("creates one stack, bottom to top, from a base-branch chain", () =>
  Effect.gen(function* () {
    const repository = fakeRepository(chain, []);
    const stack = yield* link(3, repository);
    expect(stack?.layers.map((layer) => layer.number)).toEqual([1, 2, 3]);
    expect(stack?.url).toBe("https://github.com/acme/app/stack/900");
    expect(repository.posts).toEqual([
      { path: "repos/acme/app/stacks", body: { pull_requests: [1, 2, 3] } },
    ]);
  }),
);

it.effect("extends the stack the layer below tops, and leaves a PR on main alone", () =>
  Effect.gen(function* () {
    const repository = fakeRepository(chain, [{ number: 7, layers: [1, 2] }]);
    expect((yield* link(3, repository))?.layers.map((layer) => layer.number)).toEqual([1, 2, 3]);
    expect(repository.posts).toEqual([
      { path: "repos/acme/app/stacks/7/add", body: { pull_requests: [3] } },
    ]);
    expect(yield* link(1, fakeRepository(chain, []))).toBeNull();
  }),
);

it.effect("leaves a PR on a protected integration branch out of its release PR's stack", () =>
  Effect.gen(function* () {
    const gitflow: ReadonlyArray<FakePullRequest> = [
      { number: 10, head: "develop", base: "main" },
      { number: 11, head: "feature", base: "develop" },
      { number: 20, head: "release/1.x", base: "main" },
      { number: 21, head: "backport", base: "release/1.x" },
    ];
    const repository = fakeRepository(gitflow, [], {
      classic: ["develop"],
      rules: { "release/1.x": ["deletion", "pull_request"] },
    });
    expect(yield* link(11, repository)).toBeNull();
    expect(yield* link(21, repository)).toBeNull();
    expect(repository.posts).toEqual([]);
  }),
);

it.effect("refuses to branch a stack whose layer below already has one above it", () =>
  Effect.gen(function* () {
    const repository = fakeRepository(
      [...chain, { number: 4, head: "four", base: "one" }],
      [{ number: 7, layers: [1, 2] }],
    );
    const error = yield* Effect.flip(link(4, repository));
    expect(error._tag).toBe("GitHubStackBranchedError");
    expect(repository.posts).toEqual([]);
  }),
);
