import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { Sheet } from "../../components/ui/Sheet";
import { useEnvironments } from "../../state/environments";
import { pluginEnvironment } from "../../state/plugins";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

export function PluginSkillsSettings({
  environmentId,
  pluginId,
}: {
  environmentId: EnvironmentId;
  pluginId: string;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    pluginEnvironment.skills({ environmentId, input: { pluginId } }),
  );
  const canWrite = useAtomValue(pluginEnvironment.setSkill.permissionAtom(environmentId));
  const setSkill = useAtomCommand(pluginEnvironment.setSkill);
  const [pending, setPending] = useState(false);

  return (
    <SettingsSection title={gt("Skills across providers")}>
      {query.error ? (
        <Text className="p-4 text-foreground-muted" accessibilityRole="alert">
          {query.error}
        </Text>
      ) : null}
      {query.data?.map((skill) => (
        <ListToggleRow
          key={skill.name}
          label={skill.name}
          description={skill.providers.join(", ")}
          value={skill.settingsEnabled}
          disabled={!canWrite || pending}
          onValueChange={async (enabled) => {
            setPending(true);
            const result = await setSkill({
              environmentId,
              input: { pluginId, skill: skill.name, enabled },
            });
            setPending(false);
            if (result._tag === "Success") query.refresh();
          }}
        />
      ))}
      {query.data?.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          {gt("No installed skills were reported.")}
        </Text>
      ) : null}
    </SettingsSection>
  );
}

function AccountChoice<Id extends string>({
  label,
  options,
  value,
  onSelect,
  disabled,
}: {
  label: string;
  options: ReadonlyArray<{ id: Id; label: string }>;
  value: Id | null;
  onSelect: (next: Id) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ListActionRow
        label={label}
        description={options.find(({ id }) => id === value)?.label}
        disabled={disabled || options.length === 0}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <Sheet title={label} onClose={() => setOpen(false)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="px-4 pb-8"
          >
            {options.map(({ id, label: title }, index) => (
              <SelectionRow
                key={id}
                title={title}
                selected={id === value}
                isFirst={index === 0}
                isLast={index === options.length - 1}
                onPress={() => {
                  onSelect(id);
                  setOpen(false);
                }}
              />
            ))}
          </ScrollView>
        </Sheet>
      ) : null}
    </>
  );
}

export function PluginAccountSyncSettings({
  environmentId,
  pluginId,
}: {
  environmentId: EnvironmentId;
  pluginId: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const accounts = environments.find((entry) => entry.environmentId === environmentId)?.serverConfig
    ?.settings.providerInstances;
  const destinations = environments.filter(
    (entry) =>
      entry.environmentId !== environmentId &&
      entry.connection.phase === "connected" &&
      entry.serverConfig?.environment.capabilities.plugins === true,
  );
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | null>(null);
  const [destination, setDestination] = useState<EnvironmentId | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const target = destination ?? environmentId;
  const canExport = useAtomValue(pluginEnvironment.exportAccount.permissionAtom(environmentId));
  const canMaintainSource = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canMaintainDestination = useEnvironmentScope(target, AuthEnvironmentMaintainScope);
  const canImport = useEnvironmentScope(target, AuthProvidersManageScope);
  const exportAccount = useAtomCommand(pluginEnvironment.exportAccount, { reportFailure: false });
  const importAccount = useAtomCommand(pluginEnvironment.importAccount, { reportFailure: false });
  const allowed = canExport && canMaintainSource && canMaintainDestination && canImport;

  async function copyAccount() {
    if (!instanceId || !destination || !allowed || busy) return;
    setBusy(true);
    setStatus(null);
    const exported = await exportAccount({ environmentId, input: { pluginId, instanceId } });
    if (exported._tag === "Failure") {
      const error = squashAtomCommandFailure(exported);
      setStatus(error instanceof Error ? error.message : gt("Could not copy provider account."));
      setBusy(false);
      return;
    }
    const imported = await importAccount({
      environmentId: destination,
      input: {
        pluginId,
        instanceId,
        profile: exported.value,
      },
    });
    setBusy(false);
    if (imported._tag === "Success") {
      setStatus(gt("Account copied. Enable it in the destination provider settings."));
    } else {
      const error = squashAtomCommandFailure(imported);
      setStatus(error instanceof Error ? error.message : gt("Could not copy provider account."));
    }
  }

  return (
    <SettingsSection title={gt("Copy provider account")}>
      <AccountChoice
        label={gt("Account")}
        options={Object.entries(accounts ?? {}).map(([id, account]) => ({
          id: id as ProviderInstanceId,
          label: account.displayName ?? id,
        }))}
        value={instanceId}
        onSelect={setInstanceId}
        disabled={busy}
      />
      <AccountChoice
        label={gt("Destination environment")}
        options={destinations.map(({ environmentId: id, label }) => ({ id, label }))}
        value={destination}
        onSelect={setDestination}
        disabled={busy}
      />
      <ListActionRow
        label={gt("Copy account")}
        description={status ?? undefined}
        disabled={!instanceId || !destination || !allowed || busy}
        onPress={() => void copyAccount()}
      />
    </SettingsSection>
  );
}
