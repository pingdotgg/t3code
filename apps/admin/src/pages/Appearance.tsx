import { Tabs } from "@base-ui/react/tabs";
import type { CabriCodeAdminOrg } from "@t3tools/contracts/cabricodeAdmin";
import { useQuery } from "@tanstack/react-query";

import { CustomThemes } from "../components/appearance/CustomThemes";
import { ModelCuration } from "../components/appearance/ModelCuration";
import { ThemeDefaults } from "../components/appearance/ThemeDefaults";
import { OrgSelect } from "../components/OrgSelect";
import { Page } from "../components/Page";
import { QueryState } from "../components/QueryState";
import { Alert } from "../components/ui/alert";
import { Tab, TabList } from "../components/ui/tabs";
import { useOrgFilter } from "../lib/admin";
import { orgsQuery, orgThemesQuery } from "../lib/queries";

function OrgAppearance({ org }: { readonly org: CabriCodeAdminOrg }) {
  const query = useQuery(orgThemesQuery(org.id));
  const readOnly = org.suspendedAt !== null;
  return (
    <>
      {readOnly && (
        <Alert role="note" tone="warning">
          This organization is suspended, so its themes and defaults are read-only.
        </Alert>
      )}
      <QueryState query={query}>
        {(state) => {
          const { recommendedModels, hiddenModels, defaultProvider, defaultModel, ...looks } =
            state.defaults;
          const models = [recommendedModels, hiddenModels, defaultProvider, defaultModel];
          return (
            <Tabs.Root defaultValue="themes">
              <TabList>
                <Tab value="themes">Themes</Tab>
                <Tab value="models">Models</Tab>
              </TabList>
              {/* Mounted throughout, so that a look at the models does not lose unsaved choices. */}
              <Tabs.Panel value="themes" keepMounted className="flex flex-col gap-6">
                <ThemeDefaults
                  // Starts from the saved defaults again once they change.
                  key={JSON.stringify(looks)}
                  orgId={org.id}
                  state={state}
                  readOnly={readOnly}
                />
                <CustomThemes orgId={org.id} state={state} readOnly={readOnly} />
              </Tabs.Panel>
              <Tabs.Panel value="models" keepMounted>
                <ModelCuration
                  key={JSON.stringify(models)}
                  orgId={org.id}
                  defaults={state.defaults}
                  readOnly={readOnly}
                />
              </Tabs.Panel>
            </Tabs.Root>
          );
        }}
      </QueryState>
    </>
  );
}

export function AppearancePage() {
  const [filter] = useOrgFilter();
  const orgs = useQuery(orgsQuery);
  return (
    <Page
      title="Appearance"
      description="The themes, layout and models an organization's members start with."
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
            <OrgAppearance key={org.id} org={org} />
          ) : (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-3 py-10">
              <p className="text-muted-foreground">
                Select an organization to manage its appearance.
              </p>
              <OrgSelect />
            </div>
          );
        }}
      </QueryState>
    </Page>
  );
}
