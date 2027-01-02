import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import { refineUnknownRemoteProvider } from "@t3tools/source-control-core/server/discovery";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import { driver } from "./driver.ts";
import { withGitPrefixes } from "./gitPatchPrefixes.ts";

const BASE = "https://acme.test/bitbucket";
const REPOSITORY = { cwd: "/repo", host: "acme.test", repository: "WEB/shop" };
const SHOP = "/rest/api/latest/projects/WEB/repos/shop";

interface Sent {
  readonly method: string;
  /** The path and query below the server URL. */
  readonly path: string;
  readonly origin: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown> | null;
}
type Reply = { readonly status?: number; readonly body?: unknown; readonly headers?: HeadersInit };

const withDriver = <A, E>(
  reply: (request: Sent) => Reply,
  use: (driver: SourceControlDriverInstance, sent: ReadonlyArray<Sent>) => Effect.Effect<A, E>,
  beforeReply: Effect.Effect<void> = Effect.void,
) => {
  const sent: Array<Sent> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const entry: Sent = {
        method: request.method,
        origin: url.origin,
        path: `${url.pathname.replace(/^\/bitbucket/u, "")}${url.search}`,
        authorization: request.headers.authorization,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : null,
      };
      sent.push(entry);
      const { status = 200, body, headers } = reply(entry);
      return HttpClientResponse.fromWeb(
        request,
        new Response(body === undefined ? null : JSON.stringify(body), {
          status,
          headers: { "x-ausername": "mo", ...headers },
        }),
      );
    }).pipe(Effect.tap(beforeReply)),
  );
  return driver.make.pipe(
    Effect.flatMap((instance) => use(instance, sent)),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sourceControlHosts: {
              "bitbucket-data-center": { serverUrl: `${BASE}/`, accessToken: "secret" },
            },
          },
        }),
        SourceControlRateLimit.layer,
        FeatureFlags.layerTest(),
        Digest.layerWebCrypto,
        NodeServices.layer,
        Layer.succeed(HttpClient.HttpClient, http),
      ).pipe(Layer.orDie),
    ),
  );
};

const user = (name: string) => ({ name, slug: name, displayName: name });
const shop = {
  id: 1,
  slug: "shop",
  name: "shop",
  project: { key: "WEB" },
  links: { clone: [{ name: "ssh", href: "ssh://git@ssh.acme.test:7999/web/shop.git" }] },
};
const pullRequest = (fields: Record<string, unknown> = {}) => ({
  id: 7,
  version: 3,
  title: "Checkout",
  state: "OPEN",
  draft: false,
  createdDate: 1,
  updatedDate: 2,
  fromRef: { id: "refs/heads/f", displayId: "f", latestCommit: "a".repeat(40), repository: shop },
  toRef: {
    id: "refs/heads/main",
    displayId: "main",
    latestCommit: "b".repeat(40),
    repository: shop,
  },
  author: { user: user("ada") },
  reviewers: [{ user: user("grace"), status: "APPROVED", approved: true }],
  links: { self: [{ href: `${BASE}/projects/WEB/repos/shop/pull-requests/7` }] },
  ...fields,
});
const problem = (exceptionName: string, fields: Record<string, unknown> = {}) => ({
  errors: [
    { message: "Refused.", exceptionName: `com.atlassian.bitbucket.${exceptionName}`, ...fields },
  ],
});

