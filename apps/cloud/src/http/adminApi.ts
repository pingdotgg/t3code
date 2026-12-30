import { CabriCodeAdminApi, CabriCodeAdminPrincipal } from "@t3tools/contracts/cabricodeAdmin";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";

import * as AdminAuth from "../admin/AdminAuth.ts";
import * as AdminService from "../admin/AdminService.ts";
import * as AdminTokens from "../admin/AdminTokens.ts";
import * as AnalyticsAdminService from "../admin/AnalyticsAdminService.ts";
import { analyticsDownload } from "../admin/analyticsExport.ts";
import { auditLogsDownload } from "../admin/auditExport.ts";
import * as AutomationAdminService from "../admin/AutomationAdminService.ts";
import type { AdminCaller } from "../admin/guards.ts";
import * as InstanceKeysAdminService from "../admin/InstanceKeysAdminService.ts";
import * as IssueAdminService from "../admin/IssueAdminService.ts";
import * as McpCatalogService from "../admin/McpCatalogService.ts";
import * as OrgThemeService from "../admin/OrgThemeService.ts";
import * as PolicyAdminService from "../admin/PolicyAdminService.ts";
import * as ScimAdminService from "../admin/ScimAdminService.ts";
import * as SsoAdminService from "../admin/SsoAdminService.ts";
import * as TeamAdminService from "../admin/TeamAdminService.ts";
import * as WebhookService from "../admin/WebhookService.ts";
import * as BudgetService from "../analytics/BudgetService.ts";
import { requestHeaders } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import * as Handoffs from "../multiplayer/Handoffs.ts";
import * as OrgSkills from "../skills/OrgSkills.ts";
import * as Sandboxes from "../sandboxes/Sandboxes.ts";
import * as SandboxTemplates from "../sandboxes/SandboxTemplates.ts";
import { answerRateLimit } from "./cloudApi.ts";
import { neverCache } from "./relayApi.ts";

const DELETED = { deleted: true } as const;

type Use<A, E> = (caller: AdminCaller) => Effect.Effect<A, E>;

/** Runs `use` as the caller, once they are known to administer something. */
export const asAdmin = <A, E>(use: Use<A, E>) =>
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
      .handle("suspend", ({ params, payload }) =>
        asAdmin((caller) => admin.suspendOrg(caller, params.orgId, payload)),
      )
      .handle("unsuspend", ({ params }) =>
        asAdmin((caller) => admin.unsuspendOrg(caller, params.orgId)),
      )
      .handle("getSettings", ({ params }) =>
        asAdmin((caller) => admin.getOrgSettings(caller, params.orgId)),
      )
      .handle("updateSettings", ({ params, payload }) =>
        asAdmin((caller) => admin.updateOrgSettings(caller, params.orgId, payload)),
      )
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
        asAdmin((caller) => admin.invite(caller, params.orgId, payload)).pipe(answerRateLimit),
      )
      .handle("cancelInvitation", ({ params }) =>
        asAdmin((caller) => admin.cancelInvitation(caller, params)),
      );
  }),
);

