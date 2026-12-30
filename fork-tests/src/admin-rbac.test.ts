/**
 * Who may administer what, and whom a grant lets onto a machine: every boundary is proven from both
 * sides, against the production server on a migrated Postgres, over live tunnels.
 */
import {
  type Cloud,
  type CloudUser,
  type HostConnection,
  type Machine,
  makeMachine,
  startCloud,
} from "@cabricode/cloud/testkit/cloudServer";
import { startOidcProvider } from "@cabricode/cloud/testkit/oidcProvider";
import {
  CabriCodeAdminApi,
  CabriCodeAdminAuth,
  CabriCodeAdminReadAuth,
} from "@t3tools/contracts/cabricodeAdmin";
import * as HttpApi from "effect/http-api/HttpApi";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { DEFAULT_WORKFLOW_STATES } from "../../apps/cloud/src/persistence/schema.ts";

const PASSWORD = "correct horse battery";
/** Tunnels are checked again every 15 seconds, which must not pass for closing them at once. */
const AT_ONCE = { timeout: 10_000 };
const NOBODY = "00000000-0000-4000-8000-000000000000";

let cloud: Cloud;
/** The instance's first superadmin, who is in no org but their own. */
let root: CloudUser;
/** Owner, admin, member and viewer of one org. All but the owner manage nothing else. */
let owner: CloudUser;
let admin: CloudUser;
let member: CloudUser;
let viewer: CloudUser;
/** Owns another org. */
let outsider: CloudUser;
let idp: Awaited<ReturnType<typeof startOidcProvider>>;

type Api = CloudUser["api"];
type Reply = Awaited<ReturnType<Api>>;
interface AuditEntry {
  readonly id: string;
  readonly orgId: string | null;
  readonly actorUserId: string | null;
  readonly action: string;
  readonly targetId: string | null;
  readonly ipAddress: string | null;
  readonly metadata: Record<string, unknown>;
}

const rows = async (query: string) =>
  ((await cloud.db.execute(query)) as { rows: Array<Record<string, any>> }).rows;
/** Runs a call that has to work, and gives its answer. */
const done = async (reply: Promise<Reply>) => {
  const answered = await reply;
  expect(answered.status, answered.text).toBeLessThan(300);
  return answered;
};
const signIn = (email: string) =>
  cloud.client({ origin: "http://app.test" })("POST", "/api/auth/sign-in/email", {
    email,
    password: PASSWORD,
  });
/** Everyone owns the org they signed up with, which already makes them an administrator. */
const demoteAtHome = (who: CloudUser) =>
  cloud.db.execute(
    `update member set role = 'member' where user_id = '${who.id}' and organization_id = '${who.orgId}'`,
  );
const memberId = async (orgId: string, who: CloudUser): Promise<string> =>
  (
    await rows(`select id from member where organization_id = '${orgId}' and user_id = '${who.id}'`)
  )[0]!.id;
const activate = (who: CloudUser, organizationId: string) =>
  done(who.auth("POST", "/api/auth/organization/set-active", { organizationId }));
/** Someone new in the owner's org, with that org active, who manages nothing. */
const newMember = async (name: string, role = "member") => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, role);
  await activate(who, owner.orgId);
  await demoteAtHome(who);
  return who;
};
const audit = async (by: CloudUser, query: string): Promise<ReadonlyArray<AuditEntry>> =>
  (await done(by.api("GET", `/v1/admin/audit-logs?limit=200&${query}`))).json.items;
const grantsPath = (machine: Machine, orgId = owner.orgId) =>
  `/v1/admin/orgs/${orgId}/environments/${machine.environmentId}/grants`;

beforeAll(async () => {
  [cloud, idp] = await Promise.all([startCloud({ allowPublicSignup: true }), startOidcProvider()]);
  ssoProvider.issuer = idp.issuer;
  const email = "root@example.com";
  await done(
    cloud.client()("POST", "/v1/bootstrap/setup", {
      secret: "bootstrap-secret-1",
      name: "Root",
      email,
      password: PASSWORD,
      organizationName: "Acme",
    }),
  );
  const session = await done(signIn(email));
  root = await cloud.signedIn(
    session.headers["set-auth-token"] as string,
    session.json.user.id,
    email,
  );
  owner = await cloud.signUp("Olive");
  outsider = await cloud.signUp("Oscar");
  admin = await newMember("Adam", "admin");
  member = await newMember("Mia", "member");
  viewer = await newMember("Vic", "viewer");
});
afterAll(() => Promise.all([cloud.stop(), idp.stop()]));

/** Real things of one org, so that a refusal is about the caller and not about a missing row. */
interface Target {
  readonly orgId: string;
  readonly memberId: string;
  readonly teamId: string;
  readonly invitationId: string;
  readonly environmentId: string;
  readonly grantId: string;
  readonly userId: string;
  readonly snapshotId: string;
  readonly scopeKey: string;
  readonly labelId: string;
  readonly templateId: string;
  readonly ruleId: string;
  readonly dispatchId: string;
  readonly endpointId: string;
  readonly providerId: string;
  readonly keyId: string;
  readonly serverId: string;
  readonly budgetId: string;
  readonly themeId: string;
  readonly skillId: string;
  readonly sandboxTemplateId: string;
  readonly instanceId: string;
  readonly webhookId: string;
  readonly deliveryId: string;
  readonly tokenId: string;
  readonly scimTokenId: string;
  readonly mintKeyId: string;
}

/** The issuer is known once the provider runs. */
const ssoProvider = {
  providerId: "mine",
  issuer: "",
  clientId: "cabricode",
  clientSecret: "the-client-secret",
  displayName: "Mine",
  domains: ["example.com"],
};
/** In an order in which one target can take them all, like the superadmin's below. */
const ISSUE_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/issue-scopes": undefined,
  "POST /v1/admin/orgs/:orgId/issue-scopes": { key: "MINE", name: "Mine" },
  "GET /v1/admin/orgs/:orgId/issue-scopes/:scopeKey": undefined,
  "PATCH /v1/admin/orgs/:orgId/issue-scopes/:scopeKey": { name: "Mine" },
  "PUT /v1/admin/orgs/:orgId/issue-scopes/:scopeKey/states": {
    expected: DEFAULT_WORKFLOW_STATES.map(({ name }) => name),
    states: [
      { name: "Mine", kind: "unstarted" },
      { name: "Done", kind: "completed" },
    ],
  },
  "POST /v1/admin/orgs/:orgId/issue-scopes/:scopeKey/labels": { name: "Mine", color: null },
  "PATCH /v1/admin/orgs/:orgId/issue-scopes/:scopeKey/labels/:labelId": { name: "Also mine" },
  "DELETE /v1/admin/orgs/:orgId/issue-scopes/:scopeKey/labels/:labelId": undefined,
  "POST /v1/admin/orgs/:orgId/issue-scopes/:scopeKey/templates": { name: "Mine", body: "" },
  "PUT /v1/admin/orgs/:orgId/issue-scopes/:scopeKey/templates/:templateId": {
    name: "Also mine",
    body: "",
  },
  "DELETE /v1/admin/orgs/:orgId/issue-scopes/:scopeKey/templates/:templateId": undefined,
};
const POLICY = { schemaVersion: 1, organization: "Mine", limits: { webhookTasks: false } };
/** `:userId` is in the org and not in the team, and in the end nobody and nothing is left of it. */
const TEAM_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/teams": undefined,
  "POST /v1/admin/orgs/:orgId/teams": { name: "Mine" },
  "PATCH /v1/admin/orgs/:orgId/teams/:teamId": { name: "Also mine" },
  "GET /v1/admin/orgs/:orgId/teams/:teamId/members": undefined,
  "POST /v1/admin/orgs/:orgId/teams/:teamId/members": { userId: ":userId" },
  "PATCH /v1/admin/orgs/:orgId/teams/:teamId/members/:userId": { role: "lead" },
  "DELETE /v1/admin/orgs/:orgId/teams/:teamId/members/:userId": undefined,
  "DELETE /v1/admin/orgs/:orgId/teams/:teamId": undefined,
};
/** `:keyId` is retiring, and publishing comes before what needs a policy. */
const POLICY_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/policy": undefined,
  "PUT /v1/admin/orgs/:orgId/policy": { document: POLICY },
  "GET /v1/admin/orgs/:orgId/policy/bootstrap": undefined,
  "DELETE /v1/admin/orgs/:orgId/policy": undefined,
  "POST /v1/admin/orgs/:orgId/policy/keys/rotate": undefined,
  "DELETE /v1/admin/orgs/:orgId/policy/keys/:keyId": undefined,
};
const MCP_SERVER = {
  name: "mine",
  config: { transport: "http", url: "https://mcp.example.com/mcp", headers: [] },
};
/** In an order in which one target can take them all, and publishing is the last. */
const MCP_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/mcp-servers": undefined,
  "POST /v1/admin/orgs/:orgId/mcp-servers": MCP_SERVER,
  "PATCH /v1/admin/orgs/:orgId/mcp-servers/:serverId": { enabled: false },
  "DELETE /v1/admin/orgs/:orgId/mcp-servers/:serverId": undefined,
  "POST /v1/admin/orgs/:orgId/mcp-servers/sync-policy": undefined,
};
/** In an order in which one target can take them all. `:userId` has no budget yet. */
const BUDGET_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/budgets": undefined,
  "POST /v1/admin/orgs/:orgId/budgets": {
    name: "Mine",
    scopeType: "user",
    scopeId: ":userId",
    monthlyTokenLimit: 1_000,
  },
  "PATCH /v1/admin/orgs/:orgId/budgets/:budgetId": { warnAtPercent: 50 },
  "DELETE /v1/admin/orgs/:orgId/budgets/:budgetId": undefined,
};

const THEME = {
  themeId: "mine",
  label: "Mine",
  definition: { appearance: "light", colors: { accent: "#0f766e" } },
};
const THEME_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/themes": undefined,
  "POST /v1/admin/orgs/:orgId/themes": THEME,
  "PATCH /v1/admin/orgs/:orgId/themes/:themeId": { label: "Renamed" },
  "DELETE /v1/admin/orgs/:orgId/themes/:themeId": undefined,
  "PATCH /v1/admin/orgs/:orgId/workspace-defaults": { hiddenModels: ["old-model"] },
};

const SKILL = { slug: "mine", name: "Mine", kind: "skill", content: "# Mine" };
/** In an order in which one target can take them all. */
const SKILL_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/skills": undefined,
  "POST /v1/admin/orgs/:orgId/skills": SKILL,
  "PATCH /v1/admin/orgs/:orgId/skills/:skillId": { enabled: false },
  "DELETE /v1/admin/orgs/:orgId/skills/:skillId": undefined,
};

/** Nothing answers at this name, so nothing is launched from it here. */
const SANDBOX_TEMPLATE = {
  name: "Mine",
  slug: "mine",
  driver: "webhook",
  provisionerUrl: "https://provisioner.invalid/hook",
  config: {},
};
/** In an order in which one target can take them all. */
const SANDBOX_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/sandbox-templates": undefined,
  "POST /v1/admin/orgs/:orgId/sandbox-templates": SANDBOX_TEMPLATE,
  "PATCH /v1/admin/orgs/:orgId/sandbox-templates/:templateId": { enabled: false },
  "POST /v1/admin/orgs/:orgId/sandbox-templates/:templateId/rotate-secret": undefined,
  "DELETE /v1/admin/orgs/:orgId/sandbox-templates/:templateId": undefined,
  "POST /v1/admin/sandboxes/:instanceId/stop": undefined,
};

