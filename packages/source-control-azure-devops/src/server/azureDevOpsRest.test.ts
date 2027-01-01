import { describe, expect, it, vi } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { makeAzureDevOpsRestClient, parseAzureDevOpsRestRead } from "./azureDevOpsRest.ts";

const ORG = "https://dev.azure.com/acme";
const PROJECT_ID = "a8fe4088-ad76-4eda-aaaa-e3329713a097";

describe("parseAzureDevOpsRestRead", () => {
  it("translates scoped read-only JSON commands to Azure DevOps REST specs", () => {
    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "show",
        "--detect",
        "false",
        "--id",
        "42",
        "--only-show-errors",
        "--output",
        "json",
        "--organization",
        ORG,
      ]),
    ).toEqual({
      kind: "pr-show",
      organization: ORG,
      pullRequestId: "42",
      url: `${ORG}/_apis/git/pullrequests/42?api-version=7.1`,
    });

    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "policy",
        "list",
        "--detect",
        "false",
        "--id",
        "42",
        "--top",
        "100",
        "--skip",
        "0",
        "--only-show-errors",
        "--output",
        "json",
        "--organization",
        ORG,
      ]),
    ).toEqual({
      kind: "pr-policy-list",
      organization: ORG,
      pullRequestId: "42",
      top: 100,
      skip: 0,
    });

    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "list",
        "--detect",
        "false",
        "--status",
        "active",
        "--source-branch",
        "feat/fast",
        "--top",
        "20",
        "--only-show-errors",
        "--output",
        "json",
        "--organization",
        ORG,
        "--project=My Project",
        "--repository=web",
      ]),
    ).toEqual({
      kind: "pr-list",
      organization: ORG,
      project: "My Project",
      repository: "web",
      url: `${ORG}/My%20Project/_apis/git/repositories/web/pullrequests?searchCriteria.status=active&searchCriteria.sourceRefName=refs%2Fheads%2Ffeat%2Ffast&%24top=20&api-version=7.1`,
    });

    expect(
      parseAzureDevOpsRestRead([
        "devops",
        "invoke",
        "--detect",
        "false",
        "--area",
        "git",
        "--resource",
        "pullRequestIterationChanges",
        "--api-version",
        "7.1",
        "--route-parameters",
        "project=platform",
        "repositoryId=web",
        "pullRequestId=42",
        "iterationId=3",
        "--query-parameters",
        "$top=2000",
        "$skip=0",
        "--only-show-errors",
        "--output",
        "json",
        "--organization",
        ORG,
      ]),
    ).toEqual({
      kind: "devops-invoke",
      organization: ORG,
      url: `${ORG}/platform/_apis/git/repositories/web/pullRequests/42/iterations/3/changes?%24top=2000&%24skip=0&api-version=7.1`,
    });
  });

  it("rejects --detect true, --query, --creator, non-GET writes, and non-cloud orgs without PAT", () => {
    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "show",
        "--detect",
        "true",
        "--id",
        "42",
        "--output",
        "json",
        "--organization",
        ORG,
      ]),
    ).toBeNull();
    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "list",
        "--detect",
        "false",
        "--creator",
        "dev@example.com",
        "--output",
        "json",
        "--organization",
        ORG,
        "--project=p",
        "--repository=r",
      ]),
    ).toBeNull();
    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "show",
        "--detect",
        "false",
        "--id",
        "42",
        "--output",
        "json",
        "--organization",
        "https://ado.internal.corp/DefaultCollection",
      ]),
    ).toBeNull();
  });

  it("enforces canonical cloud org URLs, exact ref prefixes, unique flag aliases, and exact invoke routes", () => {
    const encodedBranch = parseAzureDevOpsRestRead([
      "repos",
      "pr",
      "list",
      "--detect",
      "false",
      "--source-branch=refs/heads/feat%2Ffoo",
      "--status",
      "active",
      "--top",
      "20",
      "--only-show-errors",
      "--output",
      "json",
      "--organization",
      ORG,
      "--project",
      "platform",
      "--repository",
      "web",
    ]);
    expect(encodedBranch?.kind).toBe("pr-list");
    if (encodedBranch?.kind === "pr-list") {
      expect(new URL(encodedBranch.url).searchParams.get("searchCriteria.sourceRefName")).toBe(
        "refs/heads/feat/foo",
      );
    }

    // Only refs/heads/, refs/pull/, refs/tags/ are recognized prefixes; `refs/feature` gets `refs/heads/`.
    const refsFeature = parseAzureDevOpsRestRead([
      "repos",
      "pr",
      "list",
      "--detect",
      "false",
      "--source-branch=refs/feature",
      "--output",
      "json",
      "--organization",
      ORG,
      "--project",
      "platform",
      "--repository",
      "web",
    ]);
    expect(refsFeature?.kind).toBe("pr-list");
    if (refsFeature?.kind === "pr-list") {
      expect(new URL(refsFeature.url).searchParams.get("searchCriteria.sourceRefName")).toBe(
        "refs/heads/refs/feature",
      );
    }

    // Conflicting flag aliases must fall back to az.
    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "show",
        "--detect",
        "false",
        "--id",
        "42",
        "--output",
        "json",
        "-o",
        "json",
        "--organization",
        ORG,
      ]),
    ).toBeNull();
    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "show",
        "--detect",
        "false",
        "--id",
        "42",
        "--output",
        "json",
        "--organization",
        ORG,
        "--org",
        "https://dev.azure.com/other",
      ]),
    ).toBeNull();

    // Extra route parameters (like `threadId`) target a different endpoint; defer to az.
    expect(
      parseAzureDevOpsRestRead([
        "devops",
        "invoke",
        "--detect",
        "false",
        "--area",
        "git",
        "--resource",
        "pullRequestThreads",
        "--route-parameters",
        "project=platform",
        "repositoryId=web",
        "pullRequestId=42",
        "threadId=9",
        "--output",
        "json",
        "--organization",
        ORG,
      ]),
    ).toBeNull();

    // Literal `+` in raw CLI query args has ambiguous space semantics in `az`; defer to `az`.
    expect(
      parseAzureDevOpsRestRead([
        "repos",
        "pr",
        "list",
        "--detect",
        "false",
        "--source-branch=feat+bar",
        "--output",
        "json",
        "--organization",
        ORG,
        "--project",
        "platform",
        "--repository",
        "web",
      ]),
    ).toBeNull();

    for (const badOrg of [
      "https://user:pass@dev.azure.com/acme",
      "https://dev.azure.com:8443/acme",
      "https://dev.azure.com:443/acme",
      "https://dev.azure.com/acme?extra=1",
      "https://dev.azure.com/acme?",
      "https://dev.azure.com/acme#",
      "https://dev.azure.com/old/../acme",
      "https://dev.azure.com",
      "https://dev.azure.com/acme/extra",
      "https://org.other.visualstudio.com",
      "https://acme.visualstudio.com/path",
      "https://example.invalid:8443/collection",
    ]) {
      expect(
        parseAzureDevOpsRestRead([
          "repos",
          "pr",
          "show",
          "--detect",
          "false",
          "--id",
          "42",
          "--output",
          "json",
          "--organization",
          badOrg,
        ]),
      ).toBeNull();
    }
  });
});

