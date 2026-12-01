import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { pluginEnvironment } from "../../rpc/plugins";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function PluginSkillsSettings({
  environmentId,
  pluginId,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    pluginEnvironment.skills({ environmentId, input: { pluginId } }),
  );
  const canWrite = useAtomValue(pluginEnvironment.setSkill.permissionAtom(environmentId));
  const setSkill = useAtomCommand(pluginEnvironment.setSkill);
  const [pending, setPending] = useState<string | null>(null);

  return (
    <SettingsSection title={gt("Skills across providers")}>
      {query.error ? <p role="alert">{query.error}</p> : null}
      {query.data?.map((skill) => (
        <SettingsRow
          key={skill.name}
          title={skill.name}
          description={skill.providers.join(", ")}
          control={
            <Button
              size="xs"
              variant="secondary"
              disabled={!canWrite || pending !== null}
              onClick={async () => {
                setPending(skill.name);
                const result = await setSkill({
                  environmentId,
                  input: { pluginId, skill: skill.name, enabled: !skill.settingsEnabled },
                });
                setPending(null);
                if (result._tag === "Success") query.refresh();
              }}
            >
              {skill.settingsEnabled ? <T>Disable</T> : <T>Enable</T>}
            </Button>
          }
        />
      ))}
      {query.data?.length === 0 ? (
        <p>
          <T>No installed skills were reported.</T>
        </p>
      ) : null}
    </SettingsSection>
  );
}

export function PluginAccountSyncSettings({
  environmentId,
  pluginId,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const source = environments.find((candidate) => candidate.environmentId === environmentId);
  const accounts = source?.serverConfig?.settings.providerInstances;
  const accountIds = accounts === undefined ? [] : (Object.keys(accounts) as ProviderInstanceId[]);
  const destinations = environments.filter(
    (candidate) =>
      candidate.environmentId !== environmentId &&
      candidate.connection.phase === "connected" &&
      candidate.serverConfig?.environment.capabilities.plugins === true,
  );
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | null>(null);
  const [destination, setDestination] = useState<EnvironmentId | null>(null);
  const [resultText, setResultText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canExport = useAtomValue(pluginEnvironment.exportAccount.permissionAtom(environmentId));
  const canMaintainSource = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const target = destination ?? environmentId;
  const canMaintainDestination = useEnvironmentScope(target, AuthEnvironmentMaintainScope);
  const canImport = useEnvironmentScope(target, AuthProvidersManageScope);
  const exportAccount = useAtomCommand(pluginEnvironment.exportAccount, { reportFailure: false });
  const importAccount = useAtomCommand(pluginEnvironment.importAccount, { reportFailure: false });

  async function transfer() {
    if (
      !instanceId ||
      !destination ||
      !canExport ||
      !canImport ||
      !canMaintainSource ||
      !canMaintainDestination
    )
      return;
    setBusy(true);
    setResultText(null);
    const exported = await exportAccount({ environmentId, input: { pluginId, instanceId } });
    if (exported._tag === "Failure") {
      const error = squashAtomCommandFailure(exported);
      setResultText(
        error instanceof Error ? error.message : gt("Could not copy provider account."),
      );
      setBusy(false);
      return;
    }
    const imported = await importAccount({
      environmentId: destination,
      input: { pluginId, instanceId, profile: exported.value },
    });
    setBusy(false);
    if (imported._tag === "Success") {
      setResultText(gt("Account copied. Enable it in the destination provider settings."));
    } else {
      const error = squashAtomCommandFailure(imported);
      setResultText(
        error instanceof Error ? error.message : gt("Could not copy provider account."),
      );
    }
  }

  return (
    <SettingsSection title={gt("Copy provider account")}>
      <SettingsRow
        title={gt("Account")}
        control={
          <Select
            items={accountIds.map((value) => ({
              value,
              label: accounts?.[value]?.displayName ?? value,
            }))}
            value={instanceId}
            onValueChange={setInstanceId}
          >
            <SelectTrigger aria-label={gt("Account")}>
              <SelectValue placeholder={gt("Choose an account")} />
            </SelectTrigger>
            <SelectContent>
              {accountIds.map((id) => (
                <SelectItem key={id} value={id}>
                  {accounts?.[id]?.displayName ?? id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        title={gt("Destination environment")}
        control={
          <Select
            items={destinations.map(({ environmentId: value, label }) => ({ value, label }))}
            value={destination}
            onValueChange={setDestination}
          >
            <SelectTrigger aria-label={gt("Destination environment")}>
              <SelectValue placeholder={gt("Choose an environment")} />
            </SelectTrigger>
            <SelectContent>
              {destinations.map(({ environmentId: id, label }) => (
                <SelectItem key={id} value={id}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        title={gt("Copy account")}
        description={
          resultText ??
          gt(
            "Copies the provider and secret references. Set up matching secret providers on the destination.",
          )
        }
        control={
          <Button
            size="xs"
            variant="secondary"
            disabled={
              busy ||
              !instanceId ||
              !destination ||
              !canExport ||
              !canImport ||
              !canMaintainSource ||
              !canMaintainDestination
            }
            onClick={() => void transfer()}
          >
            <T>Copy</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}