const RULE = {
  scopeKey: ":scopeKey",
  name: "Mine",
  triggerType: "manual",
  targetEnvironmentId: ":environmentId",
  promptTemplate: "Fix {{issue.key}}",
};
const CHATOPS_ENDPOINT = { scopeKey: ":scopeKey", provider: "generic", name: "Mine" };
/** In an order in which one target can take them all. */
const AUTOMATION_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/dispatch-rules": undefined,
  "POST /v1/admin/orgs/:orgId/dispatch-rules": RULE,
  "PUT /v1/admin/orgs/:orgId/dispatch-rules/:ruleId": { ...RULE, name: "Also mine" },
  "GET /v1/admin/orgs/:orgId/dispatches": undefined,
  "POST /v1/admin/orgs/:orgId/dispatches/:dispatchId/cancel": undefined,
  "DELETE /v1/admin/orgs/:orgId/dispatch-rules/:ruleId": undefined,
  "GET /v1/admin/orgs/:orgId/chatops-endpoints": undefined,
  "POST /v1/admin/orgs/:orgId/chatops-endpoints": CHATOPS_ENDPOINT,
  "PATCH /v1/admin/orgs/:orgId/chatops-endpoints/:endpointId": { enabled: false },
  "POST /v1/admin/orgs/:orgId/chatops-endpoints/:endpointId/rotate-secret": {},
  "DELETE /v1/admin/orgs/:orgId/chatops-endpoints/:endpointId": undefined,
};
/** Nothing answers at this name, and nothing that happens here is sent to it. */
const WEBHOOK = {
  orgId: ":orgId",
  name: "Mine",
  url: "https://siem.invalid/hook",
  events: ["never.*"],
};
const TOKEN = { orgId: ":orgId", name: "Mine", scopes: ["audit:read"] };
const SCIM_TOKEN = { orgId: ":orgId", name: "Mine" };
/** In an order in which one target can take them all. */
const INTEGRATION_ROUTES: Record<string, object | undefined> = {
  "POST /v1/admin/webhooks": WEBHOOK,
  "PATCH /v1/admin/webhooks/:webhookId": { name: "Also mine" },
  "POST /v1/admin/webhooks/:webhookId/test": undefined,
  "GET /v1/admin/webhooks/:webhookId/deliveries": undefined,
  "POST /v1/admin/webhooks/:webhookId/deliveries/:deliveryId/replay": undefined,
  "DELETE /v1/admin/webhooks/:webhookId": undefined,
  "POST /v1/admin/tokens": TOKEN,
  "DELETE /v1/admin/tokens/:tokenId": undefined,
  "POST /v1/admin/scim-tokens": SCIM_TOKEN,
  "DELETE /v1/admin/scim-tokens/:tokenId": undefined,
};
/** Every admin endpoint. One that is new to the contract has to be put in its place here. */
const ORG_ROUTES: Record<string, object | undefined> = {
  "GET /v1/admin/orgs/:orgId/settings": undefined,
  "PATCH /v1/admin/orgs/:orgId/settings": { allowMemberApiKeys: false },
  "GET /v1/admin/orgs/:orgId/handoffs": undefined,
  "GET /v1/admin/orgs/:orgId/members": undefined,
  "PATCH /v1/admin/orgs/:orgId/members/:memberId/role": { role: "viewer" },
  "DELETE /v1/admin/orgs/:orgId/members/:memberId": undefined,
  "GET /v1/admin/orgs/:orgId/invitations": undefined,
  "POST /v1/admin/orgs/:orgId/invitations": { email: "x@example.com", role: "member" },
  "DELETE /v1/admin/orgs/:orgId/invitations/:invitationId": undefined,
  "GET /v1/admin/orgs/:orgId/environments/:environmentId/grants": undefined,
  "POST /v1/admin/orgs/:orgId/environments/:environmentId/grants": {
    subjectType: "role",
    subjectId: "viewer",
    accessLevel: "admin",
  },
  "DELETE /v1/admin/orgs/:orgId/environments/:environmentId/grants/:grantId": undefined,
  "PATCH /v1/admin/orgs/:orgId/environments/:environmentId/ownership": { ownershipMode: "org" },
  "DELETE /v1/admin/environments/:environmentId": undefined,
  "DELETE /v1/admin/shared-threads/:snapshotId": undefined,
  ...TEAM_ROUTES,
  // Before the routes that delete the scope, and its rules with it.
  ...AUTOMATION_ROUTES,
  ...ISSUE_ROUTES,
  ...POLICY_ROUTES,
  ...MCP_ROUTES,
  ...BUDGET_ROUTES,
  ...THEME_ROUTES,
  ...SKILL_ROUTES,
  ...SANDBOX_ROUTES,
  ...INTEGRATION_ROUTES,
};
/** These cover every org the caller manages, or the one in `?orgId=`. */
const SCOPED_ROUTES = [
  "GET /v1/admin/overview",
  "GET /v1/admin/environments",
  "GET /v1/admin/audit-logs",
  "GET /v1/admin/audit-logs/export?format=csv",
  "GET /v1/admin/analytics/summary",
  "GET /v1/admin/analytics/seats",
  "GET /v1/admin/analytics/export?format=csv",
  "GET /v1/admin/shared-threads",
  "GET /v1/admin/sandboxes",
  "GET /v1/admin/webhooks",
  "GET /v1/admin/tokens",
  "GET /v1/admin/scim-tokens",
];
const inOrg = (route: string) => `${route}${route.includes("?") ? "&" : "?"}orgId=:orgId`;
const SUPERADMIN_ROUTES: Record<string, object | undefined> = {
  "POST /v1/admin/orgs": { name: "Mine" },
  "GET /v1/admin/users": undefined,
  "PATCH /v1/admin/users/:userId/role": { role: "superadmin" },
  "POST /v1/admin/users/:userId/ban": {},
  "POST /v1/admin/users/:userId/unban": undefined,
  "POST /v1/admin/users/:userId/revoke-sessions": undefined,
  "POST /v1/admin/users": { email: "mine@example.com", name: "Mine", password: PASSWORD },
  "POST /v1/admin/users/:userId/reset-password": { password: PASSWORD },
  "DELETE /v1/admin/users/:userId": undefined,
  "POST /v1/admin/orgs/:orgId/suspend": {},
  "POST /v1/admin/orgs/:orgId/unsuspend": undefined,
  "GET /v1/admin/sso-providers": undefined,
  "POST /v1/admin/sso-providers": ssoProvider,
  "PATCH /v1/admin/sso-providers/:providerId": { enabled: false },
  "DELETE /v1/admin/sso-providers/:providerId": undefined,
  "GET /v1/admin/instance/mint-keys": undefined,
  "POST /v1/admin/instance/mint-keys/rotate": undefined,
  "DELETE /v1/admin/instance/mint-keys/:keyId": undefined,
};
const ORG_LIST = "GET /v1/admin/orgs";
const everyRoute = (): ReadonlyArray<readonly [string, object | undefined]> => [
  ...Object.entries(ORG_ROUTES),
  ...Object.entries(SUPERADMIN_ROUTES),
  ...[...SCOPED_ROUTES, ORG_LIST].map((route) => [route, undefined] as const),
  ...SCOPED_ROUTES.map((route) => [inOrg(route), undefined] as const),
];

const statusesOf = async (
  by: Api,
  routes: ReadonlyArray<readonly [string, object | undefined]>,
  target: Target,
) => {
  const statuses: Record<string, number> = {};
  for (const [route, body] of routes) {
    const [method, template] = route.split(" ") as [string, string];
    const path = template
      .replace("scim-tokens/:tokenId", "scim-tokens/:scimTokenId")
      .replace("mint-keys/:keyId", "mint-keys/:mintKeyId")
      .replace("sandbox-templates/:templateId", "sandbox-templates/:sandboxTemplateId")
      .replace(/:(\w+)/gu, (_, name) => target[name as keyof Target]);
    const sent =
      body &&
      JSON.parse(
        JSON.stringify(body).replaceAll(/":(\w+)"/gu, (_, name) =>
          JSON.stringify(target[name as keyof Target]),
        ),
      );
    statuses[route] = (await by(method, path, sent)).status;
  }
  return statuses;
};
const all = (routes: ReadonlyArray<readonly [string, unknown]>, status: number) =>
  Object.fromEntries(routes.map(([route]) => [route, status]));

let scopes = 0;
/** A scope of the org with a label and a template. */
const newScope = async (by: CloudUser, orgId: string) => {
  const scopeKey = `KEY${++scopes}`;
  const path = `/v1/admin/orgs/${orgId}/issue-scopes`;
  await done(by.api("POST", path, { key: scopeKey, name: "Web" }));
  const label = await done(
    by.api("POST", `${path}/${scopeKey}/labels`, { name: "Bug", color: null }),
  );
  const template = await done(
    by.api("POST", `${path}/${scopeKey}/templates`, { name: "Bug report", body: "Steps" }),
  );
  return { scopeKey, labelId: label.json.id, templateId: template.json.id };
};
/** A rule for the machine, an issue it is waiting to work on, and an endpoint. */
const newAutomation = async (
  by: CloudUser,
  { orgId, scopeKey, environmentId }: Pick<Target, "orgId" | "scopeKey" | "environmentId">,
  member = by,
) => {
  const at = `/v1/admin/orgs/${orgId}`;
  const rule = { ...RULE, scopeKey, targetEnvironmentId: environmentId };
  const { id: ruleId } = (await done(by.api("POST", `${at}/dispatch-rules`, rule))).json;
  // In a scope of its own, as the states of one that has issues cannot all be replaced.
  const issues = `/v1/issue-scopes/${(await newScope(by, orgId)).scopeKey}/issues`;
  const issue = { title: "Fix the login", body: "", labels: [], assignees: [] };
  const { key } = (await done(member.api("POST", issues, issue))).json;
  const work = { targetEnvironmentId: environmentId };
  const dispatch = await done(member.api("POST", `${issues}/${key}/dispatch`, work));
  const { endpoint } = (
    await done(by.api("POST", `${at}/chatops-endpoints`, { ...CHATOPS_ENDPOINT, scopeKey }))
  ).json;
  return { ruleId, dispatchId: dispatch.json.id, endpointId: endpoint.id };
};
let teams = 0;
const newTeam = async (by: CloudUser, orgId: string): Promise<string> =>
  (await done(by.api("POST", `/v1/admin/orgs/${orgId}/teams`, { name: `Team ${++teams}` }))).json
    .id;
let providers = 0;
const newProvider = async () => {
  const providerId = `acme-${++providers}`;
  await done(root.api("POST", "/v1/admin/sso-providers", { ...ssoProvider, providerId }));
  return providerId;
};
/** Publishes a policy, and gives the id of a key that no longer signs it. */
const newRetiringKey = async (by: CloudUser, orgId: string): Promise<string> => {
  const path = `/v1/admin/orgs/${orgId}/policy`;
  await done(by.api("PUT", path, { document: POLICY }));
  return (await done(by.api("POST", `${path}/keys/rotate`))).json.keys[1].id;
};
/** The key that signed for the cloud until now. */
const newRetiringMintKey = async (): Promise<string> =>
  (await done(root.api("POST", "/v1/admin/instance/mint-keys/rotate"))).json.keys[1].keyId;