const layerTeams = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "teams",
  Effect.fnUntraced(function* (handlers) {
    const teams = yield* TeamAdminService.TeamAdminService;
    return handlers
      .handle("list", ({ params }) =>
        asAdmin((caller) =>
          teams.list(caller, params.orgId).pipe(Effect.map((found) => ({ teams: found }))),
        ),
      )
      .handle("create", ({ params, payload }) =>
        asAdmin((caller) => teams.create(caller, params.orgId, payload)),
      )
      .handle("update", ({ params, payload }) =>
        asAdmin((caller) => teams.update(caller, params, payload)),
      )
      .handle("delete", ({ params }) => asAdmin((caller) => teams.delete(caller, params)))
      .handle("listMembers", ({ params }) =>
        asAdmin((caller) =>
          teams.listMembers(caller, params).pipe(Effect.map((members) => ({ members }))),
        ),
      )
      .handle("addMember", ({ params, payload }) =>
        asAdmin((caller) => teams.addMember(caller, params, payload)),
      )
      .handle("setMemberRole", ({ params, payload }) =>
        asAdmin((caller) => teams.setMemberRole(caller, params, payload.role)),
      )
      .handle("removeMember", ({ params }) =>
        asAdmin((caller) => teams.removeMember(caller, params)),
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
      .handle("create", ({ payload }) => asAdmin((caller) => admin.createUser(caller, payload)))
      .handle("resetPassword", ({ params, payload }) =>
        asAdmin((caller) => admin.resetUserPassword(caller, params.userId, payload)),
      )
      .handle("delete", ({ params }) =>
        asAdmin((caller) => admin.deleteUser(caller, params.userId)).pipe(Effect.as(DELETED)),
      )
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
      )
      .handle("updateOwnership", ({ params, payload }) =>
        asAdmin((caller) => admin.updateOwnership(caller, params, payload)),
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
    return handlers
      .handle("list", ({ query }) => asAdmin((caller) => admin.listAuditLogs(caller, query)))
      .handle("export", ({ query }) =>
        asAdmin((caller) => admin.exportAuditLogs(caller, query)).pipe(
          Effect.map(auditLogsDownload(query.format)),
        ),
      );
  }),
);

const layerAnalytics = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "analytics",
  Effect.fnUntraced(function* (handlers) {
    const analytics = yield* AnalyticsAdminService.AnalyticsAdminService;
    return handlers
      .handle("summary", ({ query }) => asAdmin((caller) => analytics.summary(caller, query)))
      .handle("seats", ({ query }) => asAdmin((caller) => analytics.seats(caller, query)))
      .handle("export", ({ query }) =>
        asAdmin((caller) => analytics.summary(caller, query)).pipe(
          Effect.map(analyticsDownload(query.format)),
        ),
      );
  }),
);

const layerBudgets = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "budgetsAdmin",
  Effect.fnUntraced(function* (handlers) {
    const budgets = yield* BudgetService.BudgetService;
    return handlers
      .handle("list", ({ params }) =>
        asAdmin((caller) =>
          budgets.list(caller, params.orgId).pipe(Effect.map((found) => ({ budgets: found }))),
        ),
      )
      .handle("create", ({ params, payload }) =>
        asAdmin((caller) => budgets.create(caller, params.orgId, payload)),
      )
      .handle("update", ({ params, payload }) =>
        asAdmin((caller) => budgets.update(caller, params, payload)),
      )
      .handle("delete", ({ params }) => asAdmin((caller) => budgets.delete(caller, params)));
  }),
);

const layerSharedThreadSnapshots = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "sharedThreadSnapshots",
  Effect.fnUntraced(function* (handlers) {
    const admin = yield* AdminService.AdminService;
    return handlers
      .handle("list", ({ query }) => asAdmin((caller) => admin.listSharedThreads(caller, query)))
      .handle("revoke", ({ params }) =>
        asAdmin((caller) => admin.revokeSharedThread(caller, params.snapshotId)),
      );
  }),
);

const layerHandoffs = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "handoffsAdmin",
  Effect.fnUntraced(function* (handlers) {
    const handoffs = yield* Handoffs.Handoffs;
    return handlers.handle("list", ({ params, query }) =>
      asAdmin((caller) => handoffs.listForAdmin(caller, params.orgId, query)),
    );
  }),
);

const layerSsoProviders = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "ssoProviders",
  Effect.fnUntraced(function* (handlers) {
    const sso = yield* SsoAdminService.SsoAdminService;
    return handlers
      .handle("list", () =>
        asAdmin((caller) => sso.list(caller).pipe(Effect.map((providers) => ({ providers })))),
      )
      .handle("create", ({ payload }) => asAdmin((caller) => sso.create(caller, payload)))
      .handle("update", ({ params, payload }) =>
        asAdmin((caller) => sso.update(caller, params.providerId, payload)),
      )
      .handle("delete", ({ params }) =>
        asAdmin((caller) => sso.delete(caller, params.providerId)).pipe(Effect.as(DELETED)),
      );
  }),
);

