import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A real socket server verifies the HTTP wire format.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The socket fixture owns its temporary directory.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Keep the native socket path within the temporary directory.
import * as NodePath from "node:path";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { ChildProcessSpawner } from "effect/process";
import { VcsProcessTimeoutError } from "@t3tools/contracts";
import { HttpClient, HttpClientResponse, HttpClientRequest } from "effect/http";
import { GraphQLClient } from "effect/graphql";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubHttpClient from "./GitHubHttpClient.ts";
import * as GitHubGraphQlClient from "./gitHubGraphQlClient.ts";
import { PullRequestBatchesGraphQLGroup } from "./pullRequestBatches.graphql.ts";
import { driver } from "./driver.ts";

const appSignedOut = Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
  enabled: false,
  token: () => Effect.succeedNone,
  invalidate: () => Effect.void,
});

const NOW = Date.parse("2026-10-05T12:00:00.000Z");

function harness(respond: (request: HttpClientRequest.HttpClientRequest) => Response) {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  let tokens = ["first", "second"];
  let invalidations = 0;
  let credentialReads = 0;
  const credentials = Layer.succeed(
    GitHubCredentials.GitHubCredentials,
    GitHubCredentials.GitHubCredentials.of({
      get: (host) =>
        Effect.sync(() => {
          credentialReads++;
          return {
            host,
            token: Redacted.make(tokens[0]!),
            source: "gh" as const,
            fingerprint: `${host}:${tokens[0]}`,
          };
        }),
      saved: () => Effect.succeedNone,
      fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
      invalidate: () =>
        Effect.sync(() => {
          invalidations++;
          tokens = tokens.slice(1);
        }),
    }),
  );
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push(request);
      return Effect.succeed(HttpClientResponse.fromWeb(request, respond(request)));
    }),
  );
  const layer = GitHubRest.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedOut)),
    Layer.provideMerge(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
  );
  return {
    layer,
    requests,
    invalidations: () => invalidations,
    credentialReads: () => credentialReads,
  };
}

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });

describe("environmentToken", () => {
  it("follows gh's precedence per kind of host", () => {
    const env = { GH_TOKEN: "gh", GITHUB_TOKEN: "github", GH_ENTERPRISE_TOKEN: "ghe" };
    expect(GitHubCredentials.environmentToken("github.com", env)).toBe("gh");
    expect(GitHubCredentials.environmentToken("acme.ghe.com", { GITHUB_TOKEN: "github" })).toBe(
      "github",
    );
    expect(GitHubCredentials.environmentToken("git.acme.internal", env)).toBeNull();
    expect(
      GitHubCredentials.environmentToken("git.acme.internal", {
        ...env,
        GH_HOST: "git.acme.internal",
      }),
    ).toBe("ghe");
    expect(GitHubCredentials.environmentToken("git.acme.internal", { GH_TOKEN: "gh" })).toBeNull();
  });
});

