import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  PullRequestDiffResult,
  PullRequestOperationError,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as PullRequestHttp from "./http.ts";
import * as PullRequestService from "./PullRequestService.ts";

class PullRequestTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.pullRequests,
) {}

const decodeDiff = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestDiffResult));

it.effect("returns 200 JSON without 304 on POST pull request diffs and enforces read scope", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let allowed = true;
      let reads = 0;
      const currentDiff: PullRequestDiffResult = {
        patch: "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
        truncated: false,
        nextCursor: null,
      };
      const routes = HttpApiBuilder.layer(PullRequestTestApi).pipe(
        Layer.provide(PullRequestHttp.layer),
        Layer.provide(
          Layer.mock(PullRequestService.PullRequestService)({
            withRoutingCredential: (input, operation) =>
              input.expectedAccountId === undefined || input.expectedAccountId === "101"
                ? operation
                : Effect.fail(
                    new PullRequestOperationError({
                      operation: "routeIdentity",
                      detail: "Account changed.",
                    }),
                  ),
            diff: () =>
              Effect.sync(() => {
                reads++;
                return currentDiff;
              }),
          }),
        ),
        Layer.provide(
          Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
            Effect.suspend(() =>
              effect.pipe(
                Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                  sessionId: AuthSessionId.make("test-session"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: new Set<AuthEnvironmentScope>(allowed ? ["orchestration:read"] : []),
                }),
              ),
            ),
          ),
        ),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const postDiff = (headers?: Record<string, string>, expectedAccountId?: string) =>
        Effect.promise(() =>
          handler(
            new Request("http://localhost/api/pull-requests/diff", {
              method: "POST",
              headers: { "content-type": "application/json", ...headers },
              body: JSON.stringify({
                projectId: "project-1",
                host: "github.com",
                expectedAccountId,
                repository: "owner/repo",
                number: 42,
              }),
            }),
          ),
        );

      const mismatch = yield* postDiff(undefined, "202");
      expect(mismatch.status).toBe(503);
      expect(yield* Effect.promise(() => mismatch.json())).toMatchObject({
        operation: "routeIdentity",
      });
      expect(reads).toBe(0);

      const initial = yield* postDiff(undefined, "101");
      expect(initial.status).toBe(200);
      expect(initial.headers.get("content-type")).toBe("application/json");
      expect(decodeDiff(yield* Effect.promise(() => initial.json()))).toEqual(currentDiff);

      // RFC 9110 §13.1.2 forbids 304 Not Modified responses to POST requests.
      for (const ifNoneMatch of ['"stale"', "*"]) {
        const response = yield* postDiff({ "if-none-match": ifNoneMatch });
        expect(response.status).toBe(200);
        expect(decodeDiff(yield* Effect.promise(() => response.json()))).toEqual(currentDiff);
      }

      allowed = false;
      const forbidden = yield* postDiff(undefined, "202");
      expect(forbidden.status).toBe(403);
    }),
  ),
);