let servers = 0;
const newMcpServer = async (by: CloudUser, orgId: string): Promise<string> =>
  (
    await done(
      by.api("POST", `/v1/admin/orgs/${orgId}/mcp-servers`, {
        ...MCP_SERVER,
        name: `server-${++servers}`,
      }),
    )
  ).json.id;
const newBudget = async (by: CloudUser, orgId: string): Promise<string> =>
  (
    await done(
      by.api("POST", `/v1/admin/orgs/${orgId}/budgets`, {
        name: "Team",
        scopeType: "team",
        scopeId: await newTeam(by, orgId),
        monthlyTokenLimit: 1_000,
      }),
    )
  ).json.id;

let themes = 0;
const newTheme = async (by: CloudUser, orgId: string): Promise<string> => {
  const themeId = `theme-${++themes}`;
  await done(by.api("POST", `/v1/admin/orgs/${orgId}/themes`, { ...THEME, themeId }));
  return themeId;
};

let skills = 0;
const newSkill = async (by: CloudUser, orgId: string): Promise<string> =>
  (
    await done(
      by.api("POST", `/v1/admin/orgs/${orgId}/skills`, { ...SKILL, slug: `skill-${++skills}` }),
    )
  ).json.id;

let sandboxes = 0;
/** A template, and a sandbox that runs without one, as no provisioner answers here. */
const newSandbox = async (by: CloudUser, orgId: string) => {
  const slug = `template-${++sandboxes}`;
  const path = `/v1/admin/orgs/${orgId}/sandbox-templates`;
  const made = await done(by.api("POST", path, { ...SANDBOX_TEMPLATE, slug }));
  const instanceId = `sandbox-${sandboxes}`;
  await cloud.db.execute(`
    insert into cabricode_sandbox_instances
      (id, org_id, requested_by_user_id, label, status, idle_expires_at, max_expires_at, last_activity_at)
    values ('${instanceId}', '${orgId}', '${by.id}', 'Mine', 'running',
      now() + interval '1 hour', now() + interval '1 hour', now())`);
  return { sandboxTemplateId: made.json.template.id, instanceId };
};
/** An org's admins get no SCIM token, so `ownedBy` makes it for them. */
const newIntegrations = async (by: CloudUser, orgId: string, ownedBy = by) => {
  const { webhook } = (await done(by.api("POST", "/v1/admin/webhooks", { ...WEBHOOK, orgId })))
    .json;
  const test = await done(by.api("POST", `/v1/admin/webhooks/${webhook.id}/test`));
  const { adminToken } = (await done(by.api("POST", "/v1/admin/tokens", { ...TOKEN, orgId }))).json;
  const { token } = (
    await done(ownedBy.api("POST", "/v1/admin/scim-tokens", { ...SCIM_TOKEN, orgId }))
  ).json;
  return {
    webhookId: webhook.id,
    deliveryId: test.json.deliveryId,
    tokenId: adminToken.id,
    scimTokenId: token.id,
  };
};
/** An org's machine, pending invitation, grant, issue scope and policy, and someone in it. */
const furnish = async (by: CloudUser, someone: CloudUser): Promise<Target> => {
  const { orgId } = by;
  const machine = makeMachine();
  await activate(by, orgId);
  await cloud.link(by, machine);
  const invited = await done(
    by.api("POST", `/v1/admin/orgs/${orgId}/invitations`, {
      email: "pending@example.com",
      role: "member",
    }),
  );
  const granted = await done(
    by.api("POST", grantsPath(machine, orgId), {
      subjectType: "role",
      subjectId: "member",
      accessLevel: "connect",
    }),
  );
  const shared = await done(
    by.api("POST", `/v1/orgs/${orgId}/shared-threads`, {
      environmentId: machine.environmentId,
      threadId: "thread-1",
      title: "Fix the login",
      projectTitle: "web",
      visibility: "org",
      expiresInDays: null,
      content: { version: 1, repository: null, branch: null, items: [] },
    }),
  );
  const scope = await newScope(by, orgId);
  const { environmentId } = machine;
  return {
    orgId,
    snapshotId: shared.json.snapshot.id,
    memberId: await memberId(orgId, someone),
    teamId: await newTeam(by, orgId),
    invitationId: invited.json.invitation.id,
    environmentId,
    grantId: granted.json.id,
    userId: someone.id,
    ...scope,
    ...(await newAutomation(by, { orgId, scopeKey: scope.scopeKey, environmentId })),
    providerId: await newProvider(),
    keyId: await newRetiringKey(by, orgId),
    serverId: await newMcpServer(by, orgId),
    budgetId: await newBudget(by, orgId),
    themeId: await newTheme(by, orgId),
    skillId: await newSkill(by, orgId),
    ...(await newSandbox(by, orgId)),
    ...(await newIntegrations(by, orgId)),
    mintKeyId: await newRetiringMintKey(),
  };
};
/** What a refused call must not have changed. */
const stateOf = async ({ orgId, userId }: Target) => ({
  settings: await rows(`select * from cabricode_org_settings where org_id = '${orgId}'`),
  members: await rows(`select * from member where organization_id = '${orgId}' order by id`),
  teams: await rows(`select * from cabricode_teams where org_id = '${orgId}' order by id`),
  teamMembers: await rows("select * from cabricode_team_members order by team_id, user_id"),
  invitations: await rows(
    `select * from invitation where organization_id = '${orgId}' order by id`,
  ),
  links: await rows(
    `select id, revoked_at, owner_user_id, ownership_mode from cabricode_environment_links where org_id = '${orgId}' order by id`,
  ),
  grants: await rows(
    `select * from cabricode_environment_grants where org_id = '${orgId}' order by id`,
  ),
  snapshots: await rows(
    `select * from cabricode_shared_thread_snapshots where org_id = '${orgId}' order by id`,
  ),
  scopes: await rows(`select * from cabricode_issue_scopes where org_id = '${orgId}' order by id`),
  labels: await rows("select * from cabricode_issue_labels order by id"),
  templates: await rows("select * from cabricode_issue_templates order by id"),
  dispatchRules: await rows(
    `select * from cabricode_issue_dispatch_rules where org_id = '${orgId}' order by id`,
  ),
  dispatches: await rows(
    `select * from cabricode_issue_dispatches where org_id = '${orgId}' order by id`,
  ),
  chatOpsEndpoints: await rows(
    `select * from cabricode_chatops_endpoints where org_id = '${orgId}' order by id`,
  ),
  providers: await rows("select * from cabricode_sso_providers order by provider_id"),
  policies: await rows(`select * from cabricode_org_policies where org_id = '${orgId}'`),
  policyKeys: await rows(
    `select * from cabricode_org_policy_keys where org_id = '${orgId}' order by id`,
  ),
  mcpServers: await rows(
    `select * from cabricode_org_mcp_servers where org_id = '${orgId}' order by id`,
  ),
  budgets: await rows(`select * from cabricode_org_budgets where org_id = '${orgId}' order by id`),
  themes: await rows(`select * from cabricode_org_themes where org_id = '${orgId}' order by id`),
  skills: await rows(`select * from cabricode_org_skills where org_id = '${orgId}' order by id`),
  sandboxTemplates: await rows(
    `select * from cabricode_sandbox_templates where org_id = '${orgId}' order by id`,
  ),
  sandboxes: await rows(
    `select * from cabricode_sandbox_instances where org_id = '${orgId}' order by id`,
  ),
  webhooks: await rows(`select * from cabricode_webhooks where org_id = '${orgId}' order by id`),
  deliveries: await rows("select * from cabricode_webhook_deliveries order by id"),
  tokens: await rows(`select * from cabricode_admin_tokens where org_id = '${orgId}' order by id`),
  scimTokens: await rows(
    `select * from cabricode_scim_tokens where org_id = '${orgId}' order by id`,
  ),
  user: await rows(`select role, banned from "user" where id = '${userId}'`),
  users: await rows(`select id from "user" order by id`),
  passwords: await rows(`select id, password from account where user_id = '${userId}' order by id`),
  sessions: await rows(`select id from session where user_id = '${userId}' order by id`),
  orgs: await rows(`select id, suspended_at from organization order by id`),
  mintKeys: await rows("select * from cabricode_mint_keys order by key_id"),
});