describe("Bitbucket Data Center driver", () => {
  it.effect("never sends the token past the configured server", () =>
    withDriver(
      () => ({ status: 302, headers: { location: "https://login.elsewhere.test/rest/api" } }),
      Effect.fnUntraced(function* ({ pullRequests }, sent) {
        const error = yield* Effect.flip(
          pullRequests!.getChangeRequest({ ...REPOSITORY, number: 7 }),
        );
        expect(error.detail).toContain("redirected");
        expect(sent.map(({ origin }) => origin)).toEqual(["https://acme.test"]);
        expect(sent[0]?.authorization).toBe("Bearer secret");

        // A project on another server is refused before anything is sent.
        const other = yield* Effect.flip(
          pullRequests!.comment({
            ...REPOSITORY,
            host: "bitbucket.other.test",
            number: 7,
            body: "x",
          }),
        );
        expect(other.reason).toBe("unauthenticated");
        expect(sent).toHaveLength(1);
      }),
    ),
  );

  it.effect("stops waiting for a slow SSH host but uses its answer on the next lookup", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      yield* withDriver(
        () => ({ body: { values: [shop], isLastPage: true } }),
        Effect.fnUntraced(function* ({ discovery }, sent) {
          const lookup = refineUnknownRemoteProvider({
            specs: [discovery],
            cwd: "/repo",
            process: { run: () => Effect.die("unexpected command") },
            context: {
              remoteName: "origin",
              remoteUrl: "git@ssh.acme.test:web/shop.git",
              provider: {
                kind: SourceControlProviderKind.make("unknown"),
                name: "ssh.acme.test",
                baseUrl: "https://ssh.acme.test",
              },
            },
          });
          const first = yield* lookup.pipe(Effect.forkChild);
          yield* TestClock.adjust("3 seconds");
          assert.isDefined(first.pollUnsafe());
          assert.deepStrictEqual(yield* Fiber.join(first), { provider: null, settled: false });

          yield* Deferred.succeed(release, undefined);
          assert.strictEqual((yield* lookup).provider?.kind, "bitbucket-data-center");
          assert.strictEqual(sent.length, 1);
        }),
        Deferred.await(release),
      );
    }),
  );

  it.effect("keys HTTP and SSH remotes by the web address and leaves other hosts alone", () =>
    withDriver(
      () => ({ body: { values: [shop], isLastPage: true } }),
      Effect.fnUntraced(function* ({ sourceControl, discovery }) {
        assert(discovery.type === "api");
        const identityOf = (remoteUrl: string) =>
          sourceControl.refineRepositoryIdentity!({
            identity: {
              canonicalKey: "as/written",
              locator: { source: "git-remote", remoteName: "origin", remoteUrl },
              rootPath: "/repo",
              provider: SourceControlProviderKind.make("unknown"),
            },
            resolveContext: ({ cwd, context }) =>
              discovery.refineUnknownRemote!({ cwd, context }).pipe(
                Effect.orDie,
                Effect.map((provider) => (provider ? { ...context, provider } : context)),
              ),
          });
        for (const remote of [
          "https://acme.test/bitbucket/scm/web/shop.git",
          "ssh://git@ssh.acme.test:7999/web/shop.git",
          "git@ssh.acme.test:web/shop.git",
          "ssh://git@acme.test:7999/web/shop.git",
        ]) {
          expect(yield* identityOf(remote), remote).toMatchObject({
            provider: "bitbucket-data-center",
            canonicalKey: "acme.test/web/shop",
            displayName: "WEB/shop",
            webUrl: `${BASE}/projects/WEB/repos/shop`,
          });
        }
        for (const remote of [
          "https://acme.test/scm/web/shop.git",
          "ssh://git@ssh.acme.test:22/web/shop.git",
          "ssh://git@acme.test:2222/web/shop.git",
          "git@git.other.test:web/shop.git",
        ]) {
          expect((yield* identityOf(remote)).canonicalKey, remote).toBe("as/written");
        }
      }),
    ),
  );

  it.effect("keeps every reviewer when it edits the title", () =>
    withDriver(
      () => ({ body: pullRequest() }),
      Effect.fnUntraced(function* ({ pullRequests }, sent) {
        yield* pullRequests!.updateChangeRequest!({ ...REPOSITORY, number: 7, title: "New" });
        // Bitbucket removes the reviewers an update leaves out.
        expect(sent.at(-1)?.body).toEqual({
          version: 3,
          title: "New",
          reviewers: [{ user: { name: "grace" } }],
        });
      }),
    ),
  );

  it.effect("retries a merge the target branch outran, but not one with new commits", () =>
    Effect.gen(function* () {
      const merge = (moved: Record<string, unknown>) => {
        let version = 3;
        return withDriver(
          ({ method, body }) => {
            if (method === "GET")
              return { body: pullRequest({ version, ...(version > 3 ? moved : {}) }) };
            if (body?.version !== 3) return { body: pullRequest({ version: 5, state: "MERGED" }) };
            version = 4;
            return { status: 409, body: problem("pull.PullRequestOutOfDateException") };
          },
          ({ pullRequests }) =>
            pullRequests!.runAction({ ...REPOSITORY, number: 7, action: "merge" }),
        );
      };
      expect(yield* merge({})).toMatchObject({ state: "merged" });
      const pushed = { ...pullRequest().fromRef, latestCommit: "c".repeat(40) };
      const refused = yield* Effect.flip(merge({ fromRef: pushed }));
      expect(refused.detail).toContain("New commits");
    }),
  );

  it.effect("reads an unchanged pull request again with two requests", () =>
    withDriver(
      ({ path }) => {
        if (path.startsWith(`${SHOP}/pull-requests/7?`)) return { body: pullRequest() };
        if (path.includes("/diff-stats-summary/"))
          return { body: { filesChanged: 1, totalInsertions: 2, totalDeletions: 3 } };
        if (path.endsWith("/merge")) return { body: { conflicted: false, outcome: "CLEAN" } };
        if (path.endsWith("/settings/auto-merge")) return { status: 404 };
        if (path.includes("/settings/")) return { body: {} };
        return { body: { values: [], isLastPage: true } };
      },
      Effect.fnUntraced(function* ({ pullRequests }, sent) {
        const read = pullRequests!.getChangeRequest({ ...REPOSITORY, number: 7 });
        expect(yield* read).toMatchObject({
          additions: 2,
          deletions: 3,
          mergeability: "mergeable",
        });
        const first = sent.length;
        yield* read;
        expect(sent.length - first).toBe(2);
      }),
    ),
  );

  it.effect("tells a refused token, a missing permission and merge vetoes apart", () =>
    Effect.gen(function* () {
      const comment = (reply: Reply) =>
        withDriver(
          () => reply,
          ({ pullRequests }) =>
            Effect.flip(pullRequests!.comment({ ...REPOSITORY, number: 7, body: "x" })),
        );
      // Bitbucket answers 401 to both.
      const expired = problem("AuthenticationRequiredException");
      expect((yield* comment({ status: 401, body: expired })).reason).toBe("unauthenticated");
      const denied = problem("AuthorisationException");
      expect((yield* comment({ status: 401, body: denied })).reason).toBe("forbidden");
      const vetoes = [{ detailedMessage: "Needs 1 approval." }, { summaryMessage: "Open tasks" }];
      const vetoed = problem("pull.PullRequestMergeVetoedException", { vetoes });
      expect((yield* comment({ status: 409, body: vetoed })).detail).toBe(
        "Needs 1 approval. Open tasks",
      );
      const limited = yield* comment({ status: 429, headers: { "retry-after": "30" } });
      expect(limited).toMatchObject({ reason: "rate-limited", retryAt: 30_000 });
    }),
  );
});

it("rewrites Bitbucket's patch prefixes in headers only", () => {
  const patch = [
    "diff --git src://a.md dst://b.md",
    "--- src://a.md",
    "+++ dst://b.md",
    "@@ -1,2 +1 @@",
    " kept",
    "--- src://quoted in a removed line",
    'diff --git "src://\\303\\244" "dst://\\303\\244"',
  ].join("\n");
  expect(withGitPrefixes(patch).split("\n")).toEqual([
    "diff --git a/a.md b/b.md",
    "--- a/a.md",
    "+++ b/b.md",
    "@@ -1,2 +1 @@",
    " kept",
    "--- src://quoted in a removed line",
    'diff --git "a/\\303\\244" "b/\\303\\244"',
  ]);
});
