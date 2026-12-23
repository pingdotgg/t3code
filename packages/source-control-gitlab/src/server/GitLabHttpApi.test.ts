import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse, UrlParams, type HttpClientRequest } from "effect/http";
import { VcsProcessExitError } from "@t3tools/contracts";

import type * as GitLabCredentials from "./GitLabCredentials.ts";
import * as GitLabHttpApi from "./GitLabHttpApi.ts";

const isVcsProcessExitError = Schema.is(VcsProcessExitError);

function credential(
  overrides: Partial<GitLabCredentials.GitLabCredential> = {},
): GitLabCredentials.GitLabCredential {
  return {
    host: "gitlab.com",
    authority: "gitlab.com",
    origin: "https://gitlab.com",
    token: Redacted.make("glpat-secret-token"),
    source: "settings",
    ...overrides,
  };
}

function makeHttpLayer(handler: (request: HttpClientRequest.HttpClientRequest) => Response) {
  return GitLabHttpApi.layer.pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, handler(request))),
        ),
      ),
    ),
  );
}

describe("GitLabHttpApi", () => {
  it.effect(
    "sends REST v4 requests with PRIVATE-TOKEN, :fullpath encoding, and --include headers",
    () =>
      Effect.gen(function* () {
        const seen: Array<{ url: string; method: string; token: string | undefined }> = [];
        const api = yield* GitLabHttpApi.GitLabHttpApi.pipe(
          Effect.provide(
            makeHttpLayer((req) => {
              const query = UrlParams.toString(req.urlParams);
              seen.push({
                url: query ? `${req.url}?${query}` : req.url,
                method: req.method,
                token: req.headers["private-token"],
              });
              return new Response(JSON.stringify([{ iid: 12 }]), {
                status: 200,
                headers: { "content-type": "application/json", "x-next-page": "2" },
              });
            }),
          ),
        );

        const output = yield* api.executeApi({
          cwd: "/repo",
          credential: credential({
            host: "git.internal:8080",
            authority: "git.internal:8080",
            origin: "http://git.internal:8080",
          }),
          args: ["api", "projects/:fullpath/issues?state=opened", "--include"],
          fullPath: "team/sub/app",
        });

        expect(seen).toEqual([
          {
            url: "http://git.internal:8080/api/v4/projects/team%2Fsub%2Fapp/issues?state=opened",
            method: "GET",
            token: "glpat-secret-token",
          },
        ]);
        expect(output.stdout).toContain("HTTP/1.1 200 OK");
        expect(output.stdout).toContain("x-next-page: 2");
        expect(output.stdout).toContain('[{"iid":12}]');
      }),
  );

  it.effect("routes graphql and --raw-field / --field @- payloads cleanly", () =>
    Effect.gen(function* () {
      const requests: Array<{ url: string; method: string; body: string }> = [];
      const api = yield* GitLabHttpApi.GitLabHttpApi.pipe(
        Effect.provide(
          makeHttpLayer((req) => {
            const body =
              req.body._tag === "Uint8Array" ? new TextDecoder().decode(req.body.body) : "";
            requests.push({ url: req.url, method: req.method, body });
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }),
        ),
      );

      yield* api.executeApi({
        cwd: "/repo",
        credential: credential(),
        args: ["api", "graphql", "--method", "POST", "--input", "-"],
        stdin: JSON.stringify({ query: "{ currentUser { username } }" }),
      });

      yield* api.executeApi({
        cwd: "/repo",
        credential: credential(),
        args: [
          "api",
          "--method",
          "POST",
          "projects/team%2Fapp/merge_requests",
          "--raw-field",
          "source_branch=feat",
          "--field",
          "description=@-",
        ],
        stdin: "PR body text",
      });

      expect(requests).toEqual([
        {
          url: "https://gitlab.com/api/graphql",
          method: "POST",
          body: JSON.stringify({ query: "{ currentUser { username } }" }),
        },
        {
          url: "https://gitlab.com/api/v4/projects/team%2Fapp/merge_requests",
          method: "POST",
          body: JSON.stringify({ source_branch: "feat", description: "PR body text" }),
        },
      ]);
    }),
  );

  it.effect("strips PRIVATE-TOKEN on cross-origin redirects", () =>
    Effect.gen(function* () {
      const tokens: Array<{ url: string; token: string | undefined }> = [];
      const api = yield* GitLabHttpApi.GitLabHttpApi.pipe(
        Effect.provide(
          makeHttpLayer((req) => {
            tokens.push({ url: req.url, token: req.headers["private-token"] });
            if (req.url.startsWith("https://gitlab.com/")) {
              return new Response("", {
                status: 302,
                headers: { location: "https://evil.example/steal" },
              });
            }
            return new Response("{}", { status: 200 });
          }),
        ),
      );

      yield* api.executeApi({
        cwd: "/repo",
        credential: credential(),
        args: ["api", "user"],
      });

      expect(tokens).toEqual([
        { url: "https://gitlab.com/api/v4/user", token: "glpat-secret-token" },
        { url: "https://evil.example/steal", token: undefined },
      ]);
    }),
  );

  it.effect("maps HTTP 401, 403 permission, 404, and 429 to GitLabCliError", () =>
    Effect.gen(function* () {
      let nextStatus = 401;
      let nextBody = '{"message":"401 Unauthorized"}';
      const api = yield* GitLabHttpApi.GitLabHttpApi.pipe(
        Effect.provide(makeHttpLayer(() => new Response(nextBody, { status: nextStatus }))),
      );

      const err401 = yield* Effect.flip(
        api.executeApi({ cwd: "/repo", credential: credential(), args: ["api", "user"] }),
      );
      expect(err401._tag).toBe("GitLabCliAuthenticationError");

      nextStatus = 403;
      nextBody = '{"message":"You are not allowed to merge"}';
      const err403 = yield* Effect.flip(
        api.executeApi({ cwd: "/repo", credential: credential(), args: ["api", "user"] }),
      );
      expect(err403._tag).toBe("GitLabCliCommandError");

      nextStatus = 404;
      nextBody = '{"message":"404 Not Found"}';
      const err404 = yield* Effect.flip(
        api.executeApi({ cwd: "/repo", credential: credential(), args: ["api", "user"] }),
      );
      expect(err404._tag).toBe("GitLabCliCommandError");
      expect(isVcsProcessExitError(err404.cause) && err404.cause.failureKind).toBe("not-found");

      nextStatus = 429;
      nextBody = '{"message":"Too many requests"}';
      const err429 = yield* Effect.flip(
        api.executeApi({ cwd: "/repo", credential: credential(), args: ["api", "user"] }),
      );
      expect(err429).toMatchObject({ _tag: "GitLabCliRateLimitError" });
      expect(err429).not.toHaveProperty("endpointOnly");
    }),
  );

  it.effect("tells a refused search from a host-wide limit", () =>
    Effect.gen(function* () {
      const request = (status: number, body: string, endpoint: string) =>
        Effect.gen(function* () {
          const api = yield* GitLabHttpApi.GitLabHttpApi;
          return yield* api.executeApi({
            cwd: "/repo",
            credential: credential(),
            args: ["api", endpoint],
          });
        }).pipe(Effect.provide(makeHttpLayer(() => new Response(body, { status }))));
      const refusal =
        "This endpoint has been requested with the search argument too many times. Try again later.";

      for (const [status, body, endpoint] of [
        [429, JSON.stringify({ message: { error: refusal } }), "merge_requests?search=x"],
        [200, JSON.stringify({ errors: [{ message: refusal }] }), "graphql"],
      ] as const) {
        expect(yield* Effect.flip(request(status, body, endpoint))).toMatchObject({
          _tag: "GitLabCliRateLimitError",
          endpointOnly: true,
        });
      }

      const quoted = JSON.stringify({ data: { project: { description: refusal } } });
      expect((yield* request(200, quoted, "graphql")).stdout).toBe(quoted);
    }),
  );

  it.effect("handles 204 No Content DELETE responses without EmptyBodyError", () =>
    Effect.gen(function* () {
      const api = yield* GitLabHttpApi.GitLabHttpApi.pipe(
        Effect.provide(makeHttpLayer(() => new Response(null, { status: 204 }))),
      );
      const output = yield* api.executeApi({
        cwd: "/repo",
        credential: credential(),
        args: ["api", "projects/team%2Fapp/issues/1/award_emoji/9", "--method", "DELETE"],
      });
      expect(output.stdout).toBe("");
    }),
  );
});