describe("the admin API", () => {
  let ours: Target;
  let theirs: Target;
  beforeAll(async () => {
    ours = await furnish(owner, member);
    theirs = await furnish(outsider, outsider);
  });

  it("has every endpoint in the tables of this file, behind the admin sign-in", () => {
    const declared: Array<string> = [];
    HttpApi.reflect(CabriCodeAdminApi, {
      onGroup: () => undefined,
      onEndpoint: ({ endpoint, middleware }) => {
        const route = `${endpoint.method} ${endpoint.path}`;
        const guards = [...middleware].map(({ key }) => key);
        expect([[CabriCodeAdminAuth.key], [CabriCodeAdminReadAuth.key]], route).toContainEqual(
          guards,
        );
        declared.push(route);
      },
    });
    const listed = [
      ...Object.keys(ORG_ROUTES),
      ...Object.keys(SUPERADMIN_ROUTES),
      ...SCOPED_ROUTES,
      ORG_LIST,
    ].map((route) => route.replace(/\?.*/u, ""));
    expect(listed.toSorted()).toEqual(declared.toSorted());
  });

  it("takes a live session JWT, and no other credential of a superadmin", async () => {
    const machine = makeMachine();
    const { environmentCredential } = await cloud.link(root, machine);
    const { key } = (await done(root.auth("POST", "/api/auth/api-key/create", { name: "ci" })))
      .json;
    // Both credentials are good where they are welcome.
    for (const credential of [key, environmentCredential]) {
      const client = cloud.client({ authorization: `Bearer ${credential}` });
      expect((await client("GET", "/v1/orgs")).status).toBe(200);
    }
    expect((await root.api("GET", "/v1/admin/users")).status).toBe(200);

    const refused: Record<string, Record<string, string>> = {
      nothing: {},
      "an API key": { authorization: `Bearer ${key}` },
      "an environment credential": { authorization: `Bearer ${environmentCredential}` },
      "a session token": { authorization: `Bearer ${root.sessionToken}` },
      "a cookie": { cookie: `cabricode.session_token=${root.sessionToken}` },
      "a forged JWT": { authorization: `Bearer ${root.jwt.slice(0, -4)}AAAA` },
    };
    // Agents hold these credentials, so they must not publish a conversation with them either.
    const sharing: ReadonlyArray<readonly [string, object | undefined]> = [
      ["GET /v1/orgs/:orgId/shared-threads", undefined],
      ["POST /v1/orgs/:orgId/shared-threads", {}],
      ["DELETE /v1/orgs/:orgId/shared-threads/:grantId", undefined],
    ];
    expect(Object.values(await statusesOf(owner.api, sharing, ours))).not.toContain(401);
    const routes = [...everyRoute(), ...sharing];
    const before = await stateOf(ours);
    for (const [name, headers] of Object.entries(refused)) {
      expect(await statusesOf(cloud.client(headers), routes, ours), name).toEqual(all(routes, 401));
    }
    expect(await stateOf(ours)).toEqual(before);
  });

  it("refuses whoever manages no org, on every route", async () => {
    const before = await stateOf(ours);
    for (const who of [member, viewer]) {
      expect(await statusesOf(who.api, everyRoute(), ours), who.email).toEqual(
        all(everyRoute(), 403),
      );
    }
    expect(await stateOf(ours)).toEqual(before);
  });

  it("shows an org's owner and admin that org alone, and hides the rest", async () => {
    const [ourState, theirState] = [await stateOf(ours), await stateOf(theirs)];
    for (const who of [owner, admin]) {
      const read = async (path: string) => (await done(who.api("GET", `/v1/admin${path}`))).json;
      const org = `/orgs/${ours.orgId}`;
      expect((await read("/orgs")).orgs).toMatchObject([{ id: ours.orgId }]);
      for (const query of ["", `?orgId=${ours.orgId}`]) {
        expect(await read(`/overview${query}`)).toMatchObject({
          scope: "org",
          counts: { orgs: 1, users: 4, environments: 1, activeGrants: 1 },
        });
        expect((await read(`/environments${query}`)).environments).toMatchObject([
          { orgId: ours.orgId, environmentId: ours.environmentId },
        ]);
        for (const [path, key, id] of [
          ["/webhooks", "webhooks", ours.webhookId],
          ["/tokens", "tokens", ours.tokenId],
          ...(who === owner ? [["/scim-tokens", "tokens", ours.scimTokenId] as const] : []),
        ] as const) {
          expect((await read(`${path}${query}`))[key]).toMatchObject([{ orgId: ours.orgId, id }]);
        }
        if (who === admin) {
          expect((await who.api("GET", `/v1/admin/scim-tokens${query}`)).status).toBe(403);
        }
        expect((await read(`/shared-threads${query}`)).items).toMatchObject([
          { orgId: ours.orgId, id: ours.snapshotId },
        ]);
      }
      expect((await read(`${org}/members`)).members).toHaveLength(4);
      expect((await read(`${org}/teams`)).teams).toMatchObject([
        { id: ours.teamId },
        { memberCount: 0 },
      ]);
      expect((await read(`${org}/budgets`)).budgets).toMatchObject([
        { id: ours.budgetId, orgId: ours.orgId, status: "ok" },
      ]);
      expect((await read(`${org}/invitations`)).invitations).toMatchObject([
        { id: ours.invitationId },
      ]);
      expect((await read(`${org}/environments/${ours.environmentId}/grants`)).grants).toMatchObject(
        [{ id: ours.grantId }],
      );

      const instance = Object.entries(SUPERADMIN_ROUTES);
      expect(await statusesOf(who.api, instance, theirs)).toEqual(all(instance, 403));
      const foreign = [
        ...Object.entries(ORG_ROUTES),
        ...SCOPED_ROUTES.map((route) => [inOrg(route), undefined] as const),
      ];
      expect(await statusesOf(who.api, foreign, theirs)).toEqual(all(foreign, 404));
      // Nor does naming another org's things under one's own org reach them.
      const byChildId = Object.entries(ORG_ROUTES).filter(([route]) =>
        /:orgId\/(.*:(memberId|teamId|invitationId|environmentId|scopeKey|ruleId|dispatchId|endpointId|keyId|serverId|budgetId|themeId|skillId)|sandbox-templates\/:templateId)/u.test(
          route,
        ),
      );
      expect(byChildId).toHaveLength(40);
      expect(await statusesOf(who.api, byChildId, { ...theirs, orgId: ours.orgId })).toEqual(
        all(byChildId, 404),
      );
      const inScope = byChildId.filter(([route]) =>
        /:scopeKey\/.*:(labelId|templateId)/u.test(route),
      );
      expect(inScope).toHaveLength(4);
      const { labelId, templateId } = theirs;
      expect(await statusesOf(who.api, inScope, { ...ours, labelId, templateId })).toEqual(
        all(inScope, 404),
      );
    }
    expect(await stateOf(theirs)).toEqual(theirState);
    expect(await stateOf(ours)).toEqual(ourState);
  });

  it("lets an org's managers set up its teams, issues, automation, policy, MCP servers, budgets, themes, skills, sandboxes and integrations, and a superadmin run the instance", async () => {
    const refusals = async (by: CloudUser, routes: typeof ORG_ROUTES, target: Target) =>
      Object.entries(await statusesOf(by.api, Object.entries(routes), target)).filter(
        ([, status]) => status >= 300,
      );
    // Or only the owner's rules could send it work.
    const ownership = `/v1/admin/orgs/${ours.orgId}/environments/${ours.environmentId}/ownership`;
    await done(owner.api("PATCH", ownership, { ownershipMode: "org" }));
    // It is an owner's still, which is not every admin's to use.
    await done(
      owner.api("POST", `/v1/admin/orgs/${ours.orgId}/environments/${ours.environmentId}/grants`, {
        subjectType: "user",
        subjectId: admin.id,
        accessLevel: "operate",
      }),
    );
    for (const who of [owner, admin, root]) {
      const scope = await newScope(who, ours.orgId);
      const target = {
        ...ours,
        teamId: await newTeam(who, ours.orgId),
        ...scope,
        ...(await newAutomation(who, { ...ours, ...scope }, owner)),
        keyId: await newRetiringKey(who, ours.orgId),
        serverId: await newMcpServer(who, ours.orgId),
        budgetId: await newBudget(who, ours.orgId),
        themeId: await newTheme(who, ours.orgId),
        skillId: await newSkill(who, ours.orgId),
        ...(await newSandbox(who, ours.orgId)),
        ...(await newIntegrations(who, ours.orgId, who === admin ? owner : who)),
      };
      const routes = {
        ...TEAM_ROUTES,
        ...AUTOMATION_ROUTES,
        ...ISSUE_ROUTES,
        ...POLICY_ROUTES,
        ...MCP_ROUTES,
        ...BUDGET_ROUTES,
        ...THEME_ROUTES,
        ...SKILL_ROUTES,
        ...SANDBOX_ROUTES,
        ...INTEGRATION_ROUTES,
      };
      // Past the role check: this cloud has no https address, which managed-policy.test.ts gives it.
      expect(await refusals(who, routes, target), who.email).toEqual([
        ["GET /v1/admin/orgs/:orgId/policy/bootstrap", 409],
        // A SCIM token decides who is in the org, its owners included.
        ...(who === admin
          ? [
              ["POST /v1/admin/scim-tokens", 403],
              ["DELETE /v1/admin/scim-tokens/:tokenId", 403],
            ]
          : []),
      ]);
      const own = `where org_id = '${ours.orgId}' and key`;
      expect(await rows(`select name from cabricode_issue_scopes ${own} = 'MINE'`)).toHaveLength(1);
      // The next one makes them again.
      await cloud.db.execute(
        `delete from cabricode_teams where org_id = '${ours.orgId}' and slug = 'mine'`,
      );
      await cloud.db.execute(
        `delete from cabricode_org_budgets where org_id = '${ours.orgId}' and scope_type = 'user'`,
      );
      await cloud.db.execute(
        `delete from cabricode_org_skills where org_id = '${ours.orgId}' and slug = 'mine'`,
      );
      await cloud.db.execute(
        `delete from cabricode_org_mcp_servers where org_id = '${ours.orgId}' and name = 'mine'`,
      );
      await cloud.db.execute(
        `delete from cabricode_org_themes where org_id = '${ours.orgId}' and theme_id = 'mine'`,
      );
      await cloud.db.execute(
        `delete from cabricode_sandbox_templates where org_id = '${ours.orgId}' and slug = 'mine'`,
      );
      await cloud.db.execute(
        `delete from cabricode_issue_scopes ${own} in ('MINE', '${target.scopeKey}')`,
      );
    }
    const [boss, clerk] = [await cloud.signUp("Boss-1"), await cloud.signUp("Clerk-1")];
    await cloud.join(boss, clerk, "member");
    const target = await furnish(boss, clerk);
    expect(await refusals(root, SUPERADMIN_ROUTES, target)).toEqual([]);
    const left = await stateOf(target);
    expect(left).toMatchObject({ user: [], sessions: [], passwords: [] });
    expect(left.providers.map(({ provider_id }) => provider_id)).toEqual([
      "acme-1",
      "acme-2",
      "mine",
    ]);
  });

  it("keeps SCIM tokens of an org from an admin who owns another", async () => {
    const mixed = await cloud.signUp("Mixed");
    await cloud.join(owner, mixed, "admin");
    const path = "/v1/admin/scim-tokens";
    const { token } = (await done(mixed.api("POST", path, { ...SCIM_TOKEN, orgId: mixed.orgId })))
      .json;
    const { tokens } = (await done(mixed.api("GET", path))).json;
    expect(tokens).toContainEqual(token);
    expect(tokens.map((held: { orgId: string }) => held.orgId)).not.toContain(ours.orgId);
    const refused = await mixed.api("POST", path, { ...SCIM_TOKEN, orgId: ours.orgId });
    expect(refused.status).toBe(403);
    expect(refused.json.detail).toBe("Only an owner can manage the organization's owners.");
    expect((await mixed.api("GET", `${path}?orgId=${ours.orgId}`)).status).toBe(403);
    expect((await mixed.api("DELETE", `${path}/${ours.scimTokenId}`)).status).toBe(403);
    expect(
      await rows(`select revoked_at from cabricode_scim_tokens where id = '${ours.scimTokenId}'`),
    ).toEqual([{ revoked_at: null }]);
    await cloud.db.execute(
      `delete from member where user_id = '${mixed.id}' and organization_id = '${ours.orgId}'`,
    );
  });

  it("lets an org's owner and admin, and a superadmin, read and change its settings", async () => {
    const path = `/v1/admin/orgs/${ours.orgId}/settings`;
    const last = async () => (await audit(root, `orgId=${ours.orgId}`))[0]!;
    let hours = 24;
    for (const who of [owner, admin, root]) {
      const from = (await done(who.api("GET", path))).json.defaultGrantMaxHours;
      hours += 1;
      const changed = await done(who.api("PATCH", path, { defaultGrantMaxHours: hours }));
      expect(changed.json).toMatchObject({ defaultGrantMaxHours: hours });
      expect((await done(who.api("GET", path))).json).toEqual(changed.json);
      expect(await last()).toMatchObject({
        action: "org.settings_updated",
        actorUserId: who.id,
        targetId: ours.orgId,
        ipAddress: expect.any(String),
        metadata: { defaultGrantMaxHours: { from, to: hours } },
      });
    }
    await done(owner.api("PATCH", path, { defaultGrantMaxHours: null }));
  });

  it("opens an org's usage to a token that may read it, and to no other", async () => {
    const reader = async (by: CloudUser, orgId: string | null, scopes: ReadonlyArray<string>) => {
      const input = { ...TOKEN, orgId, scopes };
      const { token } = (await done(by.api("POST", "/v1/admin/tokens", input))).json;
      return cloud.client({ authorization: `Bearer ${token}` });
    };
    const usage = await reader(owner, ours.orgId, ["usage:read"]);
    const other = await reader(owner, ours.orgId, [
      "audit:read",
      "environments:read",
      "members:read",
      "policies:read",
    ]);
    const everywhere = await reader(root, null, ["usage:read"]);
    for (const path of [
      "summary?days=7",
      "seats?days=7",
      "export?format=csv",
      "export?format=json",
    ]) {
      const at = `/v1/admin/analytics/${path}`;
      const named = (orgId: string) => `${at}&orgId=${orgId}`;
      expect((await usage("GET", at)).status, path).toBe(200);
      expect((await usage("GET", named(ours.orgId))).status, path).toBe(200);
      expect((await usage("GET", named(theirs.orgId))).status, path).toBe(404);
      expect((await other("GET", at)).status, path).toBe(403);
      expect((await everywhere("GET", named(theirs.orgId))).status, path).toBe(200);
    }
    // It names the org's people alone, and opens nothing else.
    const { scope, members } = (await done(usage("GET", "/v1/admin/analytics/summary"))).json;
    expect(scope).toBe("org");
    expect(members).toHaveLength(4);
    expect(JSON.stringify(members)).not.toContain(outsider.email);
    expect((await done(everywhere("GET", "/v1/admin/analytics/summary"))).json.scope).toBe(
      "instance",
    );
    expect((await usage("GET", "/v1/admin/audit-logs")).status).toBe(403);
    expect((await usage("POST", "/v1/usage/report", { buckets: [] })).status).toBe(401);
  });

  it("lets a token that may read policies read the MCP catalog, the themes and the skills, and change nothing", async () => {
    const reader = async (by: CloudUser, orgId: string | null, scopes: ReadonlyArray<string>) => {
      const input = { ...TOKEN, orgId, scopes };
      const { token } = (await done(by.api("POST", "/v1/admin/tokens", input))).json;
      return cloud.client({ authorization: `Bearer ${token}` });
    };
    const policies = await reader(owner, ours.orgId, ["policies:read"]);
    const everywhere = await reader(root, null, ["policies:read"]);
    const other = await reader(owner, ours.orgId, [
      "audit:read",
      "environments:read",
      "members:read",
      "usage:read",
    ]);
    const routes = Object.entries({ ...MCP_ROUTES, ...THEME_ROUTES, ...SKILL_ROUTES });
    const reading = routes.filter(([route]) => route.startsWith("GET"));
    const writing = routes.filter(([route]) => !route.startsWith("GET"));
    expect([reading.length, writing.length]).toEqual([3, 11]);
    // Without the tokens, which keep when they were last used.
    const state = async () => {
      const { mcpServers, policies, settings, themes, skills } = await stateOf(ours);
      return { mcpServers, policies, settings, themes, skills };
    };
    const before = await state();
    expect(await statusesOf(policies, reading, ours)).toEqual(all(reading, 200));
    expect(await statusesOf(policies, reading, theirs)).toEqual(all(reading, 404));
    expect(await statusesOf(everywhere, reading, theirs)).toEqual(all(reading, 200));
    expect(await statusesOf(other, reading, ours)).toEqual(all(reading, 403));
    for (const token of [policies, everywhere]) {
      expect(await statusesOf(token, writing, ours)).toEqual(all(writing, 401));
    }
    expect(await state()).toEqual(before);
  });

  it("shows no manager the instance's audit log, or another org's", async () => {
    // The list stops at 200 entries, which the newest org alone can fill.
    const everything = (await done(root.api("GET", "/v1/admin/audit-logs/export?format=json")))
      .json as ReadonlyArray<AuditEntry>;
    const orgIds = new Set(everything.map(({ orgId }) => orgId));
    for (const orgId of [null, ours.orgId, theirs.orgId]) expect(orgIds).toContain(orgId);
    for (const who of [owner, admin]) {
      const seen = [
        ...(await audit(who, "")),
        ...(await audit(who, `actorUserId=${outsider.id}`)),
        ...(await audit(who, "action=instance.bootstrapped")),
        ...(await done(who.api("GET", "/v1/admin/overview"))).json.recentAuditLogs,
      ] as Array<AuditEntry>;
      expect(new Set(seen.map(({ orgId }) => orgId))).toEqual(new Set([ours.orgId]));
    }
  });

  it("is the only way to administer: Better Auth's own admin endpoints are gone", async () => {
    const target = { userId: member.id };
    const calls: ReadonlyArray<readonly [string, string, object?]> = [
      ["GET", "list-users?limit=1"],
      ["GET", `get-user?id=${member.id}`],
      ["POST", "ban-user", target],
      ["POST", "unban-user", target],
      ["POST", "set-role", { ...target, role: "superadmin" }],
      ["POST", "create-user", { email: "new@example.com", password: PASSWORD, name: "New" }],
      ["POST", "update-user", { ...target, data: { role: "superadmin" } }],
      ["POST", "remove-user", target],
      ["POST", "impersonate-user", target],
      ["POST", "stop-impersonating", {}],
      ["POST", "list-user-sessions", target],
      ["POST", "revoke-user-sessions", target],
      ["POST", "set-user-password", { ...target, newPassword: PASSWORD }],
      ["POST", "has-permission", { permissions: { user: ["ban"] } }],
      ["POST", "added-by-an-upgrade", {}],
    ];
    const before = await stateOf(ours);
    for (const [method, path, body] of calls) {
      for (const by of [root.auth, member.auth, cloud.client()]) {
        expect((await by(method, `/api/auth/admin/${path}`, body)).status, path).toBe(404);
      }
    }
    for (const path of [
      "/api/auth/admin",
      "/api/auth/admin/",
      "/api/auth/admin?x=1",
      "/api/auth//admin/ban-user",
      "/api/auth/admin//ban-user",
      "/api/auth/admin/ban-user/",
      "/api/auth/x/../admin/ban-user",
      "/api/auth/%61dmin/ban-user",
      "/api/auth/admin%2Fban-user",
      "/api/auth/ADMIN/ban-user",
    ]) {
      expect((await root.auth("POST", path, target)).status, path).toBe(404);
    }
    expect(await stateOf(ours)).toEqual(before);
    // The rest of Better Auth still answers.
    expect((await root.auth("GET", "/api/auth/get-session")).json.user.id).toBe(root.id);
  });
});

