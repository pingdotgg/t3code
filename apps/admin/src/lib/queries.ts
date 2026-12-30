import type {
  CabriCodeAdminEnvironmentQuery,
  CabriCodeAdminSandboxQuery,
  CabriCodeAnalyticsQuery,
  CabriCodeAnalyticsSeatsQuery,
  CabriCodeAuditLogQuery,
} from "@t3tools/contracts/cabricodeAdmin";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CabriCodeIssueScopeKey, CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import {
  infiniteQueryOptions,
  keepPreviousData,
  MutationCache,
  QueryClient,
  queryOptions,
} from "@tanstack/react-query";

import { callAdmin, callSignInAdmin, listSignInProviders } from "./adminApi";

const PAGE_SIZE = 50;
/** Tunnels come and go without anyone touching the dashboard. */
const LIVE_REFRESH_MS = 30_000;
/** For what is under way: a delivery that is due, or a sandbox that starts or stops. */
const PENDING_REFRESH_MS = 5_000;

export const makeQueryClient = () => {
  const queryClient: QueryClient = new QueryClient({
    // A refusal is an answer, so only the reader asks again.
    defaultOptions: { queries: { retry: false } },
    mutationCache: new MutationCache({
      // Every change moves counts and the audit log, and a refused one often means a stale page.
      onSettled: () => queryClient.invalidateQueries(),
    }),
  });
  return queryClient;
};

export const overviewQuery = (orgId?: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["overview", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.overview.get({ query: { orgId } }), signal),
    refetchInterval: LIVE_REFRESH_MS,
  });

export const analyticsQuery = (query: CabriCodeAnalyticsQuery) =>
  queryOptions({
    queryKey: ["analytics", query],
    queryFn: ({ signal }) => callAdmin((client) => client.analytics.summary({ query }), signal),
    placeholderData: keepPreviousData,
  });

export const budgetsQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["budgets", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.budgetsAdmin.list({ params: { orgId } }), signal),
    // Most used up first.
    select: ({ budgets }) => budgets.toSorted((a, b) => b.percentUsed - a.percentUsed),
  });

export const seatsQuery = (filters: Omit<CabriCodeAnalyticsSeatsQuery, "limit" | "cursor">) =>
  infiniteQueryOptions({
    queryKey: ["analytics-seats", filters],
    queryFn: ({ signal, pageParam }) =>
      callAdmin(
        (client) =>
          client.analytics.seats({ query: { ...filters, limit: PAGE_SIZE, cursor: pageParam } }),
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    placeholderData: keepPreviousData,
  });

export const orgsQuery = queryOptions({
  queryKey: ["orgs"],
  queryFn: ({ signal }) => callAdmin((client) => client.organizations.list(), signal),
  select: ({ orgs }) => orgs,
});

export const orgSettingsQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["org-settings", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.organizations.getSettings({ params: { orgId } }), signal),
  });

export const membersQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["members", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.organizations.listMembers({ params: { orgId } }), signal),
    select: ({ members }) => members,
  });

export const teamsQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["teams", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.teams.list({ params: { orgId } }), signal),
    select: ({ teams }) => teams,
  });

export const teamMembersQuery = (params: {
  readonly orgId: CabriCodeOrgId;
  readonly teamId: string;
}) =>
  queryOptions({
    queryKey: ["team-members", params],
    queryFn: ({ signal }) => callAdmin((client) => client.teams.listMembers({ params }), signal),
    select: ({ members }) => members,
  });

export const invitationsQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["invitations", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.organizations.listInvitations({ params: { orgId } }), signal),
    select: ({ invitations }) => invitations,
  });

export const signInProvidersQuery = queryOptions({
  queryKey: ["sign-in-providers"],
  queryFn: ({ signal }) => listSignInProviders(signal),
});

export const ssoProvidersQuery = queryOptions({
  queryKey: ["sso-providers"],
  queryFn: ({ signal }) => callAdmin((client) => client.ssoProviders.list(), signal),
  select: ({ providers }) => providers,
});

export const samlProvidersQuery = queryOptions({
  queryKey: ["saml-providers"],
  queryFn: ({ signal }) => callSignInAdmin((client) => client.samlAdmin.list(), signal),
  select: ({ providers }) => providers,
});

export const issueScopesQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["issue-scopes", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.issueConfig.listScopes({ params: { orgId } }), signal),
    select: ({ scopes }) => scopes,
  });

/** One issue scope, as the API's paths name it. */
export interface ScopeParams {
  readonly orgId: CabriCodeOrgId;
  readonly scopeKey: CabriCodeIssueScopeKey;
}

export const issueScopeQuery = (params: ScopeParams) =>
  queryOptions({
    queryKey: ["issue-scope", params],
    queryFn: ({ signal }) => callAdmin((client) => client.issueConfig.getScope({ params }), signal),
  });

export const dispatchRulesQuery = ({ orgId, scopeKey }: ScopeParams) =>
  queryOptions({
    queryKey: ["dispatch-rules", orgId, scopeKey],
    queryFn: ({ signal }) =>
      callAdmin(
        (client) => client.issueDispatchAdmin.listRules({ params: { orgId }, query: { scopeKey } }),
        signal,
      ),
    select: ({ rules }) => rules,
  });

export const chatOpsEndpointsQuery = ({ orgId, scopeKey }: ScopeParams) =>
  queryOptions({
    queryKey: ["chatops-endpoints", orgId, scopeKey],
    queryFn: ({ signal }) =>
      callAdmin(
        (client) =>
          client.issueDispatchAdmin.listEndpoints({ params: { orgId }, query: { scopeKey } }),
        signal,
      ),
    select: ({ endpoints }) => endpoints,
  });

