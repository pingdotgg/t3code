import type {
  CabriCodeAnalyticsDays,
  CabriCodeEnvironmentOwnershipMode,
  CabriCodePolicyCompliance,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeAuditLogQuery } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  retainSearchParams,
  type RouterHistory,
} from "@tanstack/react-router";

import { OWNERSHIP_MODES, POLICY_COMPLIANCE } from "./lib/access";
import { AppShell } from "./components/AppShell";
import { SessionGate } from "./components/SessionGate";
import { ANALYTICS_DAYS, AnalyticsPage } from "./pages/Analytics";
import { AppearancePage } from "./pages/Appearance";
import { AuditLogsPage } from "./pages/AuditLogs";
import { EnvironmentsPage } from "./pages/Environments";
import { IntegrationsPage } from "./pages/Integrations";
import { IssuesPage } from "./pages/Issues";
import { OrganizationsPage } from "./pages/Organizations";
import { OverviewPage } from "./pages/Overview";
import { PoliciesPage } from "./pages/Policies";
import { SandboxesPage } from "./pages/Sandboxes";
import { SharedThreadsPage } from "./pages/SharedThreads";
import { SkillsPage } from "./pages/Skills";
import { SsoProvidersPage } from "./pages/SsoProviders";
import { UsersPage } from "./pages/Users";

/** Anyone can edit a URL: what is not a filled-in string is no filter. */
const text = (value: unknown) =>
  (typeof value === "string" || typeof value === "number") && String(value).trim() !== ""
    ? String(value).trim()
    : undefined;

interface OrgSearch {
  readonly org?: CabriCodeOrgId | undefined;
}

const rootRoute = createRootRoute({
  validateSearch: (search): OrgSearch => {
    const org = text(search.org);
    // An `org` that is present but undefined would count as cleared, and not be retained.
    return org === undefined ? {} : { org: CabriCodeOrgId.make(org) };
  },
  search: { middlewares: [retainSearchParams<OrgSearch>(["org"])] },
  component: () => (
    <SessionGate>
      <AppShell>
        <Outlet />
      </AppShell>
    </SessionGate>
  ),
  notFoundComponent: () => (
    <p className="py-8 text-center text-muted-foreground">
      There is no page here. <Link to="/">Go to the overview.</Link>
    </p>
  ),
});

const overviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: OverviewPage,
});
const analyticsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/analytics",
  validateSearch: (
    search,
  ): { days?: CabriCodeAnalyticsDays | undefined; query?: string | undefined } => ({
    days: ANALYTICS_DAYS.find((days) => days === search.days),
    query: text(search.query),
  }),
  component: AnalyticsPage,
});
const organizationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/organizations",
  component: OrganizationsPage,
});
const environmentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/environments",
  validateSearch: (
    search,
  ): {
    revoked?: true | undefined;
    policy?: CabriCodePolicyCompliance | undefined;
    ownership?: CabriCodeEnvironmentOwnershipMode | undefined;
  } => ({
    revoked: search.revoked === true || undefined,
    policy: POLICY_COMPLIANCE.find(({ value }) => value === search.policy)?.value,
    ownership: OWNERSHIP_MODES.find(({ value }) => value === search.ownership)?.value,
  }),
  component: EnvironmentsPage,
});
const sharedThreadsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/shared-threads",
  component: SharedThreadsPage,
});
const issuesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/issues",
  validateSearch: (search): { scope?: string | undefined } => ({ scope: text(search.scope) }),
  component: IssuesPage,
});
const policiesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/policies",
  component: PoliciesPage,
});
const appearanceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/appearance",
  component: AppearancePage,
});

const skillsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/skills",
  component: SkillsPage,
});

const sandboxesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sandboxes",
  component: SandboxesPage,
});
const usersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/users",
  validateSearch: (search): { query?: string | undefined } => ({ query: text(search.query) }),
  component: UsersPage,
});
const ssoRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sso",
  component: SsoProvidersPage,
});
const auditLogsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/audit-logs",
  validateSearch: (
    search,
  ): Pick<CabriCodeAuditLogQuery, "action" | "targetType" | "actorUserId" | "since" | "until"> => ({
    action: text(search.action),
    targetType: text(search.targetType),
    actorUserId: text(search.actorUserId),
    since: text(search.since),
    until: text(search.until),
  }),
  component: AuditLogsPage,
});
const integrationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/integrations",
  component: IntegrationsPage,
});
const routeTree = rootRoute.addChildren([
  overviewRoute,
  analyticsRoute,
  organizationsRoute,
  environmentsRoute,
  sharedThreadsRoute,
  issuesRoute,
  policiesRoute,
  appearanceRoute,
  skillsRoute,
  sandboxesRoute,
  usersRoute,
  ssoRoute,
  auditLogsRoute,
  integrationsRoute,
]);

export const makeRouter = (options: { readonly history?: RouterHistory } = {}) =>
  createRouter({ routeTree, ...options });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}