describe("roles", () => {
  const setRole = async (by: CloudUser, who: CloudUser, role: string) =>
    (
      await by.api(
        "PATCH",
        `/v1/admin/orgs/${owner.orgId}/members/${await memberId(owner.orgId, who)}/role`,
        { role },
      )
    ).status;
  const remove = async (by: CloudUser, who: CloudUser) =>
    (
      await by.api(
        "DELETE",
        `/v1/admin/orgs/${owner.orgId}/members/${await memberId(owner.orgId, who)}`,
      )
    ).status;

  it("let an admin manage anyone in the org but its owners", async () => {
    const pat = await newMember("Pat");
    expect(await setRole(admin, pat, "owner")).toBe(403);
    expect(await setRole(admin, admin, "owner")).toBe(403);
    expect(await setRole(admin, owner, "member")).toBe(403);
    expect(await remove(admin, owner)).toBe(403);
    const invite = { email: "boss@example.com", role: "owner" };
    const invitations = `/v1/admin/orgs/${owner.orgId}/invitations`;
    expect((await admin.api("POST", invitations, invite)).status).toBe(403);

    expect(await setRole(admin, pat, "viewer")).toBe(204);
    expect(await setRole(owner, pat, "owner")).toBe(204);
    expect(await setRole(admin, pat, "member")).toBe(403);
    expect(await remove(admin, pat)).toBe(403);
    expect(await setRole(owner, pat, "member")).toBe(204);
    expect(await remove(admin, pat)).toBe(204);
  });

  it("always leave an org an owner, whoever asks", async () => {
    for (const by of [owner, root]) {
      expect(await setRole(by, owner, "admin")).toBe(409);
      expect(await remove(by, owner)).toBe(409);
    }
    const heir = await newMember("Hal", "owner");
    const outcomes = await Promise.all([
      setRole(owner, heir, "member"),
      setRole(heir, owner, "member"),
    ]);
    // Whichever comes second is refused: as the last owner's demotion, or by no owner anymore.
    expect(outcomes.filter((status) => status === 204)).toHaveLength(1);
    const owners = `select user_id from member where organization_id = '${owner.orgId}' and role = 'owner'`;
    expect(await rows(owners)).toHaveLength(1);
    expect(await setRole(root, owner, "owner")).toBe(204);
    expect(await setRole(root, heir, "member")).toBe(204);
  });

  it("always leave the instance a superadmin, and nobody ends their own reign", async () => {
    const change = async (by: CloudUser, who: CloudUser, role: string) =>
      (await by.api("PATCH", `/v1/admin/users/${who.id}/role`, { role })).status;
    const ban = async (by: CloudUser, who: CloudUser) =>
      (await by.api("POST", `/v1/admin/users/${who.id}/ban`, {})).status;
    expect(await change(root, root, "user")).toBe(409);
    expect(await ban(root, root)).toBe(409);

    const deputy = await cloud.signUp("Dee");
    expect(await change(root, deputy, "superadmin")).toBe(204);
    // Another superadmin does not make it allowed.
    expect(await change(root, root, "user")).toBe(409);
    expect(await ban(deputy, deputy)).toBe(409);
    const outcomes = await Promise.all([
      change(root, deputy, "user"),
      change(deputy, root, "user"),
    ]);
    expect(outcomes.filter((status) => status === 204)).toHaveLength(1);
    const superadmins = `select id from "user" where role = 'superadmin'`;
    expect(await rows(superadmins)).toHaveLength(1);
    await cloud.db.execute(`update "user" set role = 'superadmin' where id = '${root.id}'`);
    await cloud.db.execute(`update "user" set role = 'user' where id = '${deputy.id}'`);

    const [promoted] = await audit(root, `action=user.role_changed&actorUserId=${root.id}`).then(
      (entries) => entries.filter(({ metadata }) => metadata.to === "superadmin"),
    );
    expect(promoted).toMatchObject({
      orgId: null,
      targetId: deputy.id,
      ipAddress: expect.any(String),
      metadata: { from: "user", to: "superadmin" },
    });
  });
});

describe("a ban", () => {
  const visit = (hostname: string) => cloud.send("GET", "/", { host: hostname });

  it("ends the user's sessions and their live tunnel at once", AT_ONCE, async () => {
    const target = await cloud.signUp("Tara");
    const { machine, host, hostname, linked } = await cloud.onlineMachine(target);
    const call = await cloud.dpopClient(target);
    const status = `/v1/environments/${machine.environmentId}/status`;
    const [before] = await Promise.all([call(status), host.answerCloud(machine)]);
    expect(before).toMatchObject({ status: 200, json: { status: "online" } });

    const user = `/v1/admin/users/${target.id}`;
    expect((await root.api("POST", `${user}/ban`, { reason: "Left" })).status).toBe(204);
    expect(await host.closed).toBe(4403);
    expect((await call(status)).status).toBe(401);
    expect((await target.api("GET", "/v1/environments")).status).toBe(401);
    expect((await target.api("GET", "/v1/admin/overview")).status).toBe(401);
    expect((await visit(hostname)).status).toBe(530);
    const again = cloud.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!);
    expect(await again.closed).toBe(401);
    expect((await signIn(target.email)).status).toBe(403);

    expect((await root.api("POST", `${user}/unban`)).status).toBe(204);
    // Allowed back in, but what the ban ended stays ended.
    expect((await call(status)).status).toBe(401);
    expect((await signIn(target.email)).status).toBe(200);

    expect((await root.api("POST", `${user}/revoke-sessions`)).status).toBe(204);
    expect(await rows(`select id from session where user_id = '${target.id}'`)).toEqual([]);

    const expected = {
      "user.banned": { reason: "Left", revokedSessions: 1 },
      "user.unbanned": {},
      "user.sessions_revoked": { revokedSessions: 1 },
    };
    for (const [action, metadata] of Object.entries(expected)) {
      const entries = await audit(root, `action=${action}`);
      expect(
        entries.filter(({ targetId }) => targetId === target.id),
        action,
      ).toMatchObject([
        { orgId: null, actorUserId: root.id, ipAddress: expect.any(String), metadata },
      ]);
    }
  });
});