export const dispatchesQuery = ({ orgId, scopeKey }: ScopeParams) =>
  infiniteQueryOptions({
    queryKey: ["dispatches", orgId, scopeKey],
    queryFn: ({ signal, pageParam }) =>
      callAdmin(
        (client) =>
          client.issueDispatchAdmin.listDispatches({
            params: { orgId },
            query: { scopeKey, limit: PAGE_SIZE, cursor: pageParam },
          }),
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    // Issues queue them, and machines take them, without anyone touching the dashboard.
    refetchInterval: LIVE_REFRESH_MS,
  });

export const orgPolicyQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["org-policy", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.orgPolicy.get({ params: { orgId } }), signal),
  });

export const orgPolicyBootstrapQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["org-policy-bootstrap", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.orgPolicy.bootstrap({ params: { orgId } }), signal),
  });

export const mcpCatalogQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["mcp-catalog", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.mcpCatalog.get({ params: { orgId } }), signal),
  });

export const orgThemesQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["org-themes", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.orgThemesAdmin.get({ params: { orgId } }), signal),
  });

export const orgSkillsQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["org-skills", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.orgSkillsAdmin.list({ params: { orgId }, query: {} }), signal),
    select: ({ skills }) => skills,
  });

export const sandboxTemplatesQuery = (orgId: CabriCodeOrgId) =>
  queryOptions({
    queryKey: ["sandbox-templates", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.sandboxesAdmin.listTemplates({ params: { orgId } }), signal),
    select: ({ templates }) => templates,
  });

export const sandboxesQuery = (query: Pick<CabriCodeAdminSandboxQuery, "orgId" | "status">) =>
  infiniteQueryOptions({
    queryKey: ["sandboxes", query],
    queryFn: ({ signal, pageParam }) =>
      callAdmin(
        (client) =>
          client.sandboxesAdmin.list({ query: { ...query, limit: PAGE_SIZE, cursor: pageParam } }),
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    refetchInterval: ({ state }) =>
      state.data?.pages.some(({ items }) =>
        items.some(({ status }) => status === "provisioning" || status === "stopping"),
      )
        ? PENDING_REFRESH_MS
        : LIVE_REFRESH_MS,
  });

export const environmentsQuery = (query: CabriCodeAdminEnvironmentQuery) =>
  queryOptions({
    queryKey: ["environments", query],
    queryFn: ({ signal }) => callAdmin((client) => client.environments.list({ query }), signal),
    select: ({ environments }) => environments,
    refetchInterval: LIVE_REFRESH_MS,
  });

export const grantsQuery = (orgId: CabriCodeOrgId, environmentId: EnvironmentId) =>
  queryOptions({
    queryKey: ["grants", orgId, environmentId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.grants.list({ params: { orgId, environmentId } }), signal),
    select: ({ grants }) => grants,
  });

export const usersQuery = (query: string | undefined) =>
  infiniteQueryOptions({
    queryKey: ["users", query],
    queryFn: ({ signal, pageParam }) =>
      callAdmin(
        (client) => client.users.list({ query: { query, limit: PAGE_SIZE, cursor: pageParam } }),
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
  });

export const sharedThreadsQuery = (orgId: CabriCodeOrgId | undefined) =>
  infiniteQueryOptions({
    queryKey: ["shared-threads", orgId],
    queryFn: ({ signal, pageParam }) =>
      callAdmin(
        (client) =>
          client.sharedThreadSnapshots.list({
            query: { orgId, limit: PAGE_SIZE, cursor: pageParam },
          }),
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
  });

export const auditLogsQuery = (filters: Omit<CabriCodeAuditLogQuery, "limit" | "cursor">) =>
  infiniteQueryOptions({
    queryKey: ["audit-logs", filters],
    queryFn: ({ signal, pageParam }) =>
      callAdmin(
        (client) =>
          client.auditLogs.list({ query: { ...filters, limit: PAGE_SIZE, cursor: pageParam } }),
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
  });

export const webhooksQuery = (orgId: CabriCodeOrgId | undefined) =>
  queryOptions({
    queryKey: ["webhooks", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.webhooks.list({ query: { orgId } }), signal),
    select: ({ webhooks }) => webhooks,
  });

export const webhookDeliveriesQuery = (webhookId: string) =>
  infiniteQueryOptions({
    queryKey: ["webhook-deliveries", webhookId],
    queryFn: ({ signal, pageParam }) =>
      callAdmin(
        (client) =>
          client.webhooks.listDeliveries({
            params: { webhookId },
            query: { limit: PAGE_SIZE, cursor: pageParam },
          }),
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    refetchInterval: ({ state }) =>
      state.data?.pages.some(({ items }) => items.some(({ status }) => status === "pending"))
        ? PENDING_REFRESH_MS
        : false,
  });

export const mintKeysQuery = queryOptions({
  queryKey: ["mint-keys"],
  queryFn: ({ signal }) => callAdmin((client) => client.instanceKeysAdmin.listMintKeys(), signal),
  select: ({ keys }) => keys,
});

export const adminTokensQuery = (orgId: CabriCodeOrgId | undefined) =>
  queryOptions({
    queryKey: ["admin-tokens", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.adminTokens.list({ query: { orgId } }), signal),
    select: ({ tokens }) => tokens,
  });

export const scimTokensQuery = (orgId: CabriCodeOrgId | undefined) =>
  queryOptions({
    queryKey: ["scim-tokens", orgId],
    queryFn: ({ signal }) =>
      callAdmin((client) => client.scimTokens.list({ query: { orgId } }), signal),
  });