describe("GitHubRest", () => {
  it.effect(
    "uses the REST reserve for explicit Enterprise branch updates in background context",
    () => {
      const reset = Math.floor(NOW / 1000) + 600;
      const updates: Array<Readonly<Record<string, unknown>>> = [];
      const { layer, requests } = harness((request) => {
        if (request.url.endsWith("/meta")) return json({ installed_version: "3.9.0" });
        if (request.url.endsWith("/api/graphql")) {
          const sent =
            request.body._tag === "Uint8Array"
              ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                  operationName: string;
                  variables: Readonly<Record<string, unknown>>;
                })
              : { operationName: "", variables: {} };
          if (sent.operationName === "UpdatePullRequestBranchLegacy") updates.push(sent.variables);
          return json({
            data:
              sent.operationName === "PullRequestActionStateLegacy"
                ? {
                    repository: {
                      autoMergeAllowed: true,
                      mergeCommitAllowed: true,
                      squashMergeAllowed: true,
                      rebaseMergeAllowed: true,
                      pullRequest: {
                        id: "PR_7",
                        headRefOid: "abc123",
                        baseRefName: "main",
                        baseRef: { target: { __typename: "Commit", oid: "live789" } },
                      },
                    },
                  }
                : { updatePullRequestBranch: null },
          });
        }
        return json(
          { behind_by: 2 },
          {
            headers: {
              "x-ratelimit-resource": "core",
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "499",
              "x-ratelimit-reset": String(reset),
            },
          },
        );
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const rest = yield* GitHubRest.GitHubRest;
        const read = { host: "ghe.reserve.test", operation: "sweep", path: "repos/acme/web/pulls" };
        yield* rest.rest(read);
        expect((yield* Effect.flip(rest.rest(read)))._tag).toBe(
          "SourceControlRateLimitPausedError",
        );
        const api = yield* GitHubPullRequestApi.make.pipe(Effect.provide(GitHubAppAccess.layer));
        yield* api
          .runPullRequestAction({
            cwd: "/w",
            repository: "acme/web",
            host: read.host,
            number: 7,
            action: "update-branch",
          })
          .pipe(Effect.provideService(SourceControlRateLimit.Interactive, false));
        expect(updates).toEqual([{ pullRequestId: "PR_7", expectedHeadOid: "abc123" }]);
        expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
          "/api/v3/repos/acme/web/pulls",
          "/api/v3/meta",
          "/api/graphql",
          "/api/v3/repos/acme/web/compare/live789...abc123",
          "/api/graphql",
        ]);
        expect((yield* Effect.flip(rest.rest(read)))._tag).toBe(
          "SourceControlRateLimitPausedError",
        );
      }).pipe(
        Effect.provide(Layer.mergeAll(layer, TestSourceControlHost.layer(), NodeServices.layer)),
      );
    },
  );

  it.live("routes REST and GraphQL through gh's plain HTTP Unix socket", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "gh-"))),
        (directory) =>
          Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
      );
      const socketPath = NodePath.join(directory, "api.sock");
      const requests: Array<{
        method: string | undefined;
        path: string | undefined;
        headers: NodeHttp.IncomingHttpHeaders;
        body: string;
      }> = [];
      let redirectClosed = Promise.resolve();
      const attachmentUrl = "https://github.com/user-attachments/assets/abc-123";
      const server = NodeHttp.createServer(async (request, response) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString();
        requests.push({
          method: request.method,
          path: request.url,
          headers: request.headers,
          body,
        });
        if (request.url === "/repos/acme/web" || request.url === "/repos/acme/read-only") {
          const push = request.url === "/repos/acme/web";
          response.end(
            JSON.stringify({
              id: 42,
              full_name: push ? "Acme/web" : "acme/read-only",
              permissions: { push },
            }),
          );
          return;
        }
        if (request.url?.startsWith("/user-attachments/assets?")) {
          if (request.url.includes("name=rejected.svg")) {
            response.writeHead(422);
            response.end(JSON.stringify({ message: "private response detail" }));
            return;
          }
          response.writeHead(201);
          response.end(JSON.stringify({ url: attachmentUrl }));
          return;
        }
        if (request.url?.endsWith("/renamed-user")) {
          redirectClosed = new Promise<void>((resolve) => response.once("close", resolve));
          response.writeHead(301, { location: "user?per_page=1" });
          response.flushHeaders();
          return;
        }
        if (request.url === "/cross-host" || request.url === "/loop") {
          response.writeHead(301, {
            location: request.url === "/loop" ? "/loop" : "https://redirect.acme.test:8443/user",
          });
          response.end();
          return;
        }
        if (request.url === "/cross-post-307" || request.url === "/cross-post-308") {
          response.writeHead(Number(request.url.slice(-3)), {
            location: "https://redirect.acme.test:8443/user",
          });
          response.end();
          return;
        }
        if (request.url === "/post-303" || request.url === "/post-307") {
          response.writeHead(request.url === "/post-303" ? 303 : 307, { location: "/user" });
          response.end();
          return;
        }
        response.statusCode = request.url === "/user/starred/acme/web" ? 204 : 200;
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify(
            body.includes("query PullRequestByNumber")
              ? {
                  data: {
                    repository: {
                      pullRequest: {
                        number: 7,
                        title: "Socket request",
                        url: "https://github.com/acme/web/pull/7",
                        baseRefName: "main",
                        headRefName: "feature",
                        headRefOid: "f".repeat(40),
                        state: "OPEN",
                        isDraft: false,
                        mergedAt: null,
                        closedAt: null,
                        updatedAt: "2026-01-02T00:00:00Z",
                        isCrossRepository: false,
                        headRepository: { name: "web", nameWithOwner: "acme/web" },
                        headRepositoryOwner: { __typename: "User", login: "acme" },
                      },
                    },
                  },
                }
              : request.url?.endsWith("graphql")
                ? { data: { repository: { pullRequest: { additions: 3, deletions: 1 } } } }
                : { login: "proxy-user" },
          ),
        );
      });
      yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(socketPath, resolve);
            }),
        ),
        () =>
          Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
              ),
          ),
      );
      const directRequests: Array<string> = [];
      const fallback = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          directRequests.push(request.url);
          return Effect.succeed(HttpClientResponse.fromWeb(request, json({}, { status: 401 })));
        }),
      );
      const host = TestSourceControlHost.layer({
        process: {
          run: (input) => {
            expect(input.command).toBe("gh");
            if (input.args[0] === "config" && input.args[2] === "user") {
              return Effect.succeed(TestSourceControlHost.processOutput("bilal\n"));
            }
            if (input.args[0] === "config") {
              expect(input.args).toEqual(["config", "get", "http_unix_socket"]);
              return Effect.succeed(TestSourceControlHost.processOutput(`${socketPath}\n`));
            }
            expect(input.args.slice(0, 2)).toEqual(["auth", "token"]);
            return Effect.succeed(TestSourceControlHost.processOutput("placeholder\n"));
          },
        },
      });
      const layer = GitHubRest.layerWithDependencies.pipe(
        Layer.provideMerge(GitHubHttpClient.layer),
        Layer.provide(
          Layer.mergeAll(
            host,
            fallback,
            NodeServices.layer,
            NodeCrypto.layer,
            SourceControlRateLimit.layer,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const rest = yield* GitHubRest.GitHubRest;
        const client = yield* GraphQLClient.make(
          PullRequestBatchesGraphQLGroup.middleware(GitHubGraphQlClient.GitHubGraphQlAuth),
        ).pipe(Effect.provide(GitHubGraphQlClient.layer));
        for (const [host, apiHost, root] of [
          ["github.com", "api.github.com", ""],
          ["git.acme.test:8443", "git.acme.test:8443", "/api/v3"],
        ] as const) {
          const answer = yield* rest.rest({
            host,
            operation: "user",
            path: "user?per_page=1",
          });
          expect(JSON.parse(answer.body)).toEqual({ login: "proxy-user" });
          const stats = yield* client
            .PullRequestStats({ owner: "acme", name: "web", number: 7 })
            .pipe(GitHubGraphQlClient.call({ host, operation: "stats" }));
          expect(stats).toEqual({ repository: { pullRequest: { additions: 3, deletions: 1 } } });
          const [restRequest, graphqlRequest] = requests.slice(-2);
          expect(restRequest).toMatchObject({ method: "GET", path: `${root}/user?per_page=1` });
          expect(graphqlRequest).toMatchObject({
            method: "POST",
            path: root === "" ? "/graphql" : "/api/graphql",
          });
          for (const request of [restRequest!, graphqlRequest!]) {
            expect(request.headers).toMatchObject({
              host: apiHost,
              authorization: "Bearer placeholder",
              "user-agent": "t3code",
              "x-github-api-version": "2022-11-28",
            });
          }
          expect(JSON.parse(graphqlRequest!.body).variables).toEqual({
            owner: "acme",
            name: "web",
            number: 7,
          });
        }
        const renamed = yield* rest.rest({
          host: "github.com",
          operation: "renamedUser",
          path: "renamed-user",
        });
        expect(JSON.parse(renamed.body)).toEqual({ login: "proxy-user" });
        yield* Effect.promise(() => redirectClosed);
        expect(requests.at(-1)).toMatchObject({
          path: "/user?per_page=1",
          headers: { host: "api.github.com", authorization: "Bearer placeholder" },
        });
        yield* rest.rest({ host: "github.com", operation: "redirect", path: "cross-host" });
        expect(requests.at(-1)?.headers.host).toBe("redirect.acme.test:8443");
        expect(requests.at(-1)?.headers.authorization).toBeUndefined();
        const loopError = yield* Effect.flip(
          rest.rest({ host: "github.com", operation: "redirectLoop", path: "loop" }),
        );
        expect(loopError._tag).toBe("GitHubApiResponseError");
        expect(requests.filter((request) => request.path === "/loop")).toHaveLength(11);
        const http = yield* HttpClient.HttpClient;
        for (const status of [303, 307]) {
          const response = yield* http.execute(
            HttpClientRequest.post(`https://api.github.com/post-${status}`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ query: "query { viewer { login } }" }),
              HttpClientRequest.bearerToken("placeholder"),
            ),
          );
          yield* response.text;
          expect(requests.at(-1)).toMatchObject({
            method: status === 303 ? "GET" : "POST",
            path: "/user",
            body: status === 303 ? "" : JSON.stringify({ query: "query { viewer { login } }" }),
          });
        }
        for (const status of [307, 308]) {
          const before = requests.length;
          const response = yield* http.execute(
            HttpClientRequest.post(`https://api.github.com/cross-post-${status}`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ query: "query { viewer { login } }" }),
              HttpClientRequest.bearerToken("placeholder"),
            ),
          );
          yield* response.text;
          expect(response.status).toBe(status);
          expect(requests.slice(before)).toHaveLength(1);
          expect(requests.at(-1)?.headers.host).toBe("api.github.com");
        }
        const instance = yield* driver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              host,
              fallback,
              NodeServices.layer,
              NodeCrypto.layer,
              SourceControlRateLimit.layer,
            ),
          ),
        );
        const reference = yield* instance.sourceControl.getChangeRequest({
          cwd: directory,
          reference: "https://github.com/acme/web/pull/7",
        });
        expect(reference.number).toBe(7);
        expect(requests.at(-1)?.body).toContain("query PullRequestByNumber");
        expect(yield* instance.isRepositoryStarred!("github.com", "acme/web")).toBe(true);
        expect(requests.at(-1)?.path).toBe("/user/starred/acme/web");
        const svg = '<svg xmlns="http://www.w3.org/2000/svg"><title>Æ</title></svg>';
        const path = NodePath.join(directory, "before & after.svg");
        yield* Effect.promise(() => NodeFSP.writeFile(path, svg));
        expect(yield* instance.uploadMedia!({ repository: "acme/web", path })).toEqual({
          url: attachmentUrl,
          markdown: `![Image](${attachmentUrl})`,
        });
        expect(requests.at(-1)).toMatchObject({
          method: "POST",
          headers: {
            host: "uploads.github.com",
            authorization: "Bearer placeholder",
            "content-type": "application/octet-stream",
            "content-length": String(Buffer.byteLength(svg)),
          },
          body: svg,
        });
        const upload = new URL(requests.at(-1)!.path!, "https://uploads.github.com");
        expect(Object.fromEntries(upload.searchParams)).toEqual({
          repository_id: "42",
          name: "before & after.svg",
          content_type: "image/svg+xml",
        });
        const video = NodePath.join(directory, "demo.mp4");
        const videoBytes = "\0\0\0\x14ftypisom\0\0\0\0isom" + "\0".repeat(64 * 1024) + "end";
        yield* Effect.promise(() => NodeFSP.writeFile(video, videoBytes));
        const denied = yield* Effect.flip(
          instance.uploadMedia!({ repository: "acme/read-only", path: video }),
        );
        expect(denied.message).toContain("write access");
        expect(requests.at(-1)?.path).toBe("/repos/acme/read-only");
        expect(yield* instance.uploadMedia!({ repository: "acme/web", path: video })).toEqual({
          url: attachmentUrl,
          markdown: attachmentUrl,
        });
        expect(requests.at(-1)?.path).toContain("content_type=video%2Fmp4");
        expect(requests.at(-1)?.body).toBe(videoBytes);
        const rejected = NodePath.join(directory, "rejected.svg");
        yield* Effect.promise(() => NodeFSP.writeFile(rejected, svg));
        const rejection = yield* Effect.flip(
          instance.uploadMedia!({ repository: "acme/web", path: rejected }),
        );
        expect(rejection.message).toContain("HTTP 422");
        expect(rejection.message).not.toContain("private response detail");
        expect(rejection.cause).toMatchObject({
          _tag: "GitHubApiResponseError",
          status: 422,
          githubErrors: ["private response detail"],
        });
        yield* Effect.promise(() => NodeFSP.unlink(socketPath));
        const error = yield* Effect.flip(
          rest.rest({ host: "github.com", operation: "user", path: "user" }),
        );
        expect(error._tag).toBe("GitHubApiRequestError");
        expect(directRequests).toEqual([]);
        const mediaUrl = "https://objects.githubusercontent.com/proof.png";
        const media = yield* instance.fetchMedia!({ url: mediaUrl, headers: {} });
        expect(media?.status).toBe(401);
        expect(directRequests).toEqual([mediaUrl]);
      }).pipe(
        Effect.provide(layer.pipe(Layer.provideMerge(FeatureFlags.layerTest()))),
        Effect.provideService(HostProcess.Environment, {}),
      );
    }),
  );

  it.effect.each(["", "unavailable"])(
    "keeps the existing HTTP client when gh's socket is %s",
    (config) => {
      const requests: Array<HttpClientRequest.HttpClientRequest> = [];
      const fallback = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          requests.push(request);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, json({ login: "direct-user" })),
          );
        }),
      );
      const host = TestSourceControlHost.layer({
        process: {
          run: () =>
            config === ""
              ? Effect.succeed(TestSourceControlHost.processOutput("\n"))
              : Effect.fail(
                  new VcsProcessTimeoutError({
                    operation: "GitHubHttpClient.config",
                    command: "gh",
                    cwd: "/",
                    timeoutMs: 10_000,
                  }),
                ),
        },
      });
      return Effect.gen(function* () {
        const api = yield* HttpClient.HttpClient;
        const answer = yield* api.execute(
          HttpClientRequest.get("https://api.github.com/user").pipe(
            HttpClientRequest.bearerToken("first"),
          ),
        );
        expect(yield* answer.json).toEqual({ login: "direct-user" });
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
          url: "https://api.github.com/user",
          headers: { authorization: "Bearer first" },
        });
      }).pipe(
        Effect.provide(GitHubHttpClient.layer.pipe(Layer.provide(Layer.merge(host, fallback)))),
      );
    },
  );

  it.effect("traces the operation, path and quota, never the query string or the token", () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const { layer } = harness(() =>
      json({ ok: true }, { headers: { "x-ratelimit-remaining": "4800" } }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const api = yield* GitHubRest.GitHubRest;
      yield* api.rest({
        host: "github.com",
        operation: "listWorkflowRuns",
        path: "repos/acme/web/actions/runs?head_sha=abc123&branch=feat%2Fx",
      });
      const send = spans.find((span) => span.name === "GitHubRest.send")!;
      expect(Object.fromEntries(send.attributes)).toMatchObject({
        "github.operation": "listWorkflowRuns",
        "github.kind": "rest",
        "url.path": "/repos/acme/web/actions/runs",
        "http.response.status_code": 200,
        "github.ratelimit.remaining": 4800,
      });
      const everything = spans
        .flatMap((span) => [...span.attributes].map(([key, value]) => `${key}=${String(value)}`))
        .join("\n");
      expect(everything).not.toContain("head_sha");
      expect(everything).not.toContain("first");
      expect(spans.some((span) => span.attributes.has("url.full"))).toBe(false);
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
  });

  it.effect("lets an interactive request through a pause a background read recorded", () => {
    const reset = Math.floor(NOW / 1000) + 600;
    let call = 0;
    const { layer, requests } = harness(() =>
      ++call === 1
        ? json(
            { message: "API rate limit exceeded" },
            {
              status: 403,
              headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
            },
          )
        : json({ ok: true }),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const api = yield* GitHubRest.GitHubRest;
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const quota = yield* GitHubQuota.GitHubQuota;
      const read = { host: "github.com", operation: "sweep", path: "repos/acme/web/pulls" };
      const admitsRead = policy.admitsRead("github.com", "acme/web");
      expect(yield* admitsRead).toBe(true);
      yield* Effect.flip(api.rest(read));
      expect((yield* Effect.flip(api.rest(read)))._tag).toBe("SourceControlRateLimitPausedError");
      expect(yield* admitsRead).toBe(false);
      for (const resource of ["core", "graphql"]) {
        const reserve = {
          "x-ratelimit-resource": resource,
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "499",
          "x-ratelimit-reset": String(reset),
        };
        const [before, , after] = yield* Effect.all([
          admitsRead,
          quota.observe("github.com", reserve),
          admitsRead,
        ]).pipe(
          Effect.provideService(SourceControlRateLimit.CredentialScope, `${resource} account`),
        );
        expect({ resource, before, after }).toEqual({ resource, before: true, after: false });
      }
      const merged = yield* api
        .rest({
          host: "github.com",
          operation: "merge",
          method: "PUT",
          path: "repos/acme/web/pulls/7/merge",
        })
        .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));
      expect(merged.status).toBe(200);
      expect(requests).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("maps REST 403 with an exhausted quota to a rate limit, and 304 to an answer", () => {
    let call = 0;
    const { layer } = harness(() =>
      ++call === 1
        ? new Response(null, { status: 304 })
        : json(
            { message: "API rate limit exceeded" },
            {
              status: 403,
              headers: { "retry-after": "60" },
            },
          ),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const api = yield* GitHubRest.GitHubRest;
      const notModified = yield* api.rest({
        host: "github.com",
        operation: "checks",
        path: "repos/acme/web/pulls/7",
        ifNoneMatch: '"abc"',
      });
      expect(notModified.status).toBe(304);
      const error = yield* Effect.flip(
        api.rest({ host: "github.com", operation: "checks", path: "repos/acme/web/pulls/7" }),
      );
      expect(error).toMatchObject({ _tag: "GitHubApiRateLimitError", retryAt: NOW + 60_000 });
    }).pipe(Effect.provide(layer));
  });

  it.effect("drops a refused token so the next request asks the source again", () => {
    const { layer, requests, invalidations } = harness((request) =>
      request.headers.authorization === "Bearer first"
        ? new Response(null, { status: 401 })
        : json({ ok: true }),
    );
    return Effect.gen(function* () {
      const api = yield* GitHubRest.GitHubRest;
      const refused = yield* Effect.flip(
        api.rest({ host: "github.com", operation: "user", path: "user" }),
      );
      expect(refused._tag).toBe("GitHubApiAuthenticationError");
      expect(invalidations()).toBe(1);
      const answered = yield* api.rest({ host: "github.com", operation: "user", path: "user" });
      expect(answered.status).toBe(200);
      expect(requests.map((request) => request.headers.authorization)).toEqual([
        "Bearer first",
        "Bearer second",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses to send a pinned credential to another host", () => {
    const { layer, requests } = harness(() => json({}));
    return Effect.gen(function* () {
      const api = yield* GitHubRest.GitHubRest;
      const error = yield* Effect.flip(
        api.rest({ host: "git.acme.internal", operation: "user", path: "user" }),
      ).pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: "github.com",
          token: Redacted.make("pinned"),
          credentialFingerprint: "github.com:pinned",
        }),
      );
      expect(error._tag).toBe("GitHubApiAuthenticationError");
      expect(requests).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });
});

describe("GitHubCredentials", () => {
  const unexpectedHttp = HttpClient.make((request) =>
    Effect.die(`Unexpected request to ${request.url}`),
  );
  const credentialsWith = (run: SourceControlHost.SourceControlHost["Service"]["process"]["run"]) =>
    GitHubCredentials.layer.pipe(
      Layer.provide(TestSourceControlHost.layer({ process: { run } })),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FileSystem.layerNoop({})),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, unexpectedHttp)),
    );

  it.effect("fails with GitHubNotSignedInError when gh prints no token", () =>
    Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const error = yield* Effect.flip(credentials.get("git.acme.internal"));
      expect(error._tag).toBe("GitHubNotSignedInError");
    }).pipe(
      Effect.provide(
        credentialsWith(() =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: "\n",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
        ),
      ),
    ),
  );
});