describe("signing someone out everywhere", () => {
  it("M1: ends the sessions their own machines gave them, and not their tunnels", async () => {
    const target = await cloud.signUp("Stolen");
    const [own, other] = [await cloud.onlineMachine(target), await cloud.onlineMachine(owner)];
    // Both have answered the request that every connection starts with.
    for (const { host } of [own, other]) {
      await expect.poll(() => host.revocations.length).toBe(1);
      host.onRevoke = { ended: 1 };
    }
    await done(root.api("POST", `/v1/admin/users/${target.id}/revoke-sessions`));
    // Named as the owner, which is what makes the machine end the owner's sessions.
    expect(own.host.revocations.slice(1)).toEqual([
      expect.objectContaining({ sub: target.id, actorUserId: target.id }),
    ]);
    expect(other.host.revocations.slice(1)).toEqual([
      expect.objectContaining({ sub: owner.id, actorUserId: target.id }),
    ]);
    const entries = await audit(root, "action=environment.sessions_revoked");
    expect(entries.find(({ targetId }) => targetId === own.machine.environmentId)).toMatchObject({
      actorUserId: root.id,
      metadata: { actorUserId: target.id, revoked: 1, delivered: true },
    });
    const visit = cloud.send("GET", "/still-here", { host: own.hostname });
    const { streamId } = await own.host.next("http.open");
    own.host.respond(streamId, "yes");
    expect((await visit).text).toBe("yes");
    own.host.disconnect();
    other.host.disconnect();
  });
});

