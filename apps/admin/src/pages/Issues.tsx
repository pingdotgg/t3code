import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeAdminIssueScope } from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { AutomationPanel } from "../components/issues/AutomationPanel";
import { LabelsPanel } from "../components/issues/LabelsPanel";
import { CreateScope, ScopeActions, ScopeList } from "../components/issues/ScopeList";
import { TemplatesPanel } from "../components/issues/TemplatesPanel";
import { WorkflowEditor } from "../components/issues/WorkflowEditor";
import { OrgSelect } from "../components/OrgSelect";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { Alert } from "../components/ui/alert";
import { Tab, TabList } from "../components/ui/tabs";
import { useOrgFilter } from "../lib/admin";
import { issueScopeQuery, issueScopesQuery, orgsQuery } from "../lib/queries";

const route = getRouteApi("/issues");

function ScopeDetail({
  orgId,
  scope,
}: {
  readonly orgId: CabriCodeOrgId;
  readonly scope: CabriCodeAdminIssueScope;
}) {
  const params = { orgId, scopeKey: scope.key };
  const detail = useQuery(issueScopeQuery(params));
  const readOnly = scope.archivedAt !== null;
  return (
    <section aria-label={scope.name} className="flex min-w-0 flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold wrap-break-word">{scope.name}</h2>
          <p className="font-mono text-xs text-muted-foreground">{scope.key}</p>
        </div>
        <ScopeActions params={params} scope={scope} />
      </div>
      {readOnly && (
        <Alert role="note">
          This scope is archived, so it is read-only. Unarchive it to change it.
        </Alert>
      )}
      <QueryState query={detail}>
        {({ states, labels, templates }) => (
          <Tabs.Root defaultValue="workflow">
            <TabList>
              <Tab value="workflow">Workflow</Tab>
              <Tab value="labels">Labels</Tab>
              <Tab value="templates">Templates</Tab>
              <Tab value="automation">Automation</Tab>
            </TabList>
            {/* Mounted throughout, so that a look at the labels does not lose unsaved states. */}
            <Tabs.Panel value="workflow" keepMounted>
              <WorkflowEditor params={params} states={states} readOnly={readOnly} />
            </Tabs.Panel>
            <Tabs.Panel value="labels">
              <LabelsPanel params={params} labels={labels} readOnly={readOnly} />
            </Tabs.Panel>
            <Tabs.Panel value="templates">
              <TemplatesPanel
                params={params}
                templates={templates}
                labels={labels}
                readOnly={readOnly}
              />
            </Tabs.Panel>
            <Tabs.Panel value="automation">
              <AutomationPanel params={params} labels={labels} readOnly={readOnly} />
            </Tabs.Panel>
          </Tabs.Root>
        )}
      </QueryState>
    </section>
  );
}

function Scopes({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const { scope: scopeKey } = route.useSearch();
  const scopes = useQuery(issueScopesQuery(orgId));
  const selected = scopes.data?.find(({ key }) => key === scopeKey);
  return (
    <QueryState query={scopes}>
      {(rows) => (
        <div className="grid items-start gap-6 xl:grid-cols-[20rem_minmax(0,1fr)]">
          <ScopeList scopes={rows} />
          {selected ? (
            <ScopeDetail key={selected.id} orgId={orgId} scope={selected} />
          ) : (
            <p className="rounded-xl border border-dashed px-3 py-10 text-center text-muted-foreground">
              Pick a scope to manage its workflow, labels, templates and automation.
            </p>
          )}
        </div>
      )}
    </QueryState>
  );
}

export function IssuesPage() {
  const [filter] = useOrgFilter();
  const orgs = useQuery(orgsQuery);
  // Someone who manages a single organization has nothing to choose.
  const orgId = filter ?? (orgs.data?.length === 1 ? orgs.data[0]?.id : undefined);
  return (
    <Page
      title="Issues"
      description="The issue scopes of an organization, and how each one is set up."
      actions={orgId !== undefined && <CreateScope orgId={orgId} />}
    >
      {orgId === undefined ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-3 py-10">
          <p className="text-muted-foreground">Select an organization to manage its issues.</p>
          <OrgSelect />
        </div>
      ) : (
        <Scopes key={orgId} orgId={orgId} />
      )}
    </Page>
  );
}
