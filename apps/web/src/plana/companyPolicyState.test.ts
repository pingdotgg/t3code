import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import {
  layerPolicyControlPlaneClient,
  PolicyControlPlaneClient,
  PolicyControlPlaneError,
} from "./companyPolicyState";

describe("PolicyControlPlaneClient", () => {
  const baseConn = {
    apiUrl: "https://policy.plana.test",
    orgId: "org_genova",
    getBearerToken: () => Promise.resolve("clerk-jwt"),
  };

  const clientLayer = (fetchStub: typeof globalThis.fetch) =>
    layerPolicyControlPlaneClient.pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchStub)),
    );

  it.effect(
    "round-trips policy versions and encodes conditional saves without content-type on GET",
    () =>
      Effect.gen(function* () {
        const document: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };
        const connection = { ...baseConn, orgId: "org/with space" };
        const headers = { etag: '"v3"', "x-policy-version": "3", "cache-control": "no-store" };
        const requests: Array<{ url: string; init: RequestInit }> = [];
        const fetchStub: typeof globalThis.fetch = async (input, init = {}) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          requests.push({ url, init });
          const pathname = new URL(url).pathname;
          const body = pathname.endsWith("/policy")
            ? init.method === "PUT"
              ? {
                  orgId: connection.orgId,
                  version: 4,
                  etag: '"v4"',
                  document,
                  updatedBy: "admin",
                  updatedAt: "2026-01-01",
                }
              : document
            : { entries: [] };
          return Response.json(body, { headers });
        };

        yield* Effect.gen(function* () {
          const client = yield* PolicyControlPlaneClient;
          const fetched = yield* client.fetchPolicy(connection);
          expect(fetched).toEqual({
            document,
            etag: headers.etag,
            version: 3,
            auditEntries: [],
          });

          const saved = yield* client.savePolicy({
            conn: connection,
            document,
            etag: headers.etag,
          });
          expect(saved).toEqual({
            document,
            etag: '"v4"',
            version: 4,
            auditEntries: [],
          });
        }).pipe(Effect.provide(clientLayer(fetchStub)));

        for (const { url, init } of requests) {
          expect(url).toContain("/v1/orgs/org%2Fwith%20space/");
          expect(new Headers(init.headers).get("authorization")).toBe("Bearer clerk-jwt");
          expect(new Headers(init.headers).get("x-actor")).toBe("plana-admin-ui");
          expect(init.redirect).toBe("error");
        }
        const reads = requests.filter(({ init }) => (init.method ?? "GET") === "GET");
        for (const { init } of reads) {
          expect(new Headers(init.headers).get("content-type")).toBeNull();
        }
        const writes = requests.filter(({ init }) => init.method === "PUT");
        expect(writes).toHaveLength(1);
        expect(new Headers(writes[0]!.init.headers).get("if-match")).toBe(headers.etag);
        expect(JSON.parse(String(writes[0]!.init.body))).toEqual(document);
      }),
  );

  it.effect(
    "atomically updates etag and version on save even if the follow-up audit log fetch fails",
    () =>
      Effect.gen(function* () {
        const document: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };
        const fetchStub: typeof globalThis.fetch = async (input, init = {}) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (new URL(url).pathname.endsWith("/policy") && init.method === "PUT") {
            return Response.json(
              {
                orgId: baseConn.orgId,
                version: 5,
                etag: '"v5"',
                document,
                updatedBy: "admin",
                updatedAt: "2026-01-01",
              },
              { headers: { etag: '"v5"', "x-policy-version": "5" } },
            );
          }
          return new Response("audit unavailable", { status: 503 });
        };

        const saved = yield* PolicyControlPlaneClient.pipe(
          Effect.flatMap((client) =>
            client.savePolicy({
              conn: baseConn,
              document,
              etag: '"v4"',
              previousAuditEntries: [],
            }),
          ),
          Effect.provide(clientLayer(fetchStub)),
        );
        expect(saved.etag).toBe('"v5"');
        expect(saved.version).toBe(5);
        expect(saved.auditEntries).toEqual([]);
      }),
  );

  it.effect("returns clear failure messages for 412, 403, and 500 policy saves", () =>
    Effect.gen(function* () {
      const document: ManagedPolicyDocument = { schemaVersion: 1, organization: "Acme" };
      for (const [status, expectedConflict, expectedSubstring] of [
        [412, true, "Reload"],
        [403, undefined, "permission"],
        [500, undefined, "HTTP 500"],
      ] as const) {
        const fetchStub: typeof globalThis.fetch = async () =>
          new Response(JSON.stringify({ error: "" }), { status });
        const failure = yield* PolicyControlPlaneClient.pipe(
          Effect.flatMap((client) => client.savePolicy({ conn: baseConn, document, etag: '"v1"' })),
          Effect.flip,
          Effect.provide(clientLayer(fetchStub)),
        );
        expect(failure).toBeInstanceOf(PolicyControlPlaneError);
        expect(failure.conflict).toBe(expectedConflict);
        expect(failure.message).toContain(expectedSubstring);
      }
    }),
  );
});