const layerIssueConfig = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "issueConfig",
  Effect.fnUntraced(function* (handlers) {
    const config = yield* IssueAdminService.IssueAdminService;
    return handlers
      .handle("listScopes", ({ params }) =>
        asAdmin((caller) =>
          config.listScopes(caller, params.orgId).pipe(Effect.map((scopes) => ({ scopes }))),
        ),
      )
      .handle("createScope", ({ params, payload }) =>
        asAdmin((caller) => config.createScope(caller, params.orgId, payload)),
      )
      .handle("getScope", ({ params }) => asAdmin((caller) => config.getScope(caller, params)))
      .handle("updateScope", ({ params, payload }) =>
        asAdmin((caller) => config.updateScope(caller, params, payload)),
      )
      .handle("setStates", ({ params, payload }) =>
        asAdmin((caller) =>
          config.setStates(caller, params, payload).pipe(Effect.map((states) => ({ states }))),
        ),
      )
      .handle("createLabel", ({ params, payload }) =>
        asAdmin((caller) => config.createLabel(caller, params, payload)),
      )
      .handle("updateLabel", ({ params, payload }) =>
        asAdmin((caller) => config.updateLabel(caller, params, payload)),
      )
      .handle("deleteLabel", ({ params }) =>
        asAdmin((caller) => config.deleteLabel(caller, params)).pipe(Effect.as(DELETED)),
      )
      .handle("createTemplate", ({ params, payload }) =>
        asAdmin((caller) => config.createTemplate(caller, params, payload)),
      )
      .handle("replaceTemplate", ({ params, payload }) =>
        asAdmin((caller) => config.replaceTemplate(caller, params, payload)),
      )
      .handle("deleteTemplate", ({ params }) =>
        asAdmin((caller) => config.deleteTemplate(caller, params)).pipe(Effect.as(DELETED)),
      );
  }),
);

const layerIssueDispatchAdmin = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "issueDispatchAdmin",
  Effect.fnUntraced(function* (handlers) {
    const automation = yield* AutomationAdminService.AutomationAdminService;
    return handlers
      .handle("listRules", ({ params, query }) =>
        asAdmin((caller) =>
          automation
            .listRules(caller, params.orgId, query)
            .pipe(Effect.map((rules) => ({ rules }))),
        ),
      )
      .handle("createRule", ({ params, payload }) =>
        asAdmin((caller) => automation.createRule(caller, params.orgId, payload)),
      )
      .handle("replaceRule", ({ params, payload }) =>
        asAdmin((caller) => automation.replaceRule(caller, params, payload)),
      )
      .handle("deleteRule", ({ params }) =>
        asAdmin((caller) => automation.deleteRule(caller, params)).pipe(Effect.as(DELETED)),
      )
      .handle("listEndpoints", ({ params, query }) =>
        asAdmin((caller) =>
          automation
            .listEndpoints(caller, params.orgId, query)
            .pipe(Effect.map((endpoints) => ({ endpoints }))),
        ),
      )
      .handle("createEndpoint", ({ params, payload }) =>
        neverCache.pipe(
          Effect.andThen(
            asAdmin((caller) => automation.createEndpoint(caller, params.orgId, payload)),
          ),
        ),
      )
      .handle("updateEndpoint", ({ params, payload }) =>
        asAdmin((caller) => automation.updateEndpoint(caller, params, payload)),
      )
      .handle("deleteEndpoint", ({ params }) =>
        asAdmin((caller) => automation.deleteEndpoint(caller, params)).pipe(Effect.as(DELETED)),
      )
      .handle("rotateEndpointSecret", ({ params, payload }) =>
        neverCache.pipe(
          Effect.andThen(
            asAdmin((caller) => automation.rotateEndpointSecret(caller, params, payload)),
          ),
        ),
      )
      .handle("listDispatches", ({ params, query }) =>
        asAdmin((caller) => automation.listDispatches(caller, params.orgId, query)),
      )
      .handle("cancelDispatch", ({ params }) =>
        asAdmin((caller) => automation.cancelDispatch(caller, params)),
      );
  }),
);

