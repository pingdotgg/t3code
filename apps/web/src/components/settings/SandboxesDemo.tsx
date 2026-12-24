import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ServerSandboxInventory } from "@t3tools/contracts/server";
import { BoxIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT, Var } from "gt-react";

import { Alert, AlertTitle } from "../ui/alert";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { EnvironmentRow } from "./EnvironmentRow";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import {
  SandboxEnvironmentPanel,
  SandboxSummary,
  type SandboxInventoryView,
} from "./SandboxesSettings";

export type SandboxDemoScenario =
  | "ready"
  | "creating"
  | "expired"
  | "stopping"
  | "empty"
  | "configuration-error"
  | "permission-denied"
  | "offline";

function sampleInventory(scenario: SandboxDemoScenario): ServerSandboxInventory {
  const empty = scenario === "empty";
  return {
    configured: !empty,
    configurationStatus:
      scenario === "configuration-error" ? "error" : empty ? "not-configured" : "ready",
    projects:
      empty || scenario === "configuration-error"
        ? []
        : [
            {
              projectRoot: "/projects/example",
              repository: "example",
              poolRoot: "/workspace-pools/example",
              slotCount: 4,
              execution: "darwin_vm",
              profile: "sample-darwin",
              providerInstanceId: null,
            },
          ],
    workspaces: empty
      ? []
      : [
          {
            threadId: ThreadId.make("sample-thread"),
            projectRoot: "/projects/example",
            repository: "example",
            branch: "feature/example",
            path: "/workspace-pools/example/slots/1",
            execution: "darwin_vm",
            guestState:
              scenario === "creating" ? "creating" : scenario === "stopping" ? "stopping" : "ready",
            leaseId: null,
            deadlineMs: scenario === "expired" ? 1796400000000 : 1922788800000,
            expired: scenario === "expired",
          },
        ],
  };
}

export default function SandboxesDemo({
  initialScenario,
}: {
  initialScenario: SandboxDemoScenario;
}) {
  const gt = useGT();
  const [scenario, setScenario] = useState(initialScenario);
  const [refreshes, setRefreshes] = useState(0);
  const environment = { environmentId: EnvironmentId.make("sample-host"), label: gt`Sample host` };
  const inventory = sampleInventory(scenario);
  const query = {
    data: inventory,
    error: null,
    isPending: false,
    connected: scenario !== "offline",
    supported: true,
    canRead: scenario !== "permission-denied",
    denied: scenario === "permission-denied",
    refresh: () => setRefreshes((count) => count + 1),
  } satisfies SandboxInventoryView;
  const scenarios = {
    ready: gt`Ready`,
    creating: gt`Creating`,
    expired: gt`Lease expired`,
    stopping: gt`Stopping`,
    empty: gt`Empty`,
    "configuration-error": gt`Configuration needs attention`,
    "permission-denied": gt`Permission required`,
    offline: gt`Environment offline`,
  };
  return (
    <SettingsPageContainer>
      <Alert variant="warning" role="status">
        <BoxIcon className="size-4" aria-hidden />
        <AlertTitle>
          <T>Sample data. This preview does not start a sandbox.</T>
        </AlertTitle>
      </Alert>
      <SettingsSection title={gt`Sample state`}>
        <SettingsRow
          title={gt`Sample state`}
          control={
            <Select
              value={scenario}
              onValueChange={(value) => {
                if (value !== null && value in scenarios) {
                  setScenario(value as SandboxDemoScenario);
                  setRefreshes(0);
                }
              }}
            >
              <SelectTrigger aria-label={gt`Sample state`}>
                <SelectValue>{scenarios[scenario]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {Object.entries(scenarios).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
        <p className="px-4 pb-3 text-xs text-muted-foreground" aria-live="polite">
          <T>
            Sample refreshes: <Var>{refreshes}</Var>
          </T>
        </p>
      </SettingsSection>
      <SettingsSection title={gt`Environments preview`}>
        <EnvironmentRow
          kind="desktop"
          label={environment.label}
          subtitle={query.connected ? gt`Connected` : gt`Offline`}
          below={
            query.connected && query.canRead ? (
              <SandboxSummary
                environmentId={environment.environmentId}
                data={inventory}
                error={null}
                sample
              />
            ) : null
          }
        />
      </SettingsSection>
      <SandboxEnvironmentPanel environment={environment} query={query} sample />
    </SettingsPageContainer>
  );
}
