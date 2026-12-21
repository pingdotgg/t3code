import { Tabs } from "@base-ui/react/tabs";
import type { ControlPlaneMcpAuditListInput, EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BotIcon, BookMarkedIcon, ChartColumnIcon, HistoryIcon, InboxIcon } from "lucide-react";
import { useState } from "react";

import { controlPlaneEnvironment } from "../../state/controlPlane";
import { useEnvironmentQuery } from "../../state/query";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ControlPlaneAudit } from "./ControlPlaneAudit";
import { ControlPlaneInbox } from "./ControlPlaneInbox";
import { ControlPlaneMemory } from "./ControlPlaneMemory";
import { ControlPlaneAgents, ControlPlaneUsage } from "./ControlPlaneUsage";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useSettingsSearchTargetId,
} from "./settingsLayout";

export function ControlPlaneSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();

  return (
    <SettingsPageContainer>
      {environment?.connection.phase === "connected" ? (
        <EnvironmentControlPlaneSettings
          key={environment.environmentId}
          environmentId={environment.environmentId}
        />
      ) : (
        <SettingsSection title={gt`Agent Control Plane`}>
          <SettingsRow
            title={gt`No environment connected.`}
            description={gt`Connect an environment to review agent activity.`}
          />
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentControlPlaneSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const tabs = [
    { id: "control-inbox", label: gt`Inbox`, icon: InboxIcon },
    { id: "control-audit", label: gt`Audit log`, icon: HistoryIcon },
    { id: "control-usage", label: gt`Usage`, icon: ChartColumnIcon },
    { id: "control-agents", label: gt`Agents`, icon: BotIcon },
    { id: "control-memory", label: gt`Memory`, icon: BookMarkedIcon },
  ];
  const [activeTab, setActiveTab] = useState("control-inbox");
  const target = useSettingsSearchTargetId();
  const [seenTarget, setSeenTarget] = useState<string | null>(null);
  if (seenTarget !== target) {
    setSeenTarget(target);
    if (target === "control-continuity") setActiveTab("control-inbox");
    else if (target && tabs.some((tab) => tab.id === target)) setActiveTab(target);
  }

  // A tab loads its data when first opened, then stays mounted to keep filters and drafts.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set([activeTab]));
  if (!opened.has(activeTab)) setOpened(new Set([...opened, activeTab]));

  const [auditFilters, setAuditFilters] = useState<ControlPlaneMcpAuditListInput>({});
  const audit = useEnvironmentQuery(
    opened.has("control-audit")
      ? controlPlaneEnvironment.mcpAuditList({
          environmentId,
          input: { limit: 50, ...auditFilters },
        })
      : null,
  );

  return (
    <Tabs.Root
      value={activeTab}
      onValueChange={(value) => {
        if (typeof value === "string") setActiveTab(value);
      }}
      className="@container min-w-0 space-y-5 [&>[data-ending-style]]:hidden"
    >
      <Tabs.List
        aria-label={gt`Agent Control Plane`}
        className="hidden flex-wrap items-center gap-x-2 border-b border-border/60 @min-[32rem]:flex"
      >
        {tabs.map(({ id, label, icon: Icon }) => (
          <Tabs.Tab
            key={id}
            value={id}
            className="flex min-h-10 items-center gap-1.5 border-b-2 border-transparent px-2 text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-active:border-primary data-active:text-foreground"
          >
            <Icon aria-hidden className="hidden size-4 @min-[39rem]:block" />
            {label}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      <div className="@min-[32rem]:hidden">
        <Select
          value={activeTab}
          onValueChange={(value) => {
            if (value) setActiveTab(value);
          }}
        >
          <SelectTrigger aria-label={gt`Agent Control Plane`}>
            <SelectValue>{tabs.find((tab) => tab.id === activeTab)?.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {tabs.map(({ id, label }) => (
              <SelectItem key={id} value={id}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <Tabs.Panel keepMounted value="control-inbox">
        {opened.has("control-inbox") ? (
          <ControlPlaneInbox environmentId={environmentId} onDecision={audit.refresh} />
        ) : null}
      </Tabs.Panel>
      <Tabs.Panel keepMounted value="control-audit">
        {opened.has("control-audit") ? (
          <ControlPlaneAudit
            environmentId={environmentId}
            query={audit}
            filters={auditFilters}
            onFilter={setAuditFilters}
          />
        ) : null}
      </Tabs.Panel>
      <Tabs.Panel keepMounted value="control-usage">
        <ControlPlaneUsage environmentId={environmentId} active={activeTab === "control-usage"} />
      </Tabs.Panel>
      <Tabs.Panel value="control-agents">
        <ControlPlaneAgents environmentId={environmentId} />
      </Tabs.Panel>
      <Tabs.Panel keepMounted value="control-memory">
        {opened.has("control-memory") ? <ControlPlaneMemory environmentId={environmentId} /> : null}
      </Tabs.Panel>
    </Tabs.Root>
  );
}