const layerOrgPolicy = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "orgPolicy",
  Effect.fnUntraced(function* (handlers) {
    const policies = yield* PolicyAdminService.PolicyAdminService;
    return handlers
      .handle("get", ({ params }) => asAdmin((caller) => policies.get(caller, params.orgId)))
      .handle("put", ({ params, payload }) =>
        asAdmin((caller) => policies.put(caller, params.orgId, payload)),
      )
      .handle("delete", ({ params }) => asAdmin((caller) => policies.delete(caller, params.orgId)))
      .handle("rotateKey", ({ params }) =>
        asAdmin((caller) => policies.rotateKey(caller, params.orgId)),
      )
      .handle("revokeKey", ({ params }) => asAdmin((caller) => policies.revokeKey(caller, params)))
      .handle("bootstrap", ({ params }) =>
        asAdmin((caller) => policies.bootstrap(caller, params.orgId)),
      );
  }),
);

const layerMcpCatalog = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "mcpCatalog",
  Effect.fnUntraced(function* (handlers) {
    const catalog = yield* McpCatalogService.McpCatalogService;
    return handlers
      .handle("get", ({ params }) => asAdmin((caller) => catalog.get(caller, params.orgId)))
      .handle("create", ({ params, payload }) =>
        asAdmin((caller) => catalog.create(caller, params.orgId, payload)),
      )
      .handle("update", ({ params, payload }) =>
        asAdmin((caller) => catalog.update(caller, params, payload)),
      )
      .handle("delete", ({ params }) => asAdmin((caller) => catalog.delete(caller, params)))
      .handle("syncPolicy", ({ params }) =>
        asAdmin((caller) => catalog.syncPolicy(caller, params.orgId)),
      );
  }),
);

const layerOrgThemes = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "orgThemesAdmin",
  Effect.fnUntraced(function* (handlers) {
    const themes = yield* OrgThemeService.OrgThemeService;
    return handlers
      .handle("get", ({ params }) => asAdmin((caller) => themes.get(caller, params.orgId)))
      .handle("create", ({ params, payload }) =>
        asAdmin((caller) => themes.create(caller, params.orgId, payload)),
      )
      .handle("update", ({ params, payload }) =>
        asAdmin((caller) => themes.update(caller, params, payload)),
      )
      .handle("delete", ({ params }) => asAdmin((caller) => themes.delete(caller, params)))
      .handle("updateDefaults", ({ params, payload }) =>
        asAdmin((caller) => themes.updateDefaults(caller, params.orgId, payload)),
      );
  }),
);

const layerOrgSkills = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "orgSkillsAdmin",
  Effect.fnUntraced(function* (handlers) {
    const orgSkills = yield* OrgSkills.OrgSkills;
    return handlers
      .handle("list", ({ params, query }) =>
        asAdmin((caller) =>
          orgSkills
            .list(caller, params.orgId, query)
            .pipe(Effect.map((found) => ({ skills: found }))),
        ),
      )
      .handle("create", ({ params, payload }) =>
        asAdmin((caller) => orgSkills.create(caller, params.orgId, payload)),
      )
      .handle("update", ({ params, payload }) =>
        asAdmin((caller) => orgSkills.update(caller, params, payload)),
      )
      .handle("delete", ({ params }) => asAdmin((caller) => orgSkills.delete(caller, params)));
  }),
);

const layerWebhooks = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "webhooks",
  Effect.fnUntraced(function* (handlers) {
    const webhooks = yield* WebhookService.WebhookService;
    return handlers
      .handle("list", ({ query }) =>
        asAdmin((caller) =>
          webhooks.list(caller, query.orgId).pipe(Effect.map((found) => ({ webhooks: found }))),
        ),
      )
      .handle("create", ({ payload }) => asAdmin((caller) => webhooks.create(caller, payload)))
      .handle("update", ({ params, payload }) =>
        asAdmin((caller) => webhooks.update(caller, params.webhookId, payload)),
      )
      .handle("delete", ({ params }) =>
        asAdmin((caller) => webhooks.delete(caller, params.webhookId)).pipe(Effect.as(DELETED)),
      )
      .handle("test", ({ params }) => asAdmin((caller) => webhooks.test(caller, params.webhookId)))
      .handle("listDeliveries", ({ params, query }) =>
        asAdmin((caller) => webhooks.listDeliveries(caller, params.webhookId, query)),
      )
      .handle("replayDelivery", ({ params }) =>
        asAdmin((caller) => webhooks.replayDelivery(caller, params)),
      );
  }),
);

