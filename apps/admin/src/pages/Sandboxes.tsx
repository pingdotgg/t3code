import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeAdminOrg } from "@t3tools/contracts/cabricodeAdmin";
import { useQuery } from "@tanstack/react-query";

import { OrgSelect } from "../components/OrgSelect";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { SandboxInstances } from "../components/sandboxes/SandboxInstances";
import { SandboxTemplates } from "../components/sandboxes/SandboxTemplates";
import { Alert } from "../components/ui/alert";
import { Tab, TabList } from "../components/ui/tabs";
import { useOrgFilter } from "../lib/admin";
import { orgsQuery } from "../lib/queries";

function OrgSandboxes({ org }: { readonly org: CabriCodeAdminOrg }) {
  const readOnly = org.suspendedAt !== null;
  return (
    <>
      {readOnly && (
        <Alert role="note" tone="warning">
          This organization is suspended, so its templates are read-only and its sandboxes are being
          stopped.
        </Alert>
      )}
      <Tabs.Root defaultValue="templates">
        <TabList>
          <Tab value="templates">Templates</Tab>
          <Tab value="instances">Active instances</Tab>
        </TabList>
        {/* Mounted throughout, so that a look at the other tab does not lose a new secret. */}
        <Tabs.Panel value="templates" keepMounted>
          <SandboxTemplates orgId={org.id} readOnly={readOnly} />
        </Tabs.Panel>
        <Tabs.Panel value="instances">
          <SandboxInstances orgId={org.id} />
        </Tabs.Panel>
      </Tabs.Root>
    </>
  );
}

export function SandboxesPage() {
  const [filter] = useOrgFilter();
  const orgs = useQuery(orgsQuery);
  return (
    <Page
      title="Sandboxes"
      description="Short-lived machines that members launch from the templates you approve."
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
            <OrgSandboxes key={org.id} org={org} />
          ) : (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-3 py-10">
              <p className="text-muted-foreground">
                Select an organization to manage its sandboxes.
              </p>
              <OrgSelect />
            </div>
          );
        }}
      </QueryState>
    </Page>
  );
}
