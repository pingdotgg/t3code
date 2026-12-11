import { describe, expect, it } from "@effect/vitest";
import { verifyPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";

const SIGNING_KEY = Redacted.make("relay-policy-test-signing-key");

describe("RelayPolicyProxy", () => {
  it.effect(
    "resolves user -> orgId, mints org-scoped HMAC token, forwards If-None-Match/ETag/304, and isolates tenants",
    () =>
      Effect.gen(function* () {
        const seenRequests: Array<{
          readonly url: string;
          readonly authorization: string | undefined;
          readonly ifNoneMatch: string | undefined;
        }> = [];
        let orgForUser = "org_alpha";
        let resolveCalls = 0;

        const policyClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const auth = request.headers.authorization;
            const ifNoneMatch = request.headers["if-none-match"];
            seenRequests.push({ url: request.url, authorization: auth, ifNoneMatch });

            const bearer = auth?.replace(/^Bearer\s+/u, "") ?? "";
            const verified = yield* verifyPolicyReadToken(SIGNING_KEY, bearer);
            expect(verified).toEqual({ orgId: orgForUser, userId: "user_1" });

            if (ifNoneMatch === '"etag-v1"') {
              return HttpClientResponse.fromWeb(
                request,
                new Response(null, { status: 304, headers: { etag: '"etag-v1"' } }),
              );
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { schemaVersion: 1, organization: orgForUser },
                { headers: { etag: '"etag-v1"' } },
              ),
            );
          }),
        );

        const proxy = RelayPolicyProxy.makeLive({
          policySigningKey: SIGNING_KEY,
          policyBaseUrl: "http://plana-policy/",
          policyClient,
          resolveOrgId: () =>
            Effect.sync(() => {
              resolveCalls += 1;
              return orgForUser;
            }),
        });

        // Initial load returns document + ETag.
        const first = yield* proxy.getForUser({ userId: "user_1" });
        expect(first).toEqual({
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_alpha" },
          etag: '"etag-v1"',
        });
        expect(seenRequests[0]?.url).toBe("http://plana-policy/v1/orgs/org_alpha/policy");

        // Matching If-None-Match returns 304 NotModified without re-querying org membership within TTL.
        const second = yield* proxy.getForUser({ userId: "user_1", ifNoneMatch: '"etag-v1"' });
        expect(second).toEqual({ _tag: "NotModified", etag: '"etag-v1"' });
        expect(resolveCalls).toBe(1);

        // After TTL expires, org switch applies live on the next poll.
        orgForUser = "org_beta";
        yield* TestClock.adjust("31 seconds");
        const third = yield* proxy.getForUser({ userId: "user_1" });
        expect(third).toEqual({
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_beta" },
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(2);
        expect(seenRequests[2]?.url).toBe("http://plana-policy/v1/orgs/org_beta/policy");
        // Explicit invalidation forces immediate org re-resolution before TTL expiry.
        orgForUser = "org_gamma";
        yield* proxy.invalidate("user_1");
        const fourth = yield* proxy.getForUser({ userId: "user_1" });
        expect(fourth).toEqual({
          _tag: "Loaded",
          document: { schemaVersion: 1, organization: "org_gamma" },
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(3);
        expect(seenRequests[3]?.url).toBe("http://plana-policy/v1/orgs/org_gamma/policy");
      }),
  );

  it.effect("returns NotFound when user has no organization membership", () =>
    Effect.gen(function* () {
      const proxy = RelayPolicyProxy.makeLive({
        policySigningKey: SIGNING_KEY,
        policyBaseUrl: "http://plana-policy/",
        policyClient: HttpClient.make(() => Effect.die("should not call policy service")),
        resolveOrgId: () => Effect.succeed(null),
      });
      expect(yield* proxy.getForUser({ userId: "user_unassigned" })).toEqual({ _tag: "NotFound" });
    }),
  );
});
