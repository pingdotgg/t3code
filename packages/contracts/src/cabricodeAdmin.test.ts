import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiTest from "effect/http-api/HttpApiTest";

import { EnvironmentId } from "./baseSchemas.ts";
import {
  CabriCodeAdminApi,
  CabriCodeAdminAuth,
  CabriCodeAdminPrincipal,
  type CabriCodeAdminEnvironmentQuery,
  CabriCodeAuditLogPage,
  type CabriCodeAuditLogQuery,
  CabriCodeEnvironmentGrantCreateInput,
} from "./cabricodeAdmin.ts";
import {
  CabriCodeAuthError,
  CabriCodeCloudApi,
  CabriCodeOrgId,
  CabriCodeSessionAuth,
  CabriCodeSharedThreadCreateInput,
  type CabriCodeSharedThreadSummary,
} from "./cabricodeCloud.ts";

const orgId = CabriCodeOrgId.make("org-1");
const environmentId = EnvironmentId.make("env-1");

const sharedThread: CabriCodeSharedThreadSummary = {
  id: "share-1",
  orgId,
  environmentId,
  title: "Fix the build",
  projectTitle: "App",
  visibility: "org",
  createdByUserId: null,
  createdByName: null,
  createdAt: "2026-12-27T00:00:00.000Z",
  expiresAt: null,
  revokedAt: null,
};

const endpoints = Object.values(CabriCodeAdminApi.groups).flatMap((group) =>
  Object.values(group.endpoints),
);

