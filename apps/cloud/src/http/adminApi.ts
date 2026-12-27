import { CabriCodeAdminApi, CabriCodeAdminPrincipal } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeNotFoundError } from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";

import * as AdminAuth from "../admin/AdminAuth.ts";
import * as AdminService from "../admin/AdminService.ts";
import { requestHeaders } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";

type Use<A, E> = (caller: AdminService.AdminCaller) => Effect.Effect<A, E>;

/** Runs `use` as the caller, once they are known to administer something. */
const asAdmin = <A, E>(use: Use<A, E>) =>
  Effect.all({ principal: AdminAuth.requireAdmin, headers: requestHeaders }).pipe(
    Effect.flatMap(use),
    CloudDb.dieOnDatabaseError,
  );

/** The same for what someone may also do with a machine of their own. The service refuses the rest. */
const asMachineOwner = <A, E>(use: Use<A, E>) =>
  Effect.all({ principal: CabriCodeAdminPrincipal, headers: requestHeaders }).pipe(
    Effect.flatMap(use),
    CloudDb.dieOnDatabaseError,
  );

const layerOverview = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "overview",
  Effect.fnUntraced(function* (handlers) {
    const admin = yield* AdminService.AdminService;
    return handlers.handle("get", ({ query }) =>
      asAdmin((caller) => admin.overview(caller, query.orgId)),
    );
  }),
);

const layerOrganizations = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "organizations",
  Effect.fnUntraced(function* (handlers) {
    const admin = yield* AdminService.AdminService;
    return handlers
      .handle("list", () =>
        asAdmin((caller) => admin.listOrgs(caller).pipe(Effect.map((orgs) => ({ orgs })))),
      )
      .handle("create", ({ payload }) => asAdmin((caller) => admin.createOrg(caller, payload)))
      .handle("listMembers", ({ params }) =>
        asAdmin((caller) =>
          admin.listMembers(caller, params.orgId).pipe(Effect.map((members) => ({ members }))),
        ),
      )
      .handle("setMemberRole", ({ params, payload }) =>
        asAdmin((caller) => admin.setMemberRole(caller, { ...params, role: payload.role })),
      )
      .handle("removeMember", ({ params }) =>
        asAdmin((caller) => admin.removeMember(caller, params)),
      )
      .handle("listInvitations", ({ params }) =>
        asAdmin((caller) =>
          admin
            .listInvitations(caller, params.orgId)
            .pipe(Effect.map((invitations) => ({ invitations }))),
        ),
      )
      .handle("invite", ({ params, payload }) =>
        asAdmin((caller) => admin.invite(caller, params.orgId, payload)),
      )
      .handle("cancelInvitation", ({ params }) =>
        asAdmin((caller) => admin.cancelInvitation(caller, params)),
      );
  }),
);

const layerUsers = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "users",
  Effect.fnUntraced(function* (handlers) {
    const admin = yield* AdminService.AdminService;
    return handlers
      .handle("list", ({ query }) => asAdmin((caller) => admin.listUsers(caller, query)))
      .handle("setRole", ({ params, payload }) =>
        asAdmin((caller) => admin.setUserRole(caller, params.userId, payload.role)),
      )
      .handle("ban", ({ params, payload }) =>
        asAdmin((caller) => admin.banUser(caller, params.userId, payload)),
      )
      .handle("unban", ({ params }) => asAdmin((caller) => admin.unbanUser(caller, params.userId)))
      .handle("revokeSessions", ({ params }) =>
        asAdmin((caller) => admin.revokeSessions(caller, params.userId)),
      );
  }),
);

const layerEnvironments = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "environments",
  Effect.fnUntraced(function* (handlers) {
    const admin = yield* AdminService.AdminService;
    return handlers
      .handle("list", ({ query }) =>
        asAdmin((caller) =>
          admin
            .listEnvironments(caller, query)
            .pipe(Effect.map((environments) => ({ environments }))),
        ),
      )
      .handle("unlink", ({ params }) =>
        asAdmin((caller) => admin.unlinkEnvironment(caller, params.environmentId)),
      );
  }),
);

const layerGrants = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "grants",
  Effect.fnUntraced(function* (handlers) {
    const admin = yield* AdminService.AdminService;
    return handlers
      .handle("list", ({ params }) =>
        asMachineOwner((caller) =>
          admin.listGrants(caller, params).pipe(Effect.map((grants) => ({ grants }))),
        ),
      )
      .handle("create", ({ params, payload }) =>
        asAdmin((caller) => admin.createGrant(caller, params, payload)),
      )
      .handle("revoke", ({ params }) =>
        asMachineOwner((caller) => admin.revokeGrant(caller, params)),
      );
  }),
);

const layerAuditLogs = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "auditLogs",
  Effect.fnUntraced(function* (handlers) {
    const admin = yield* AdminService.AdminService;
    return handlers.handle("list", ({ query }) =>
      asAdmin((caller) => admin.listAuditLogs(caller, query)),
    );
  }),
);

// shortcut: answers 404 until shared conversations have a service, replace it then.
const layerSharedThreadSnapshots = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "sharedThreadSnapshots",
  (handlers) => {
    const unavailable = asAdmin(() =>
      Effect.fail(
        new CabriCodeNotFoundError({ detail: "Shared conversations are not available yet." }),
      ),
    );
    return handlers.handle("list", () => unavailable).handle("revoke", () => unavailable);
  },
);

export const layer = HttpApiBuilder.layer(CabriCodeAdminApi).pipe(
  Layer.provide([
    layerOverview,
    layerOrganizations,
    layerUsers,
    layerEnvironments,
    layerGrants,
    layerAuditLogs,
    layerSharedThreadSnapshots,
  ]),
  Layer.provide(AdminAuth.layer),
);