const layerAdminTokens = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "adminTokens",
  Effect.fnUntraced(function* (handlers) {
    const tokens = yield* AdminTokens.AdminTokens;
    return handlers
      .handle("list", ({ query }) =>
        asAdmin((caller) =>
          tokens.list(caller, query.orgId).pipe(Effect.map((found) => ({ tokens: found }))),
        ),
      )
      .handle("create", ({ payload }) => asAdmin((caller) => tokens.create(caller, payload)))
      .handle("revoke", ({ params }) => asAdmin((caller) => tokens.revoke(caller, params.tokenId)));
  }),
);

const layerScimTokens = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "scimTokens",
  Effect.fnUntraced(function* (handlers) {
    const scim = yield* ScimAdminService.ScimAdminService;
    return handlers
      .handle("list", ({ query }) => asAdmin((caller) => scim.list(caller, query.orgId)))
      .handle("create", ({ payload }) => asAdmin((caller) => scim.create(caller, payload)))
      .handle("revoke", ({ params }) => asAdmin((caller) => scim.revoke(caller, params.tokenId)));
  }),
);

const layerInstanceKeys = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "instanceKeysAdmin",
  Effect.fnUntraced(function* (handlers) {
    const keys = yield* InstanceKeysAdminService.InstanceKeysAdminService;
    return handlers
      .handle("listMintKeys", () => asAdmin(keys.listMintKeys))
      .handle("rotateMintKey", () => asAdmin(keys.rotateMintKey))
      .handle("revokeMintKey", ({ params }) =>
        asAdmin((caller) => keys.revokeMintKey(caller, params.keyId)),
      );
  }),
);

const layerSandboxes = HttpApiBuilder.group(
  CabriCodeAdminApi,
  "sandboxesAdmin",
  Effect.fnUntraced(function* (handlers) {
    const templates = yield* SandboxTemplates.SandboxTemplates;
    const sandboxes = yield* Sandboxes.Sandboxes;
    return handlers
      .handle("listTemplates", ({ params }) =>
        asAdmin((caller) =>
          templates.list(caller, params.orgId).pipe(Effect.map((found) => ({ templates: found }))),
        ),
      )
      .handle("createTemplate", ({ params, payload }) =>
        neverCache.pipe(
          Effect.andThen(asAdmin((caller) => templates.create(caller, params.orgId, payload))),
        ),
      )
      .handle("updateTemplate", ({ params, payload }) =>
        asAdmin((caller) => templates.update(caller, params, payload)),
      )
      .handle("rotateSecret", ({ params }) =>
        neverCache.pipe(
          Effect.andThen(asAdmin((caller) => templates.rotateSecret(caller, params))),
        ),
      )
      .handle("deleteTemplate", ({ params }) =>
        asAdmin((caller) => templates.delete(caller, params)).pipe(Effect.as(DELETED)),
      )
      .handle("list", ({ query }) => asAdmin((caller) => sandboxes.adminList(caller, query)))
      .handle("stop", ({ params }) =>
        asAdmin((caller) => sandboxes.adminStop(caller, params.instanceId)),
      );
  }),
);

export const layer = HttpApiBuilder.layer(CabriCodeAdminApi).pipe(
  Layer.provide([
    layerOverview,
    layerOrganizations,
    layerTeams,
    layerUsers,
    layerEnvironments,
    layerGrants,
    layerAuditLogs,
    layerAnalytics,
    layerBudgets,
    layerSharedThreadSnapshots,
    layerSsoProviders,
    layerIssueConfig,
    layerIssueDispatchAdmin,
    layerOrgPolicy,
    layerMcpCatalog,
    layerOrgThemes,
    layerOrgSkills,
    layerWebhooks,
    layerAdminTokens,
    layerScimTokens,
    layerInstanceKeys,
    layerHandoffs,
    layerSandboxes,
  ]),
  Layer.provide(AdminAuth.layer),
);
