import { Tabs } from "@base-ui/react/tabs";

import { ComplianceTokens } from "../components/integrations/ComplianceTokens";
import { MintKeys } from "../components/integrations/MintKeys";
import { Webhooks } from "../components/integrations/Webhooks";
import { Page } from "../components/Page";
import { Tab, TabList } from "../components/ui/tabs";
import { useAdmin } from "../lib/admin";

export function IntegrationsPage() {
  const { isSuperadmin } = useAdmin();
  return (
    <Page
      title="Integrations"
      description="Send audit events to your own tools, or let those read them."
    >
      <Tabs.Root defaultValue="webhooks">
        <TabList>
          <Tab value="webhooks">Webhooks</Tab>
          <Tab value="tokens">Compliance tokens</Tab>
          {isSuperadmin && <Tab value="mint-keys">Mint keys</Tab>}
        </TabList>
        {/* Mounted throughout, so that a look at the other tab does not lose a new secret. */}
        <Tabs.Panel value="webhooks" keepMounted>
          <Webhooks />
        </Tabs.Panel>
        <Tabs.Panel value="tokens" keepMounted>
          <ComplianceTokens />
        </Tabs.Panel>
        {isSuperadmin && (
          <Tabs.Panel value="mint-keys">
            <MintKeys />
          </Tabs.Panel>
        )}
      </Tabs.Root>
    </Page>
  );
}