describe("a grant", () => {
  let machine: Machine;
  let host: HostConnection;
  beforeAll(async () => {
    await activate(owner, owner.orgId);
    ({ machine, host } = await cloud.onlineMachine(owner));
  });

  type Call = Awaited<ReturnType<Cloud["dpopClient"]>>;
  const path = (operation: "status" | "connect") =>
    `/v1/environments/${machine.environmentId}/${operation}`;
  const reach = async (call: Call, operation: "status" | "connect") =>
    (await Promise.all([call(path(operation)), host.answerCloud(machine)]))[0];
  const listed = async (who: CloudUser) =>
    (await done(who.api("GET", "/v1/environments"))).json.environments.map(
      (environment: { environmentId: string }) => environment.environmentId,
    ) as ReadonlyArray<string>;
  const expectAccess = async (who: CloudUser, call: Call) => {
    expect(await listed(who)).toContain(machine.environmentId);
    expect((await reach(call, "status")).json).toMatchObject({ status: "online" });
    expect(await reach(call, "connect")).toMatchObject({
      status: 200,
      json: { credential: "pairing-credential" },
    });
  };
  const expectRefusal = async (who: CloudUser, call: Call) => {
    expect(await listed(who)).not.toContain(machine.environmentId);
    for (const operation of ["status", "connect"] as const) {
      expect(await call(path(operation))).toMatchObject({
        status: 403,
        json: { reason: "environment_link_not_found" },
      });
    }
    // The machine never heard of it.
    expect(host.take("http.open")).toBeUndefined();
  };
  const give = (by: CloudUser, subjectType: string, subjectId: string, accessLevel = "connect") =>
    by.api("POST", grantsPath(machine), { subjectType, subjectId, accessLevel });
  const revoke = async (by: CloudUser, id: string) =>
    (await by.api("DELETE", `${grantsPath(machine)}/${id}`)).status;
  const activeGrants = (subjectId: string) =>
    rows(
      `select id, access_level from cabricode_environment_grants
       where environment_id = '${machine.environmentId}' and subject_id = '${subjectId}'
         and revoked_at is null`,
    );

  it.each([
    { subject: "user", role: "member", level: "operate" },
    { subject: "role", role: "viewer", level: "connect" },
  ])("to a $subject opens a colleague's machine until it is revoked", async (row) => {
    const { subject, role, level } = row;
    const guest = await newMember(`Guest-${subject}`, role);
    const bystander = await newMember(`Bystander-${subject}`, role === "viewer" ? "member" : role);
    const call = await cloud.dpopClient(guest);
    await expectRefusal(guest, call);

    const subjectId = subject === "user" ? guest.id : role;
    const { id } = (await done(give(owner, subject, subjectId, level))).json;
    await expectAccess(guest, call);
    await expectRefusal(bystander, await cloud.dpopClient(bystander));
    // Listed with the org it belongs to, and not with their own.
    await activate(guest, guest.orgId);
    expect(await listed(guest)).toEqual([]);
    await activate(guest, owner.orgId);

    const connects = await audit(
      owner,
      `action=environment.connect.granted&actorUserId=${guest.id}`,
    );
    expect(connects).toMatchObject([
      {
        orgId: owner.orgId,
        actorUserId: guest.id,
        targetId: machine.environmentId,
        ipAddress: expect.any(String),
        metadata: { accessLevel: level, ownerUserId: owner.id },
      },
    ]);

    expect(await revoke(owner, id)).toBe(204);
    await expectRefusal(guest, call);
    for (const action of ["grant.created", "grant.revoked"]) {
      const entries = await audit(owner, `action=${action}&actorUserId=${owner.id}`);
      expect(
        entries.filter(({ metadata }) => metadata.grantId === id),
        action,
      ).toMatchObject([
        {
          orgId: owner.orgId,
          targetId: machine.environmentId,
          ipAddress: expect.any(String),
          metadata: { subjectType: subject, subjectId, accessLevel: level },
        },
      ]);
    }
  });

  it("reaches nobody outside the org, by name or by role", async () => {
    expect((await give(owner, "user", outsider.id)).status).toBe(404);
    expect((await give(owner, "user", NOBODY)).status).toBe(404);
    expect((await give(owner, "role", "stranger")).status).toBe(400);
    expect((await give(owner, "group", "everyone")).status).toBe(400);
    for (const id of ["everyone", NOBODY]) {
      expect((await give(owner, "team", id)).status).toBe(404);
    }
    expect(await activeGrants(outsider.id)).toEqual([]);

    // The outsider is an owner of their own org, not of this one.
    const { id } = (await done(give(owner, "role", "owner", "admin"))).json;
    const call = await cloud.dpopClient(outsider);
    await expectRefusal(outsider, call);
    // Not even with a row that no handler would write.
    await cloud.db.execute(
      `insert into cabricode_environment_grants (org_id, environment_id, subject_type, subject_id, access_level)
       values ('${owner.orgId}', '${machine.environmentId}', 'user', '${outsider.id}', 'admin')`,
    );
    await expectRefusal(outsider, call);
    // Managing an org or the instance is not a grant either.
    await expectRefusal(admin, await cloud.dpopClient(admin));
    await expectRefusal(root, await cloud.dpopClient(root));
    expect(await revoke(owner, id)).toBe(204);
  });

  it("replaces the subject's active one, and the database allows no second", async () => {
    const guest = await newMember("Rae");
    const first = (await done(give(owner, "user", guest.id, "connect"))).json;
    const second = (await done(give(owner, "user", guest.id, "operate"))).json;
    expect(await activeGrants(guest.id)).toEqual([{ id: second.id, access_level: "operate" }]);
    expect(await revoke(owner, first.id)).toBe(404);

    const replies = await Promise.all(
      ["connect", "operate", "admin", "connect"].map((level) =>
        give(owner, "user", guest.id, level),
      ),
    );
    expect(replies.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect(await activeGrants(guest.id)).toHaveLength(1);
    await expect(
      cloud.db.execute(
        `insert into cabricode_environment_grants (org_id, environment_id, subject_type, subject_id, access_level)
         values ('${owner.orgId}', '${machine.environmentId}', 'user', '${guest.id}', 'admin')`,
      ),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
  });

  it("ends when its holder is removed from the org, and does not return with them", async () => {
    const guest = await newMember("Lee");
    const call = await cloud.dpopClient(guest);
    await done(give(owner, "user", guest.id));
    await expectAccess(guest, call);
    const membership = `/v1/admin/orgs/${owner.orgId}/members/${await memberId(owner.orgId, guest)}`;
    expect((await owner.api("DELETE", membership)).status).toBe(204);
    await expectRefusal(guest, call);
    await cloud.join(owner, guest, "member");
    await activate(guest, owner.orgId);
    await expectRefusal(guest, call);
  });

  it(
    "is worth nothing once the machine is force-unlinked, which drops its tunnel",
    AT_ONCE,
    async () => {
      const guest = await newMember("Uri");
      const call = await cloud.dpopClient(guest);
      const lent = await cloud.onlineMachine(owner);
      const lentPath = `/v1/environments/${lent.machine.environmentId}/connect`;
      const holder = { subjectType: "user", subjectId: guest.id, accessLevel: "admin" };
      await done(owner.api("POST", grantsPath(lent.machine), holder));
      const [connected] = await Promise.all([call(lentPath), lent.host.answerCloud(lent.machine)]);
      expect(connected.status).toBe(200);

      const unlink = `/v1/admin/environments/${lent.machine.environmentId}`;
      expect((await guest.api("DELETE", unlink)).status).toBe(403);
      expect((await outsider.api("DELETE", unlink)).status).toBe(404);
      expect((await admin.api("DELETE", unlink)).status).toBe(204);
      expect(await lent.host.closed).toBe(4403);
      expect((await cloud.send("GET", "/", { host: lent.hostname })).status).toBe(530);
      expect((await call(lentPath)).status).toBe(403);
      expect(await listed(guest)).not.toContain(lent.machine.environmentId);
      const { environmentCredential, endpointRuntime } = lent.linked;
      const again = cloud.connectHost(lent.machine, environmentCredential, endpointRuntime!);
      expect(await again.closed).toBe(401);
      expect(await audit(owner, "action=environment.unlinked")).toMatchObject([
        {
          orgId: owner.orgId,
          actorUserId: admin.id,
          targetId: lent.machine.environmentId,
          ipAddress: expect.any(String),
          metadata: { ownerUserId: owner.id },
        },
      ]);
      // The owner's other machine is still up.
      const other = await reach(await cloud.dpopClient(owner), "status");
      expect(other.json).toMatchObject({ status: "online" });
    },
  );

  it("leaves a trail that pages without gaps or repeats, inside the org", async () => {
    const expected = (await audit(admin, "action=grant.created")).map(({ id }) => id);
    expect(expected.length).toBeGreaterThan(5);
    const paged: Array<string> = [];
    let cursor: string | null = null;
    do {
      const after: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const query = `/v1/admin/audit-logs?action=grant.created&limit=2${after}`;
      const page: Reply = await done(admin.api("GET", query));
      expect(page.json.items.length).toBeLessThanOrEqual(2);
      paged.push(...page.json.items.map(({ id }: AuditEntry) => id));
      cursor = page.json.nextCursor;
      if (cursor === null) break;
      // A cursor only says where to go on, not in whose log.
      const elsewhere = await done(
        outsider.api("GET", `/v1/admin/audit-logs?limit=200&cursor=${encodeURIComponent(cursor)}`),
      );
      for (const entry of elsewhere.json.items) expect(entry.orgId).toBe(outsider.orgId);
    } while (paged.length < 100);
    expect(paged).toEqual(expected);
    expect((await admin.api("GET", "/v1/admin/audit-logs?cursor=nonsense")).status).toBe(400);
  });
});

/** Findings of the Phase 2 security audit, each proven to stay closed. */
describe("audit 8D", () => {
  const invitations = () => `/v1/admin/orgs/${owner.orgId}/invitations`;
  const invite = async (by: CloudUser, email: string, role = "member"): Promise<string> =>
    (await done(by.api("POST", invitations(), { email, role }))).json.invitation.id;
  const listInvitations = async (by: CloudUser): Promise<ReadonlyArray<string>> =>
    (await done(by.api("GET", invitations()))).json.invitations.map(({ id }: { id: string }) => id);
  const statusOf = async (id: string) =>
    (await rows(`select status from invitation where id = '${id}'`))[0]!.status;
  const accept = async (who: CloudUser, invitationId: string) =>
    (await who.auth("POST", "/api/auth/organization/accept-invitation", { invitationId })).status;
  const preview = async (id: string) =>
    (await cloud.client()("GET", `/v1/invitations/${id}/preview`)).status;
  const setRole = async (by: CloudUser, orgId: string, who: CloudUser, role: string) =>
    (
      await by.api("PATCH", `/v1/admin/orgs/${orgId}/members/${await memberId(orgId, who)}/role`, {
        role,
      })
    ).status;
  const remove = async (by: CloudUser, orgId: string, who: CloudUser) =>
    (await by.api("DELETE", `/v1/admin/orgs/${orgId}/members/${await memberId(orgId, who)}`))
      .status;
  const onUser = async (action: "ban" | "unban" | "revoke-sessions", who: CloudUser) =>
    (await root.api("POST", `/v1/admin/users/${who.id}/${action}`, {})).status;
  const listed = async (who: CloudUser): Promise<ReadonlyArray<string>> =>
    (await done(who.api("GET", "/v1/environments"))).json.environments.map(
      ({ environmentId }: { environmentId: string }) => environmentId,
    );
  const toUser = (who: CloudUser) => ({
    subjectType: "user",
    subjectId: who.id,
    accessLevel: "connect",
  });
  const unlink = (who: CloudUser, machine: Machine) =>
    done(who.api("DELETE", `/v1/client/environment-links/${machine.environmentId}`));

  it("H1, L3: keeps an owner's invitation from the org's admins, whichever way they reach for it", async () => {
    const email = "chief@example.com";
    const id = await invite(root, email, "owner");
    const plain = await invite(owner, "clerk@example.com");
    expect(await listInvitations(admin)).toContain(plain);
    expect(await listInvitations(admin)).not.toContain(id);
    for (const by of [owner, root]) expect(await listInvitations(by)).toContain(id);
    const raw = `organizationId=${owner.orgId}`;
    for (const path of [`get-full-organization?${raw}`, `list-invitations?${raw}`]) {
      const reply = await done(admin.auth("GET", `/api/auth/organization/${path}`));
      expect(reply.text, path).not.toContain(id);
    }

    const replacement = { email: email.toUpperCase(), role: "member" };
    const attempts = {
      cancel: admin.api("DELETE", `${invitations()}/${id}`),
      replace: admin.api("POST", invitations(), replacement),
      "raw cancel": admin.auth("POST", "/api/auth/organization/cancel-invitation", {
        invitationId: id,
      }),
      "raw replace": admin.auth("POST", "/api/auth/organization/invite-member", {
        ...replacement,
        organizationId: owner.orgId,
      }),
      // In the org their session has active.
      "raw replace here": admin.auth("POST", "/api/auth/organization/invite-member", replacement),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      expect((await attempt).status, name).toBe(403);
    }
    expect(await statusOf(id)).toBe("pending");

    // The invitations admins may manage are still theirs, and an owner manages both.
    expect(await invite(admin, "clerk@example.com")).not.toBe(plain);
    expect(await statusOf(plain)).toBe("canceled");
    expect((await owner.api("DELETE", `${invitations()}/${id}`)).status).toBe(204);
  });

  it("H1: writes no invitation id to the audit log, through either API", async () => {
    const guest = await cloud.signUp("Ines");
    const viaAdmin = await invite(owner, guest.email);
    const viaPlugin = (
      await done(
        owner.auth("POST", "/api/auth/organization/invite-member", {
          email: guest.email,
          role: "member",
          organizationId: owner.orgId,
        }),
      )
    ).json.id as string;
    expect(await accept(guest, viaPlugin)).toBe(200);
    const canceled = await invite(owner, "never@example.com");
    await done(owner.api("DELETE", `${invitations()}/${canceled}`));

    const log = JSON.stringify(await rows("select * from cabricode_audit_logs"));
    const ids = (await rows("select id from invitation")).map(({ id }) => id as string);
    expect(ids).toEqual(expect.arrayContaining([viaAdmin, viaPlugin, canceled]));
    expect(ids.filter((id) => log.includes(id))).toEqual([]);
    // One invitation can still be followed through the log.
    const [created] = await audit(owner, "action=invitation.canceled");
    expect(created!.targetId).toMatch(/^sha256:[0-9a-f]{16}$/u);
    const all = await audit(owner, "action=invitation.created");
    expect(all.map(({ targetId }) => targetId)).toContain(created!.targetId);
  });

  it("H2: opens an owner's machine on an owner's word only, and nobody's to oneself", async () => {
    const { machine } = await cloud.onlineMachine(owner);
    const guest = await newMember("Gwen");
    const give = async (by: CloudUser, on: Machine, input: object) =>
      (await by.api("POST", grantsPath(on), input)).status;
    const toRole = (subjectId: string) => ({
      subjectType: "role",
      subjectId,
      accessLevel: "connect",
    });
    for (const input of [toUser(admin), toUser(guest), toRole("admin"), toRole("viewer")]) {
      expect(await give(admin, machine, input), JSON.stringify(input)).toBe(403);
    }
    const refused = await (
      await cloud.dpopClient(admin)
    )(`/v1/environments/${machine.environmentId}/connect`);
    expect(refused.status).toBe(403);

    const lender = await newMember("Leo");
    const lent = makeMachine();
    await cloud.link(lender, lent);
    // Neither by name nor through their own role, an owner included.
    expect(await give(admin, lent, toUser(admin))).toBe(403);
    expect(await give(admin, lent, toRole("admin"))).toBe(403);
    expect(await give(owner, lent, toUser(owner))).toBe(403);
    expect(await give(owner, lent, toRole("owner"))).toBe(403);
    expect(
      await rows(`select id from cabricode_environment_grants where environment_id in
      ('${machine.environmentId}', '${lent.environmentId}')`),
    ).toEqual([]);
    // Both still decide about others.
    expect(await give(admin, lent, toUser(guest))).toBe(200);
    expect(await give(owner, machine, toUser(guest))).toBe(200);
    expect(await give(root, machine, toRole("admin"))).toBe(200);
  });

  it("H2: lets whoever linked a machine see and revoke its grants, and no one else's", async () => {
    const lender = await newMember("Lars");
    const guest = await newMember("Gina");
    const [lent, other] = [makeMachine(), makeMachine()];
    await cloud.link(lender, lent);
    await cloud.link(owner, other);
    const { id } = (await done(admin.api("POST", grantsPath(lent), toUser(guest)))).json;
    const foreign = (await done(owner.api("POST", grantsPath(other), toUser(guest)))).json.id;
    expect(await listed(guest)).toEqual(
      expect.arrayContaining([lent.environmentId, other.environmentId]),
    );

    expect((await done(lender.api("GET", grantsPath(lent)))).json.grants).toMatchObject([{ id }]);
    expect((await lender.api("POST", grantsPath(lent), toUser(viewer))).status).toBe(403);
    // Linking the id of someone else's machine makes nobody its owner.
    await cloud.link(guest, makeMachine(other.environmentId));
    for (const who of [lender, guest]) {
      expect((await who.api("GET", grantsPath(other))).status, who.email).toBe(403);
      expect((await who.api("DELETE", `${grantsPath(other)}/${foreign}`)).status).toBe(403);
    }
    expect((await lender.api("DELETE", `${grantsPath(lent)}/${foreign}`)).status).toBe(404);

    expect((await lender.api("DELETE", `${grantsPath(lent)}/${id}`)).status).toBe(204);
    expect(await listed(guest)).not.toContain(lent.environmentId);
    expect(await listed(guest)).toContain(other.environmentId);
  });

  describe("H3: grants end with the link they were given on", () => {
    const lend = async (name: string) => {
      const lender = await newMember(`${name}-lender`);
      const guest = await newMember(`${name}-guest`);
      const machine = makeMachine();
      await cloud.link(lender, machine);
      await done(owner.api("POST", grantsPath(machine), toUser(guest)));
      expect(await listed(guest)).toContain(machine.environmentId);
      return { lender, guest, machine };
    };
    const active = (machine: Machine) =>
      rows(`select id from cabricode_environment_grants
            where environment_id = '${machine.environmentId}' and revoked_at is null`);

    it("when it is unlinked, even with another machine waiting under the same id", async () => {
      const { lender, guest, machine } = await lend("unlink");
      const mallory = await newMember("Mallory");
      await cloud.link(mallory, makeMachine(machine.environmentId));
      await unlink(lender, machine);
      expect(await active(machine)).toEqual([]);
      expect(await listed(guest)).not.toContain(machine.environmentId);
      await cloud.link(lender, machine);
      expect(await listed(guest)).not.toContain(machine.environmentId);
      // Nor can a new grant, which names the id alone, open Mallory's by mistake.
      expect((await owner.api("POST", grantsPath(machine), toUser(guest))).status).toBe(409);
      await unlink(mallory, machine);
      await done(owner.api("POST", grantsPath(machine), toUser(guest)));
      expect(await listed(guest)).toContain(machine.environmentId);
    });

    it("when an administrator unlinks it", async () => {
      const { lender, guest, machine } = await lend("force");
      await done(admin.api("DELETE", `/v1/admin/environments/${machine.environmentId}`));
      expect(await active(machine)).toEqual([]);
      await cloud.link(lender, machine);
      expect(await listed(guest)).not.toContain(machine.environmentId);
    });

    it("when another account takes the machine over", async () => {
      const { guest, machine } = await lend("takeover");
      await cloud.link(await newMember("Tess"), machine);
      expect(await active(machine)).toEqual([]);
      expect(await listed(guest)).not.toContain(machine.environmentId);
    });

    it("when its owner moves it to another org, also once it is back", async () => {
      const { lender, guest, machine } = await lend("move");
      await activate(lender, lender.orgId);
      await cloud.link(lender, machine);
      expect(await active(machine)).toEqual([]);
      await activate(lender, owner.orgId);
      await cloud.link(lender, machine);
      expect(await listed(guest)).not.toContain(machine.environmentId);
    });

    it("when its owner is removed from the org", async () => {
      const { lender, guest, machine } = await lend("removal");
      expect(await remove(admin, owner.orgId, lender)).toBe(204);
      expect(await active(machine)).toEqual([]);
      expect((await owner.api("POST", grantsPath(machine), toUser(guest))).status).toBe(404);
      await cloud.link(await newMember("Nils"), makeMachine(machine.environmentId));
      expect(await listed(guest)).not.toContain(machine.environmentId);
    });
  });

  it("M1: answers 404 for the raw endpoints that /v1/admin replaces, and keeps the others", async () => {
    const someone = await newMember("Sam");
    const target = await memberId(owner.orgId, someone);
    const organizationId = owner.orgId;
    const bodies: Record<string, object> = {
      "update-member-role": { memberId: target, role: "admin", organizationId },
      "remove-member": { memberIdOrEmail: target, organizationId },
      delete: { organizationId },
      leave: { organizationId },
    };
    const members = `select * from member where organization_id = '${organizationId}' order by id`;
    const before = await rows(members);
    for (const [name, body] of Object.entries(bodies)) {
      for (const path of [
        `/api/auth/organization/${name}`,
        `/api/auth/organization/${name}/`,
        `/api/auth/organization/${name}?x=1`,
        `/api/auth//organization/${name}`,
        `/api/auth/organization//${name}`,
        `/api/auth/x/../organization/${name}`,
        `/api/auth/organization/%${name.charCodeAt(0).toString(16)}${name.slice(1)}`,
        `/api/auth/organization%2F${name}`,
        `/api/auth/ORGANIZATION/${name}`,
      ]) {
        for (const by of [owner, someone]) {
          expect((await by.auth("POST", path, body)).status, path).toBe(404);
        }
      }
    }
    expect(await rows(members)).toEqual(before);

    // What the web and mobile apps call.
    const query = `organizationId=${organizationId}`;
    for (const path of ["list", `get-full-organization?${query}`, `list-members?${query}`]) {
      expect((await someone.auth("GET", `/api/auth/organization/${path}`)).status, path).toBe(200);
    }
    await activate(someone, someone.orgId);
    await activate(someone, organizationId);
  });

  describe("M2: an invitation ends with its sender's authority", () => {
    const instanceRole = async (who: CloudUser, role: string) =>
      (await root.api("PATCH", `/v1/admin/users/${who.id}/role`, { role })).status;

    it("when a superadmin is banned or demoted", async () => {
      for (const [name, end, restore] of [
        ["Dora", (who: CloudUser) => onUser("ban", who), (who: CloudUser) => onUser("unban", who)],
        ["Dino", (who: CloudUser) => instanceRole(who, "user"), undefined],
      ] as const) {
        const deputy = await cloud.signUp(name);
        expect(await instanceRole(deputy, "superadmin")).toBe(204);
        const invitee = await cloud.signUp(`${name}-invitee`);
        const id = await invite(deputy, invitee.email, "owner");
        expect(await preview(id)).toBe(200);
        expect(await end(deputy)).toBe(204);
        expect(await statusOf(id)).toBe("canceled");
        expect(await preview(id)).toBe(404);
        expect(await accept(invitee, id)).toBe(400);
        // It does not come back with them.
        if (restore) expect(await restore(deputy)).toBe(204);
        expect(await accept(invitee, id)).toBe(400);
      }
    });
    it("when an org's admin is demoted or removed", async () => {
      const invitee = await cloud.signUp("Ingrid");
      for (const [name, end] of [
        ["Ada", (who: CloudUser) => setRole(owner, owner.orgId, who, "member")],
        ["Abe", (who: CloudUser) => remove(owner, owner.orgId, who)],
      ] as const) {
        const inviter = await newMember(name, "admin");
        const id = await invite(inviter, invitee.email);
        expect(await end(inviter)).toBe(204);
        expect(await statusOf(id)).toBe("canceled");
        expect(await accept(invitee, id)).toBe(400);
      }
    });

    it("for owners alone, when an owner becomes an admin", async () => {
      const inviter = await newMember("Otto", "owner");
      const toOwner = await invite(inviter, "next-owner@example.com", "owner");
      const toMember = await invite(inviter, "next-member@example.com");
      expect(await setRole(owner, owner.orgId, inviter, "admin")).toBe(204);
      expect([await statusOf(toOwner), await statusOf(toMember)]).toEqual(["canceled", "pending"]);
    });

    it("even if nothing canceled it", async () => {
      const inviter = await newMember("Amos", "admin");
      const invitee = await cloud.signUp("Isak");
      const id = await invite(inviter, invitee.email);
      const membership = `where user_id = '${inviter.id}' and organization_id = '${owner.orgId}'`;
      for (const [change, undo] of [
        [
          `update member set role = 'member' ${membership}`,
          `update member set role = 'admin' ${membership}`,
        ],
        [
          `update "user" set banned = true where id = '${inviter.id}'`,
          `update "user" set banned = false where id = '${inviter.id}'`,
        ],
      ] as const) {
        await cloud.db.execute(change);
        expect(await preview(id)).toBe(404);
        expect(await accept(invitee, id)).toBe(400);
        await cloud.db.execute(undo);
      }
      expect(await accept(invitee, id)).toBe(200);
    });
  });

  it("M3: revoking sessions ends CLI tokens and API keys too, for good", async () => {
    const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
    const cli = cloud.client({ "content-type": "application/x-www-form-urlencoded" });
    const client_id = "cabricode-cli";
    const startDevice = async (who: CloudUser) => {
      const started = await done(
        cli("POST", "/api/auth/device/code", form({ client_id, scope: "openid offline_access" })),
      );
      const { device_code, user_code: userCode } = started.json;
      await done(who.auth("GET", `/api/auth/device?user_code=${userCode}`));
      await done(who.auth("POST", "/api/auth/device/approve", { userCode }));
      return device_code as string;
    };
    const redeem = (device_code: string) =>
      cli(
        "POST",
        "/api/auth/oauth2/token",
        form({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code,
          client_id,
        }),
      );
    const refresh = (refresh_token: string) =>
      cli(
        "POST",
        "/api/auth/oauth2/token",
        form({ grant_type: "refresh_token", refresh_token, client_id }),
      );
    const withToken = async (token: string) =>
      (
        await cloud.client({ authorization: `Bearer ${token}` })(
          "POST",
          "/v1/client/environment-link-challenges",
          {
            notificationsEnabled: false,
            liveActivitiesEnabled: false,
            managedTunnelsEnabled: true,
          },
        )
      ).status;
    const withKey = async (key: string) =>
      (await cloud.client({ authorization: `Bearer ${key}` })("GET", "/v1/orgs")).status;

    for (const action of ["revoke-sessions", "ban"] as const) {
      const target = await cloud.signUp(`Cleo-${action}`);
      const bystander = await cloud.signUp(`Bea-${action}`);
      const created = { name: "ci" };
      const { key } = (await done(target.auth("POST", "/api/auth/api-key/create", created))).json;
      const { key: otherKey } = (
        await done(bystander.auth("POST", "/api/auth/api-key/create", created))
      ).json;
      const tokens = (await done(redeem(await startDevice(target)))).json;
      const approved = await startDevice(target);
      expect(await withToken(tokens.access_token)).toBe(200);
      expect(await withKey(key)).toBe(200);

      expect(await onUser(action, target)).toBe(204);
      if (action === "ban") expect(await onUser("unban", target)).toBe(204);
      expect((await target.api("GET", "/v1/orgs")).status).toBe(401);
      expect(await withToken(tokens.access_token)).toBe(401);
      expect(await withKey(key)).toBe(401);
      expect((await refresh(tokens.refresh_token)).status).toBe(400);
      expect((await redeem(approved)).status).toBe(400);
      expect(await withKey(otherKey)).toBe(200);
      expect((await signIn(target.email)).status).toBe(200);
    }
  });

  it("L2: counts no banned owner as the one who stays", async () => {
    const nia = await cloud.signUp("Nia");
    const ned = await cloud.signUp("Ned");
    await cloud.join(nia, ned, "owner");
    expect(await onUser("ban", ned)).toBe(204);
    for (const by of [nia, root]) {
      expect(await setRole(by, nia.orgId, nia, "admin")).toBe(409);
      expect(await remove(by, nia.orgId, nia)).toBe(409);
    }
    expect(await onUser("unban", ned)).toBe(204);
    expect(await setRole(nia, nia.orgId, nia, "admin")).toBe(204);
  });

  it("L4: links a removed member's machine to another org they are in, and never to a new one", async () => {
    const mover = await newMember("Moe");
    // The org they leave is the only one they are in.
    await cloud.db.execute(
      `delete from member where user_id = '${mover.id}' and organization_id = '${mover.orgId}'`,
    );
    const machine = makeMachine();
    await cloud.link(mover, machine);
    expect(await remove(owner, owner.orgId, mover)).toBe(204);
    const linkedIn = async () =>
      (
        await rows(`select org_id from cabricode_environment_links
                    where owner_user_id = '${mover.id}' and revoked_at is null`)
      ).map(({ org_id: orgId }) => orgId as string);
    expect(await linkedIn()).toEqual([owner.orgId]);
    const logged = (await audit(owner, `actorUserId=${mover.id}`)).length;
    await expect(cloud.link(mover, machine)).rejects.toThrow("Linking failed");
    expect(await rows(`select id from member where user_id = '${mover.id}'`)).toEqual([]);
    const next = await cloud.signUp("Newt");
    await cloud.join(next, mover, "member");
    await cloud.link(mover, machine);
    expect(await linkedIn()).toEqual([next.orgId]);
    // The org they left learns that its grantees lost the machine, and nothing about the new link.
    const [ended, ...before] = await audit(owner, `actorUserId=${mover.id}`);
    expect(before).toHaveLength(logged);
    expect(ended).toMatchObject({
      action: "environment.sessions_revoked",
      targetId: machine.environmentId,
      metadata: { actorUserId: null, revoked: 0, delivered: false },
    });
  });

  it("L5: lists no expired invitation as pending", async () => {
    const id = await invite(owner, "late@example.com");
    expect(await listInvitations(owner)).toContain(id);
    await cloud.db.execute(
      `update invitation set expires_at = now() - interval '1 second' where id = '${id}'`,
    );
    expect(await listInvitations(owner)).not.toContain(id);
  });

  it("L8: ends a banned user's open issue stream at once, and nobody else's", AT_ONCE, async () => {
    const listen = async (who: CloudUser) => {
      const { request, response } = cloud.open("GET", `/v1/orgs/${owner.orgId}/issues/stream`, {
        headers: { authorization: `Bearer ${who.jwt}` },
      });
      request.end();
      const events = await response;
      expect(events.statusCode).toBe(200);
      let ended = false;
      const end = new Promise<void>((resolve) => {
        events.on("end", () => {
          ended = true;
          resolve();
        });
      });
      // The first event says that it listens for changes.
      await new Promise((resolve) => events.once("data", resolve));
      return { end, hasEnded: () => ended, stop: () => request.destroy() };
    };
    const target = await newMember("Stig");
    const [theirs, ours] = [await listen(target), await listen(owner)];
    expect(await onUser("ban", target)).toBe(204);
    await theirs.end;
    expect(ours.hasEnded()).toBe(false);
    ours.stop();
  });
});