describe("makeAzureDevOpsRestClient", () => {
  const showArgs = (id: number) => [
    "repos",
    "pr",
    "show",
    "--detect",
    "false",
    "--id",
    String(id),
    "--only-show-errors",
    "--output",
    "json",
    "--organization",
    ORG,
  ];
  const policyArgs = (id: number) => [
    "repos",
    "pr",
    "policy",
    "list",
    "--detect",
    "false",
    "--id",
    String(id),
    "--top",
    "100",
    "--skip",
    "0",
    "--only-show-errors",
    "--output",
    "json",
    "--organization",
    ORG,
  ];

  it.effect("caches one Entra token across concurrent reads and learns projectId per PR", () =>
    Effect.gen(function* () {
      let tokenCalls = 0;
      const requestedUrls: Array<string> = [];
      const authHeaders: Array<string | undefined> = [];
      const http = HttpClient.make((request) => {
        requestedUrls.push(request.url);
        authHeaders.push(request.headers.authorization);
        if (request.url.includes("/_apis/git/pullrequests/")) {
          const id = Number(request.url.match(/pullrequests\/(\d+)/u)?.[1] ?? 0);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  pullRequestId: id,
                  repository: { name: "web", project: { id: PROJECT_ID, name: "platform" } },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ count: 1, value: [{ evaluationId: "e1" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });

      const rest = yield* makeAzureDevOpsRestClient({
        httpClient: http,
        fetchEntraTokenJson: Effect.gen(function* () {
          tokenCalls += 1;
          const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          return JSON.stringify({
            accessToken: "entra-token-1",
            expires_on: nowSec + 3600,
          });
        }),
        readEnvPat: Effect.succeed(null),
      });

      // Before seeing PR 42, policy list cannot guess its projectId (cross-project safety).
      expect(rest.hasProjectIdForPullRequest(ORG, "42")).toBe(false);
      expect(yield* rest.tryRead({ args: policyArgs(42) })).toBeNull();

      // Fetch PR 42 and PR 43 concurrently -> only 1 token fetch.
      const [pr42, pr43] = yield* Effect.all(
        [rest.tryRead({ args: showArgs(42) }), rest.tryRead({ args: showArgs(43) })],
        { concurrency: 2 },
      );
      expect(pr42?.stdout).toContain('"pullRequestId":42');
      expect(pr43?.stdout).toContain('"pullRequestId":43');
      expect(tokenCalls).toBe(1);
      expect(rest.hasProjectIdForPullRequest(ORG, "42")).toBe(true);
      expect(rest.hasProjectIdForPullRequest(ORG, "99")).toBe(false);

      // Policy list for PR 42 now hits REST directly and unwraps `.value`.
      const policies = yield* rest.tryRead({ args: policyArgs(42) });
      expect(JSON.parse(policies?.stdout ?? "null")).toEqual([{ evaluationId: "e1" }]);
      expect(tokenCalls).toBe(1);
      expect(authHeaders.every((h) => h === "Bearer entra-token-1")).toBe(true);
      expect(
        requestedUrls.some((u) =>
          u.includes(`/${PROJECT_ID}/_apis/policy/evaluations?artifactId=`),
        ),
      ).toBe(true);
    }),
  );

  it.effect("uses AZURE_DEVOPS_EXT_PAT without spawning az and marks 203 orgs CLI-only", () =>
    Effect.gen(function* () {
      const fetchToken = vi.fn(() => Effect.succeed(null));
      let httpCalls = 0;
      const http = HttpClient.make((request) => {
        httpCalls += 1;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("<html>Sign in</html>", {
              status: 203,
              headers: { "content-type": "text/html" },
            }),
          ),
        );
      });

      const rest = yield* makeAzureDevOpsRestClient({
        httpClient: http,
        fetchEntraTokenJson: Effect.suspend(fetchToken),
        readEnvPat: Effect.succeed("my-pat"),
      });

      // First call gets 203 -> returns null (fallback to CLI) and backs off the org.
      expect(yield* rest.tryRead({ args: showArgs(42) })).toBeNull();
      // Second call immediately skips HTTP because the org is backed off as CLI-only.
      expect(yield* rest.tryRead({ args: showArgs(43) })).toBeNull();
      expect(httpCalls).toBe(1);
      expect(fetchToken).not.toHaveBeenCalled();
    }),
  );

  it.effect("refreshes Entra token once on 401 and retries", () =>
    Effect.gen(function* () {
      let tokenNum = 0;
      const http = HttpClient.make((request) => {
        if (request.headers.authorization === "Bearer token-1") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 401 })),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ pullRequestId: 42 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });

      const rest = yield* makeAzureDevOpsRestClient({
        httpClient: http,
        fetchEntraTokenJson: Effect.gen(function* () {
          tokenNum += 1;
          const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          return JSON.stringify({
            accessToken: `token-${tokenNum}`,
            expires_on: nowSec + 3600,
          });
        }),
        readEnvPat: Effect.succeed(null),
      });

      const out = yield* rest.tryRead({ args: showArgs(42) });
      expect(out?.stdout).toBe('{"pullRequestId":42}');
      expect(tokenNum).toBe(2);
    }),
  );

  it.effect(
    "truncates oversized responses to maxOutputBytes and falls back on 404/429 without org backoff",
    () =>
      Effect.gen(function* () {
        let status = 200;
        let calls = 0;
        const http = HttpClient.make((request) => {
          calls += 1;
          if (status !== 200) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("", { status })),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ pullRequestId: 42, title: "x".repeat(200) }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        });

        const rest = yield* makeAzureDevOpsRestClient({
          httpClient: http,
          fetchEntraTokenJson: Effect.succeed(null),
          readEnvPat: Effect.succeed("my-pat"),
        });

        const truncated = yield* rest.tryRead({ args: showArgs(42), maxOutputBytes: 32 });
        expect(truncated?.stdoutTruncated).toBe(true);
        expect(Buffer.byteLength(truncated?.stdout ?? "", "utf8")).toBeLessThanOrEqual(32);

        // 404 and 429 return null (CLI handles error classification) without backing off the org.
        status = 404;
        expect(yield* rest.tryRead({ args: showArgs(999) })).toBeNull();
        status = 429;
        expect(yield* rest.tryRead({ args: showArgs(999) })).toBeNull();
        status = 200;
        expect(yield* rest.tryRead({ args: showArgs(42) })).not.toBeNull();
        expect(calls).toBe(4);
      }),
  );

  it.effect("backs off orgs returning 200 HTML and stops delaying policy reads", () =>
    Effect.gen(function* () {
      let calls = 0;
      const http = HttpClient.make((request) => {
        calls += 1;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("<html>Sign in</html>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
          ),
        );
      });

      const rest = yield* makeAzureDevOpsRestClient({
        httpClient: http,
        fetchEntraTokenJson: Effect.succeed(null),
        readEnvPat: Effect.succeed("my-pat"),
      });

      expect(yield* rest.shouldWaitForProjectId(ORG, "42")).toBe(true);
      expect(yield* rest.tryRead({ args: showArgs(42) })).toBeNull();
      expect(yield* rest.shouldWaitForProjectId(ORG, "42")).toBe(false);
      expect(yield* rest.tryRead({ args: showArgs(43) })).toBeNull();
      expect(calls).toBe(1);
    }),
  );

  it.effect(
    "deduplicates concurrent 401 refreshes into one subprocess and invalidates on config-dir change",
    () =>
      Effect.gen(function* () {
        let tokenCalls = 0;
        let configDir = "/cfg-a";
        const http = HttpClient.make((request) => {
          if (request.headers.authorization === "Bearer token-1") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("", { status: 401 })),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ pullRequestId: 42 }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        });

        const rest = yield* makeAzureDevOpsRestClient({
          httpClient: http,
          fetchEntraTokenJson: Effect.gen(function* () {
            tokenCalls += 1;
            const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
            return JSON.stringify({
              accessToken: `token-${tokenCalls}`,
              expires_on: nowSec + 3600,
            });
          }),
          readEnvPat: Effect.succeed(null),
          readAzureConfigDir: Effect.sync(() => configDir),
        });

        // 5 simultaneous 401s must trigger only 1 initial fetch + 1 shared refresh = 2 total.
        const results = yield* Effect.forEach(
          [1, 2, 3, 4, 5],
          (id) => rest.tryRead({ args: showArgs(id) }),
          { concurrency: "unbounded" },
        );
        expect(results.every((r) => r?.stdout === '{"pullRequestId":42}')).toBe(true);
        expect(tokenCalls).toBe(2);

        // Switching AZURE_CONFIG_DIR forces a fresh token fetch.
        configDir = "/cfg-b";
        expect(yield* rest.tryRead({ args: showArgs(6) })).not.toBeNull();
        expect(tokenCalls).toBe(3);
      }),
  );

  it.effect(
    "stops streaming past maxOutputBytes at valid UTF-8 boundaries, times out stalled bodies, and rejects invalid JSON",
    () =>
      Effect.gen(function* () {
        let chunksPulled = 0;
        const oversizedHttp = HttpClient.make((request) => {
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              chunksPulled += 1;
              if (chunksPulled > 5) {
                controller.close();
                return;
              }
              // 4-byte UTF-8 emoji: must never be cut mid-character or pull chunks past maxOutputBytes.
              controller.enqueue(new TextEncoder().encode("😀"));
            },
          });
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
            ),
          );
        });

        const oversizedRest = yield* makeAzureDevOpsRestClient({
          httpClient: oversizedHttp,
          fetchEntraTokenJson: Effect.succeed(null),
          readEnvPat: Effect.succeed("my-pat"),
        });

        const truncated = yield* oversizedRest.tryRead({ args: showArgs(42), maxOutputBytes: 2 });
        expect(truncated?.stdoutTruncated).toBe(true);
        expect(Buffer.byteLength(truncated?.stdout ?? "", "utf8")).toBeLessThanOrEqual(2);
        expect(truncated?.stdout).toBe("");
        expect(chunksPulled).toBe(1);

        // Stalled body stream must time out cleanly rather than hanging forever.
        const stalledHttp = HttpClient.make((request) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"pullRequestId":'));
            },
          });
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
            ),
          );
        });
        const stalledRest = yield* makeAzureDevOpsRestClient({
          httpClient: stalledHttp,
          fetchEntraTokenJson: Effect.succeed(null),
          readEnvPat: Effect.succeed("my-pat"),
        });
        const fiber = yield* stalledRest
          .tryRead({ args: showArgs(42), timeoutMs: 10 })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("15 millis");
        expect(yield* Fiber.join(fiber)).toBeNull();

        // HTTP 200 with malformed JSON falls back to CLI instead of succeeding.
        const brokenJsonHttp = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("{", { status: 200, headers: { "content-type": "application/json" } }),
            ),
          ),
        );
        const brokenJsonRest = yield* makeAzureDevOpsRestClient({
          httpClient: brokenJsonHttp,
          fetchEntraTokenJson: Effect.succeed(null),
          readEnvPat: Effect.succeed("my-pat"),
        });
        expect(yield* brokenJsonRest.tryRead({ args: showArgs(42) })).toBeNull();
      }),
  );

  it.effect(
    "stops immediately on exact-limit chunks without stalling and releases permits on hanging stream cancels",
    () =>
      Effect.gen(function* () {
        let pulls = 0;
        const exactHttp = HttpClient.make((request) => {
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              if (pulls === 1) {
                controller.enqueue(new TextEncoder().encode("ab"));
                return;
              }
              return new Promise<void>(() => {});
            },
          });
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
            ),
          );
        });
        const exactRest = yield* makeAzureDevOpsRestClient({
          httpClient: exactHttp,
          fetchEntraTokenJson: Effect.succeed(null),
          readEnvPat: Effect.succeed("my-pat"),
        });
        const capped = yield* exactRest.tryRead({ args: showArgs(42), maxOutputBytes: 2 });
        expect(capped?.stdout).toBe("ab");
        expect(capped?.stdoutTruncated).toBe(true);
        expect(pulls).toBe(1);

        // 10 hanging cancellations must not hold all 10 permits past timeoutMs.
        let reqCount = 0;
        const cancelHangHttp = HttpClient.make((request) => {
          reqCount += 1;
          if (reqCount <= 10) {
            const body = new ReadableStream<Uint8Array>({
              pull() {
                return new Promise<void>(() => {});
              },
              cancel() {
                return new Promise<void>(() => {});
              },
            });
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(body, {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ pullRequestId: 99 }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        });
        const cancelRest = yield* makeAzureDevOpsRestClient({
          httpClient: cancelHangHttp,
          fetchEntraTokenJson: Effect.succeed(null),
          readEnvPat: Effect.succeed("my-pat"),
        });
        const stalled = yield* Effect.forEach(
          [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          (id) => cancelRest.tryRead({ args: showArgs(id), timeoutMs: 20 }),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("25 millis");
        expect((yield* Fiber.join(stalled)).every((r) => r === null)).toBe(true);

        const next = yield* cancelRest.tryRead({ args: showArgs(99), timeoutMs: 20 });
        expect(next?.stdout).toBe('{"pullRequestId":99}');
      }),
  );

  it.effect(
    "discards an in-flight Entra token fetch when invalidateToken fires before it completes",
    () =>
      Effect.gen(function* () {
        const fetchAStarted = yield* Deferred.make<void>();
        const releaseFetchA = yield* Deferred.make<void>();
        let fetchNum = 0;
        const authSeen: Array<string | undefined> = [];
        const http = HttpClient.make((request) => {
          authSeen.push(request.headers.authorization);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ pullRequestId: 42 }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        });

        const rest = yield* makeAzureDevOpsRestClient({
          httpClient: http,
          fetchEntraTokenJson: Effect.gen(function* () {
            fetchNum += 1;
            const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
            if (fetchNum === 1) {
              yield* Deferred.succeed(fetchAStarted, undefined);
              yield* Deferred.await(releaseFetchA);
              return JSON.stringify({ accessToken: "token-A", expires_on: nowSec + 3600 });
            }
            return JSON.stringify({ accessToken: "token-B", expires_on: nowSec + 3600 });
          }),
          readEnvPat: Effect.succeed(null),
        });

        const firstFiber = yield* rest
          .tryRead({ args: showArgs(42) })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(fetchAStarted);
        rest.invalidateToken();
        yield* Deferred.succeed(releaseFetchA, undefined);
        // Stale token-A must not be used or cached.
        expect(yield* Fiber.join(firstFiber)).toBeNull();

        const second = yield* rest.tryRead({ args: showArgs(42) });
        expect(second?.stdout).toBe('{"pullRequestId":42}');
        expect(authSeen).toEqual(["Bearer token-B"]);
      }),
  );

  it.effect(
    "ignores compressed Content-Length, cancels promptly on caller interrupt, and never reuses expired short-lived tokens",
    () =>
      Effect.gen(function* () {
        // 1. Compressed response where Content-Length reflects compressed bytes, not decompressed JSON.
        const largePayload = JSON.stringify({ pullRequestId: 42, body: "a".repeat(20_000) });
        const gzipHttp = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(largePayload, {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  "content-encoding": "gzip",
                  "content-length": "469",
                },
              }),
            ),
          ),
        );
        const gzipRest = yield* makeAzureDevOpsRestClient({
          httpClient: gzipHttp,
          fetchEntraTokenJson: Effect.succeed(null),
          readEnvPat: Effect.succeed("my-pat"),
        });
        const uncompressed = yield* gzipRest.tryRead({ args: showArgs(42) });
        expect(uncompressed?.stdout).toBe(largePayload);
        expect(uncompressed?.stdoutTruncated).toBe(false);

        // 2. Caller interruption returns immediately without waiting for timeoutMs.
        const started = yield* Deferred.make<void>();
        const hangingHttp = HttpClient.make(() =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        );
        const interruptRest = yield* makeAzureDevOpsRestClient({
          httpClient: hangingHttp,
          fetchEntraTokenJson: Effect.succeed(null),
          readEnvPat: Effect.succeed("my-pat"),
        });
        const fiber = yield* interruptRest
          .tryRead({ args: showArgs(42), timeoutMs: 30_000 })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        // Without TestClock advancement, interrupting must complete immediately (not wait 30s).
        yield* Fiber.interrupt(fiber);

        // 3. Token expiring in 3s is never reused past 3s and hasActiveCredentials flips false.
        let tokenFetches = 0;
        const authSeen: Array<string | undefined> = [];
        const shortLivedHttp = HttpClient.make((request) => {
          authSeen.push(request.headers.authorization);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ pullRequestId: 42 }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        });
        const shortRest = yield* makeAzureDevOpsRestClient({
          httpClient: shortLivedHttp,
          fetchEntraTokenJson: Effect.gen(function* () {
            tokenFetches += 1;
            const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
            return JSON.stringify({
              accessToken: `short-${tokenFetches}`,
              expires_on: nowSec + 3,
            });
          }),
          readEnvPat: Effect.succeed(null),
        });

        expect(shortRest.hasActiveCredentials()).toBe(false);
        expect(yield* shortRest.tryRead({ args: showArgs(42) })).not.toBeNull();
        expect(shortRest.hasActiveCredentials()).toBe(true);

        yield* TestClock.adjust("4 seconds");
        expect(shortRest.hasActiveCredentials()).toBe(false);
        expect(yield* shortRest.tryRead({ args: showArgs(42) })).not.toBeNull();
        expect(tokenFetches).toBe(2);
        expect(authSeen).toEqual(["Bearer short-1", "Bearer short-2"]);
      }),
  );

  it.effect(
    "rechecks token expiry after a slow fetch and after acquiring a queued HTTP permit",
    () =>
      Effect.gen(function* () {
        // 1. Slow token fetch that resolves after the token already expired must not send or cache it.
        const slowFetchHttpCalls: Array<string | undefined> = [];
        const slowFetchHttp = HttpClient.make((request) => {
          slowFetchHttpCalls.push(request.headers.authorization);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ pullRequestId: 42 }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        });
        const slowRest = yield* makeAzureDevOpsRestClient({
          httpClient: slowFetchHttp,
          fetchEntraTokenJson: Effect.gen(function* () {
            const beforeSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
            yield* Effect.sleep("5 seconds");
            return JSON.stringify({ accessToken: "stale-slow", expires_on: beforeSec + 2 });
          }),
          readEnvPat: Effect.succeed(null),
        });
        const slowFiber = yield* slowRest
          .tryRead({ args: showArgs(42) })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("5 seconds");
        expect(yield* Fiber.join(slowFiber)).toBeNull();
        expect(slowFetchHttpCalls).toEqual([]);
        expect(slowRest.hasActiveCredentials()).toBe(false);

        // 2. Queued request whose token expires while waiting behind 10 busy permits refreshes before sending.
        const releaseBusy = yield* Deferred.make<void>();
        const allTenStarted = yield* Deferred.make<void>();
        let activeBusy = 0;
        const queuedAuthSeen: Array<string | undefined> = [];
        const queuedHttp = HttpClient.make((request) => {
          queuedAuthSeen.push(request.headers.authorization);
          if (request.url.includes("/pullrequests/99?")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ pullRequestId: 99 }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            );
          }
          activeBusy += 1;
          return (
            activeBusy === 10 ? Deferred.succeed(allTenStarted, undefined) : Effect.void
          ).pipe(
            Effect.andThen(Deferred.await(releaseBusy)),
            Effect.as(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ pullRequestId: 1 }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            ),
          );
        });
        let queuedTokens = 0;
        const queuedRest = yield* makeAzureDevOpsRestClient({
          httpClient: queuedHttp,
          fetchEntraTokenJson: Effect.gen(function* () {
            queuedTokens += 1;
            const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
            return JSON.stringify({
              accessToken: `tok-${queuedTokens}`,
              expires_on: nowSec + (queuedTokens === 1 ? 2 : 3600),
            });
          }),
          readEnvPat: Effect.succeed(null),
        });
        const busyFibers = yield* Effect.forEach(
          [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          (id) => queuedRest.tryRead({ args: showArgs(id) }),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(allTenStarted);

        // 11th request acquires tok-1, then blocks on the 10-permit semaphore.
        const eleventh = yield* queuedRest
          .tryRead({ args: showArgs(99) })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        // Advance clock past tok-1 expiry (2s), then free the 10 permits.
        yield* TestClock.adjust("3 seconds");
        yield* Deferred.succeed(releaseBusy, undefined);
        yield* Fiber.join(busyFibers);
        const eleventhOut = yield* Fiber.join(eleventh);
        expect(eleventhOut?.stdout).toBe('{"pullRequestId":99}');
        expect(queuedAuthSeen.at(-1)).toBe("Bearer tok-2");
        expect(queuedTokens).toBe(2);
      }),
  );

  it.effect(
    "refreshes a queued request's token when invalidateToken fires while waiting for an HTTP permit",
    () =>
      Effect.gen(function* () {
        const releaseBusy = yield* Deferred.make<void>();
        const allTenStarted = yield* Deferred.make<void>();
        let activeBusy = 0;
        const authByPr = new Map<string, string | undefined>();
        const http = HttpClient.make((request) => {
          const id = /\/pullrequests\/(\d+)/u.exec(request.url)?.[1] ?? "";
          authByPr.set(id, request.headers.authorization);
          if (id === "99") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ pullRequestId: 99 }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            );
          }
          activeBusy += 1;
          return (
            activeBusy === 10 ? Deferred.succeed(allTenStarted, undefined) : Effect.void
          ).pipe(
            Effect.andThen(Deferred.await(releaseBusy)),
            Effect.as(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ pullRequestId: Number(id) }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            ),
          );
        });
        let accountTokens = 0;
        const rest = yield* makeAzureDevOpsRestClient({
          httpClient: http,
          fetchEntraTokenJson: Effect.gen(function* () {
            accountTokens += 1;
            const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
            return JSON.stringify({
              accessToken: accountTokens === 1 ? "account-A" : "account-B",
              expires_on: nowSec + 3600,
            });
          }),
          readEnvPat: Effect.succeed(null),
        });

        const busyFibers = yield* Effect.forEach(
          [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          (id) => rest.tryRead({ args: showArgs(id) }),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(allTenStarted);

        const queued = yield* rest
          .tryRead({ args: showArgs(99) })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        // Switch accounts while PR 99 is queued on the semaphore.
        rest.invalidateToken();
        yield* Deferred.succeed(releaseBusy, undefined);
        yield* Fiber.join(busyFibers);
        const out = yield* Fiber.join(queued);
        expect(out?.stdout).toBe('{"pullRequestId":99}');
        expect(authByPr.get("99")).toBe("Bearer account-B");
      }),
  );
});
