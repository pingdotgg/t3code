import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";

const INTERNAL_TOKEN = Redacted.make("relay-policy-internal-token");

describe("RelayPolicyProxy", () => {
  it.effect(
    "forwards static bearer token, raw JSON (including unknown fields), and If-None-Match/ETag/304 without caching",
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
          Effect.sync(() => {
            const auth = request.headers.authorization;
            const ifNoneMatch = request.headers["if-none-match"];
            seenRequests.push({ url: request.url, authorization: auth, ifNoneMatch });
            expect(auth).toBe("Bearer relay-policy-internal-token");

            if (ifNoneMatch === '"etag-v1"') {
              return HttpClientResponse.fromWeb(
                request,
                new Response(null, { status: 304, headers: { etag: '"etag-v1"' } }),
              );
            }
            // Include a future/unknown field to prove raw JSON passes through without schema skew 500s.
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { schemaVersion: 1, organization: orgForUser, futureField: "preserved" },
                { headers: { etag: '"etag-v1"' } },
              ),
            );
          }),
        );

        const proxy = RelayPolicyProxy.makeLive({
          policyToken: INTERNAL_TOKEN,
          policyBaseUrl: "http://plana-policy/",
          policyClient,
          resolveOrgId: ({ selectedOrgId }) =>
            Effect.sync(() => {
              resolveCalls += 1;
              return selectedOrgId ?? orgForUser;
            }),
        });

        // Initial load returns raw JSON body + ETag.
        const first = yield* proxy.getForUser({ userId: "user_1" });
        expect(first).toEqual({
          _tag: "Loaded",
          status: 200,
          body: JSON.stringify({
            schemaVersion: 1,
            organization: "org_alpha",
            futureField: "preserved",
          }),
          etag: '"etag-v1"',
        });
        expect(seenRequests[0]?.url).toBe("http://plana-policy/v1/orgs/org_alpha/policy");

        // Matching If-None-Match returns 304 NotModified; resolveOrgId runs on every call (no isolate cache).
        const second = yield* proxy.getForUser({ userId: "user_1", ifNoneMatch: '"etag-v1"' });
        expect(second).toEqual({ _tag: "NotModified", etag: '"etag-v1"' });
        expect(resolveCalls).toBe(2);

        // Selected org applies immediately without waiting for any TTL.
        orgForUser = "org_beta";
        const third = yield* proxy.getForUser({ userId: "user_1", selectedOrgId: "org_gamma" });
        expect(third).toEqual({
          _tag: "Loaded",
          status: 200,
          body: JSON.stringify({
            schemaVersion: 1,
            organization: "org_beta",
            futureField: "preserved",
          }),
          etag: '"etag-v1"',
        });
        expect(resolveCalls).toBe(3);
        expect(seenRequests[2]?.url).toBe("http://plana-policy/v1/orgs/org_gamma/policy");
      }),
  );

  it.effect("returns NotFound when user has no organization membership", () =>
    Effect.gen(function* () {
      const proxy = RelayPolicyProxy.makeLive({
        policyToken: INTERNAL_TOKEN,
        policyBaseUrl: "http://plana-policy/",
        policyClient: HttpClient.make(() => Effect.die("should not call policy service")),
        resolveOrgId: () => Effect.succeed(null),
      });
      expect(yield* proxy.getForUser({ userId: "user_unassigned" })).toEqual({ _tag: "NotFound" });
    }),
  );
});
