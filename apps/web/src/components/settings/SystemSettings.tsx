import { useLocation, useNavigate } from "@tanstack/react-router";
import { summarizeHostResources } from "@t3tools/client-runtime/host-storage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS,
  type SystemMonitorRefreshSeconds,
} from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { ActivityIcon, ArrowUpRightIcon, HardDriveIcon } from "lucide-react";
import { useState } from "react";

import { useSystemMonitorRefreshSeconds } from "../../hooks/useLiveHostResources";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { DiskUsageRow } from "../system/SystemMonitorPanels";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { AkCodeMigrationSection } from "./AkCodeMigrationSection";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { showSonyControls, useSearchableSetting } from "./settingsSearch";
import { EnvironmentDoctor } from "./EnvironmentDoctor";
import { ProviderLibrary } from "./ProviderLibrary";
import { SonyHomeTheater } from "./SonyHomeTheater";
import { SystemStorage } from "./SystemStorage";

function systemSection(hash: string) {
  return ["system-storage", "environment-doctor", "ai-memory", "session-import"].includes(hash)
    ? hash
    : "system-overview";
}
export function SystemSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const hash = useLocation({ select: (location) => location.hash.replace(/^#/, "") });
  const [previousHash, setPreviousHash] = useState(hash);
  const [section, setSection] = useState(systemSection(hash));
  if (hash !== previousHash) {
    setPreviousHash(hash);
    // SettingsPageContainer clears the hash once it has focused the destination.
    if (hash) setSection(systemSection(hash));
  }
  return (
    <SettingsPageContainer>
      {environment ? (
        <SystemSettingsBody
          key={environment.environmentId}
          environmentId={environment.environmentId}
          section={section}
          onSelect={setSection}
        />
      ) : (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">{gt`Connect an environment to monitor its resources.`}</p>
      )}
    </SettingsPageContainer>
  );
}

function SystemSettingsBody({
  environmentId,
  section,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly section: string;
  readonly onSelect: (value: string) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const setting = useSearchableSetting();
  const refreshSeconds = useSystemMonitorRefreshSeconds(environmentId);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const query = useEnvironmentQuery(serverEnvironment.hostResources({ environmentId, input: {} }));
  const snapshot = query.data;
  const resources = snapshot && summarizeHostResources(snapshot);
  const summary = resources?.storage;
  const storage = section === "system-storage";
  const library = section === "session-import" || section === "ai-memory";

  const handleIntervalChange = (next: string | null) => {
    const parsed = Number(next);
    if (SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.includes(parsed as SystemMonitorRefreshSeconds)) {
      void updateSettings({
        environmentId,
        input: { systemMonitorRefreshSeconds: parsed as SystemMonitorRefreshSeconds },
      });
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4">
        <ToggleGroup
          aria-label={gt`System settings view`}
          value={[section]}
          onValueChange={([selected]) => {
            if (selected) onSelect(selected);
          }}
        >
          <Toggle value="system-overview">{gt`Performance`}</Toggle>
          <Toggle value="system-storage">{gt`Storage`}</Toggle>
          <Toggle value="environment-doctor">{gt`Doctor`}</Toggle>
          <Toggle value="session-import">{gt`CLI sessions`}</Toggle>
          <Toggle value="ai-memory">{gt`AI memory`}</Toggle>
        </ToggleGroup>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void navigate({ to: "/system", search: { environmentId, tab: "ports" } })
            }
          >{gt`Servers and ports`}</Button>
          {!library && (
            <Button
              variant="default"
              size="sm"
              onClick={() =>
                void navigate({
                  to: "/system",
                  search: { environmentId, tab: storage ? "storage" : "overview" },
                })
              }
            >
              <ActivityIcon />
              {gt`Open System Performance`}
              <ArrowUpRightIcon />
            </Button>
          )}
        </div>
      </div>

      {section === "environment-doctor" ? (
        <EnvironmentDoctor environmentId={environmentId} />
      ) : library ? (
        <SettingsSection
          {...setting(section === "session-import" ? "session-import" : "ai-memory")}
          variant="plain"
        >
          <ProviderLibrary
            key={section}
            environmentId={environmentId}
            mode={section === "session-import" ? "sessions" : "memory"}
          />
        </SettingsSection>
      ) : storage ? (
        <SettingsSection {...setting("system-storage")} hideTitle>
          {query.error ? (
            <p role="alert" className="wrap-anywhere px-4 py-3 text-sm text-destructive-foreground">
              {query.error}
            </p>
          ) : !summary ? (
            <SettingsLoadingNotice />
          ) : (
            <SystemStorage environmentId={environmentId} disks={summary.disks} />
          )}
        </SettingsSection>
      ) : (
        <>
          <SettingsSection {...setting("system-overview")}>
            <SettingsRow
              title={gt`System Performance monitor`}
              description={gt`Open the dedicated btop-style view with live CPU core graphs, GPU sensors, network & disk I/O, and running processes. Also accessible from the bottom-right icon or sidebar.`}
              control={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void navigate({ to: "/system", search: { environmentId, tab: "overview" } })
                  }
                >
                  <ActivityIcon />
                  {gt`Launch monitor`}
                </Button>
              }
            />
            <SettingsRow
              title={gt`Live telemetry refresh interval`}
              description={gt`How often live system performance and thread details machine load refresh across desktop, web, and mobile.`}
              control={
                <Select value={String(refreshSeconds)} onValueChange={handleIntervalChange}>
                  <SelectTrigger
                    size="sm"
                    className="w-auto min-w-28"
                    aria-label={gt`Live telemetry refresh interval`}
                  >
                    <SelectValue>{gt`Every ${{ seconds: refreshSeconds }}s`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.map((sec) => (
                      <SelectItem key={sec} value={String(sec)}>
                        {gt`Every ${{ seconds: sec }}s`}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
          </SettingsSection>

          {showSonyControls() && <SonyHomeTheater environmentId={environmentId} />}
          {summary ? (
            <SettingsSection
              title={gt`Disks`}
              headerAction={
                summary.disks.length > 0 ? (
                  <Button variant="ghost" size="sm" onClick={() => onSelect("system-storage")}>
                    <HardDriveIcon />
                    {gt`Analyze storage`}
                  </Button>
                ) : null
              }
            >
              {summary.disks.length > 0 ? (
                summary.disks.map((disk) => <DiskUsageRow key={disk.mount} disk={disk} />)
              ) : (
                <DiskUsageRow disk={summary.primary} />
              )}
            </SettingsSection>
          ) : null}
        </>
      )}

      {section !== "environment-doctor" && !library && (
        <AkCodeMigrationSection environmentId={environmentId} disks={summary?.disks ?? []} />
      )}
    </>
  );
}