describe("CabriCodeAdminApi", () => {
  it("keeps every endpoint under /v1/admin behind the admin credential", () => {
    for (const endpoint of endpoints) {
      expect(endpoint.path).toMatch(/^\/v1\/admin\//);
      expect([...endpoint.middlewares]).toEqual([CabriCodeAdminAuth]);
    }
  });

  it("shares no group name with the cloud API served beside it", () => {
    const cloud = Object.keys(CabriCodeCloudApi.groups);
    expect(Object.keys(CabriCodeAdminApi.groups).filter((name) => cloud.includes(name))).toEqual(
      [],
    );
  });

  it.effect("carries typed queries, bodies and refusals over HTTP", () => {
    let environmentQuery: CabriCodeAdminEnvironmentQuery | undefined;
    let auditQuery: CabriCodeAuditLogQuery | undefined;
    let sharedThreadQuery: unknown;
    let revoked: string | undefined;
    let signedIn = true;

    const auth = Layer.succeed(CabriCodeAdminAuth, {
      bearer: (httpEffect) =>
        signedIn
          ? httpEffect.pipe(
              Effect.provideService(CabriCodeAdminPrincipal, {
                userId: "user-1",
                email: "root@example.com",
                instanceRole: "superadmin",
                orgMemberships: [],
              }),
            )
          : Effect.fail(new CabriCodeAuthError({ detail: "Sign in to continue." })),
    });
    const handlers = Layer.mergeAll(
      HttpApiBuilder.group(CabriCodeAdminApi, "environments", (group) =>
        group
          .handle("list", ({ query }) => {
            environmentQuery = query;
            return Effect.succeed({ environments: [] });
          })
          .handle("unlink", () => Effect.void),
      ),
      HttpApiBuilder.group(CabriCodeAdminApi, "auditLogs", (group) =>
        group.handle("list", ({ query }) => {
          auditQuery = query;
          return Effect.succeed({ items: [], nextCursor: "next" });
        }),
      ),
      HttpApiBuilder.group(CabriCodeAdminApi, "grants", (group) =>
        group
          .handle("list", () => Effect.succeed({ grants: [] }))
          .handle("create", ({ params, payload }) =>
            Effect.succeed({
              ...payload,
              id: "grant-1",
              environmentId: params.environmentId,
              grantedByUserId: "user-1",
              createdAt: "2026-12-27T00:00:00.000Z",
            }),
          )
          .handle("revoke", () => Effect.void),
      ),
      HttpApiBuilder.group(CabriCodeAdminApi, "sharedThreadSnapshots", (group) =>
        group
          .handle("list", ({ query }) => {
            sharedThreadQuery = query;
            return Effect.succeed({ items: [sharedThread], nextCursor: null });
          })
          .handle("revoke", ({ params }) => {
            revoked = params.snapshotId;
            return Effect.void;
          }),
      ),
    );

    return Effect.gen(function* () {
      const client = yield* HttpApiTest.groups(CabriCodeAdminApi, [
        "environments",
        "auditLogs",
        "grants",
        "sharedThreadSnapshots",
      ]);

      yield* client.environments.list({ query: { orgId, includeRevoked: true } });
      expect(environmentQuery).toEqual({ orgId, includeRevoked: true });

      const page = yield* client.auditLogs.list({
        query: { action: "member.removed", limit: 50, cursor: "abc" },
      });
      expect(auditQuery).toEqual({ action: "member.removed", limit: 50, cursor: "abc" });
      expect(page.nextCursor).toBe("next");

      const grant = yield* client.grants.create({
        params: { orgId, environmentId },
        payload: { subjectType: "role", subjectId: "member", accessLevel: "operate" },
      });
      expect(grant).toMatchObject({
        environmentId,
        subjectType: "role",
        subjectId: "member",
        accessLevel: "operate",
      });

      const shared = yield* client.sharedThreadSnapshots.list({ query: { orgId, limit: 10 } });
      expect(sharedThreadQuery).toEqual({ orgId, limit: 10 });
      expect(shared.items).toEqual([sharedThread]);
      yield* client.sharedThreadSnapshots.revoke({ params: { snapshotId: "share-1" } });
      expect(revoked).toBe("share-1");

      signedIn = false;
      const refusal = yield* Effect.flip(client.environments.list({ query: {} }));
      expect(refusal).toMatchObject({ _tag: "CabriCodeAuthError", detail: "Sign in to continue." });
    }).pipe(
      Effect.provide(
        handlers.pipe(Layer.provideMerge(Layer.mergeAll(auth, HttpServer.layerServices))),
      ),
      Effect.scoped,
    );
  });
});

describe("shared conversations", () => {
  const { sharedThreads, sharedThreadReader } = CabriCodeCloudApi.groups;

  it("are published, listed and revoked with a person's session only", () => {
    for (const endpoint of Object.values(sharedThreads.endpoints)) {
      expect([...endpoint.middlewares]).toEqual([CabriCodeSessionAuth]);
    }
    expect([...sharedThreadReader.endpoints.read.middlewares]).toEqual([]);
  });

  it("must expire when anyone with the link can read them", () => {
    const accepts = Schema.is(CabriCodeSharedThreadCreateInput);
    const input = {
      environmentId,
      threadId: "thread-1",
      title: "Fix the build",
      projectTitle: "App",
      content: { version: 1, repository: null, branch: null, items: [{ kind: "user", text: "" }] },
    };
    expect(accepts({ ...input, visibility: "org", expiresInDays: null })).toBe(true);
    expect(accepts({ ...input, visibility: "link", expiresInDays: 7 })).toBe(true);
    expect(accepts({ ...input, visibility: "link", expiresInDays: null })).toBe(false);
    expect(accepts({ ...input, visibility: "org", expiresInDays: 365 })).toBe(false);
  });
});

describe("environment grants", () => {
  const accepts = Schema.is(CabriCodeEnvironmentGrantCreateInput);

  it("takes any user id, but only roles an org has", () => {
    expect(accepts({ subjectType: "user", subjectId: "u1", accessLevel: "connect" })).toBe(true);
    expect(accepts({ subjectType: "role", subjectId: "viewer", accessLevel: "admin" })).toBe(true);
    expect(accepts({ subjectType: "role", subjectId: "superadmin", accessLevel: "admin" })).toBe(
      false,
    );
    expect(accepts({ subjectType: "team", subjectId: "t1", accessLevel: "connect" })).toBe(false);
    expect(accepts({ subjectType: "user", subjectId: "u1", accessLevel: "owner" })).toBe(false);
  });
});

const decodeAuditPage = Schema.decodeSync(CabriCodeAuditLogPage);
const encodeAuditPage = Schema.encodeSync(CabriCodeAuditLogPage);

describe("audit logs", () => {
  it("round-trips an instance-level entry with nested metadata", () => {
    const page = {
      items: [
        {
          id: "log-1",
          orgId: null,
          actorUserId: "user-1",
          actorEmail: null,
          action: "user.updated",
          targetType: "user",
          targetId: "user-2",
          ipAddress: null,
          userAgent: null,
          metadata: { role: "superadmin", banned: false, nested: { from: null } },
          createdAt: "2026-12-27T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    };
    expect(encodeAuditPage(decodeAuditPage(page))).toEqual(page);
  });
});
