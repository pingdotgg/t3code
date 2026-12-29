import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeAdminOrg } from "@t3tools/contracts/cabricodeAdmin";
import { useQuery } from "@tanstack/react-query";

import { OrgSelect } from "../components/OrgSelect";
import { Page } from "../components/Page";
import { McpCatalog } from "../components/policies/McpCatalog";
import { PolicyEditor } from "../components/policies/PolicyEditor";
import { PolicyKeys } from "../components/policies/PolicyKeys";
import { QueryState } from "../components/QueryState";
import { Alert } from "../components/ui/alert";
import { Tab, TabList } from "../components/ui/tabs";
import { useOrgFilter } from "../lib/admin";
import { orgPolicyQuery, orgsQuery } from "../lib/queries";

function OrgPolicy({ org }: { readonly org: CabriCodeAdminOrg }) {
  const state = useQuery(orgPolicyQuery(org.id));
  const readOnly = org.suspendedAt !== null;
  return (
    <>
      {readOnly && (
        <Alert role="note" tone="warning">
          This organization is suspended, so its policy is read-only and its URL does not answer.
          Machines go on with the last policy they saved.
        </Alert>
      )}
      <QueryState query={state}>
        {(current) => (
          <Tabs.Root defaultValue="rules">
            <TabList>
              <Tab value="rules">Policy rules</Tab>
              <Tab value="mcp">MCP catalog</Tab>
              <Tab value="keys">Signing keys &amp; MDM deploy</Tab>
            </TabList>
            {/* Mounted throughout, so that a look at the keys does not lose unpublished rules. */}
            <Tabs.Panel value="rules" keepMounted>
              <PolicyEditor org={org} policy={current.policy} readOnly={readOnly} />
            </Tabs.Panel>
            <Tabs.Panel value="mcp">
              <McpCatalog orgId={org.id} readOnly={readOnly} />
            </Tabs.Panel>
            <Tabs.Panel value="keys">
              <PolicyKeys orgId={org.id} state={current} readOnly={readOnly} />
            </Tabs.Panel>
          </Tabs.Root>
        )}
      </QueryState>
    </>
  );
}

export function PoliciesPage() {
  const [filter] = useOrgFilter();
  const orgs = useQuery(orgsQuery);
  return (
    <Page
      title="Policies"
      description="The rules CabriCode follows on an organization's machines, whoever uses them."
    >
      <QueryState query={orgs}>
        {(rows) => {
          // Someone who manages a single organization has nothing to choose.
          const org = filter
            ? rows.find(({ id }) => id === filter)
            : rows.length === 1
              ? rows[0]
              : undefined;
          return org ? (
            <OrgPolicy key={org.id} org={org} />
          ) : (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-3 py-10">
              <p className="text-muted-foreground">Select an organization to manage its policy.</p>
              <OrgSelect />
            </div>
          );
        }}
      </QueryState>
    </Page>
  );
}
