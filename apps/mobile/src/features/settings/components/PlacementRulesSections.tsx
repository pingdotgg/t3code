import { useAtomValue } from "@effect/atom-react";
import {
  type PlacementRuleAccount,
  placementRuleAccounts,
  type PlacementRuleChange,
  placementRulePatch,
} from "@t3tools/client-runtime/state/placement-rules";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MAX_PLACEMENT_MINIMUM_PERCENT } from "@t3tools/contracts/placement";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ProviderIcon } from "../../../components/ProviderIcon";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { NumberField } from "../../../components/ui/NumberField";
import { useNowMinuteMs } from "../../../lib/clock";
import { environmentPresentations } from "../../../state/presentation";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** The rules of every account the profiles list. Each machine schedules on its own rules. */
export function PlacementRulesSections(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly writable: ReadonlySet<EnvironmentId>;
  readonly save: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const accounts = props.targets.flatMap((target) => {
    const { environmentId, label, serverConfig } = target.environment;
    const managed = managedSettingReason([target], ["placementRules"], m);
    return placementRuleAccounts({
      settings: serverConfig.settings,
      providers: providers.get(environmentId) ?? [],
      sources: serverConfig.usageLimitSources ?? [],
      now,
    }).map((account) => ({ account, environmentId, label, managed }));
  });
  return (
    <View className="gap-6">
      <Text className="px-2 text-sm text-foreground-muted android:px-4">
        {accounts.length === 0
          ? gt`Add an account to a profile to set rules for it.`
          : gt`Keep part of an account's usage for yourself. Before an account falls below its minimum, threads in a profile move to the next account, or pause until the limit resets. A model you pick outside a profile ignores these rules.`}
      </Text>
      {accounts.map(({ account, environmentId, label, managed }) => (
        <AccountRuleSection
          key={`${environmentId}:${account.key}`}
          account={account}
          {...(props.targets.length > 1 ? { environmentLabel: label } : {})}
          {...(managed === undefined ? {} : { managed })}
          disabled={managed !== undefined || !props.writable.has(environmentId)}
          save={(change) => props.save(environmentId, placementRulePatch(account, change))}
        />
      ))}
    </View>
  );
}

function AccountRuleSection(props: {
  readonly account: PlacementRuleAccount;
  readonly environmentLabel?: string;
  readonly managed?: string;
  readonly disabled: boolean;
  readonly save: (change: PlacementRuleChange) => Promise<void>;
}) {
  const gt = useGT();
  const { account } = props;
  const [saving, setSaving] = useState(false);
  const disabled = props.disabled || saving;
  // One save at a time: each carries the account's whole rule as last shown.
  const change = (next: PlacementRuleChange) => {
    setSaving(true);
    void props.save(next).finally(() => setSaving(false));
  };
  const minimum = (label: string, value: number, onCommit: (percent: number) => void) => (
    <ListRowLayout
      label={label}
      disabled={disabled}
      accessory={
        <NumberField
          label={label}
          min={0}
          max={MAX_PLACEMENT_MINIMUM_PERCENT}
          step={5}
          unit="%"
          value={value}
          disabled={disabled}
          onValueChange={onCommit}
        />
      }
    />
  );
  return (
    <SettingsSection
      title={[account.name, account.providerName, props.environmentLabel]
        .filter((part) => part != null)
        .join(" · ")}
      {...(account.driver === null
        ? {}
        : { titleIcon: <ProviderIcon provider={account.driver} size={16} /> })}
      {...(props.managed === undefined ? {} : { footer: props.managed })}
    >
      {account.hasSession
        ? minimum(gt`5-hour minimum`, account.rule.minSessionPercent ?? 0, (minSessionPercent) =>
            change({ minSessionPercent }),
          )
        : null}
      {account.hasWeekly
        ? minimum(gt`Weekly minimum`, account.rule.minWeeklyPercent ?? 0, (minWeeklyPercent) =>
            change({ minWeeklyPercent }),
          )
        : null}
      {account.bankedResets === null ? null : (
        <SettingsSwitchRow
          label={gt`Use a banked reset at 0%`}
          subtitle={gt`${{ count: account.bankedResets }} banked`}
          value={account.rule.useBankedResets === true}
          disabled={disabled}
          onValueChange={(useBankedResets) => change({ useBankedResets })}
        />
      )}
      {!account.hasSession && !account.hasWeekly && account.bankedResets === null ? (
        <ListRowLayout label={gt`Reports no usage limits`} disabled />
      ) : null}
    </SettingsSection>
  );
}
