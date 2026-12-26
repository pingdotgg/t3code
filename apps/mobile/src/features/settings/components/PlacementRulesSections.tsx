import { useAtomValue } from "@effect/atom-react";
import {
  type PlacementRuleAccount,
  placementRuleAccounts,
  placementRuleBlockCopy,
  placementRuleChoices,
  type PlacementRuleChange,
  placementRulePatch,
} from "@t3tools/client-runtime/state/placement-rules";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MAX_PLACEMENT_MINIMUM_PERCENT } from "@t3tools/contracts/placement";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { ProviderIcon } from "../../../components/ProviderIcon";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { Menu } from "../../../components/ui/Menu";
import { NumberField } from "../../../components/ui/NumberField";
import { useNowMinuteMs } from "../../../lib/clock";
import { environmentPresentations } from "../../../state/presentation";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** The accounts with a rule, and a menu to add one. Each machine schedules on its own rules. */
export function PlacementRulesSections(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly writable: ReadonlySet<EnvironmentId>;
  readonly save: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => Promise<void>;
}) {
  const gt = useGT();
  return (
    <View className="gap-6">
      <Text className="px-2 text-sm text-foreground-muted android:px-4">
        {gt`Keep part of an account's usage for yourself. Before an account falls below its minimum, threads in a profile move to the next account, or pause until the limit resets. A model you pick outside a profile ignores these rules.`}
      </Text>
      {props.targets.map((target) => (
        <EnvironmentRules
          key={target.environment.environmentId}
          target={target}
          named={props.targets.length > 1}
          writable={props.writable.has(target.environment.environmentId)}
          save={(patch) => props.save(target.environment.environmentId, patch)}
        />
      ))}
    </View>
  );
}

const accountTitle = (account: PlacementRuleAccount) =>
  account.providerName === null ? account.name : `${account.name} · ${account.providerName}`;

function EnvironmentRules(props: {
  readonly target: ScopedMobileSettingsTarget;
  /** Whether to name the environment, when several are shown. */
  readonly named: boolean;
  readonly writable: boolean;
  readonly save: (patch: ServerSettingsPatch) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const [saving, setSaving] = useState(false);
  const { environmentId, label, serverConfig } = props.target.environment;
  const managed = managedSettingReason([props.target], ["placementRules"], m);
  const disabled = managed !== undefined || !props.writable || saving;
  const accounts = placementRuleAccounts({
    settings: serverConfig.settings,
    providers: providers.get(environmentId) ?? [],
    sources: serverConfig.usageLimitSources ?? [],
    now,
  });
  const choices = placementRuleChoices(accounts, m);
  // One save at a time: each carries the account's whole rule as last shown.
  const change = (account: PlacementRuleAccount, next: PlacementRuleChange | null) => {
    setSaving(true);
    void props.save(placementRulePatch(account, next)).finally(() => setSaving(false));
  };
  const addDisabled = disabled || choices.length === 0;
  const addRow = <ListRowLayout icon="plus" label={gt`Add account`} disabled={addDisabled} />;
  return (
    <>
      {accounts
        .filter((account) => account.rule !== null)
        .map((account) => (
          <AccountRuleSection
            key={account.key}
            account={account}
            {...(props.named ? { environmentLabel: label } : {})}
            disabled={disabled}
            onChange={(next) => change(account, next)}
          />
        ))}
      <SettingsSection
        {...(props.named ? { title: label } : {})}
        {...(managed === undefined ? {} : { footer: managed })}
      >
        {addDisabled ? (
          addRow
        ) : (
          <Menu
            actions={choices.map(({ account, reason }) => ({
              id: account.key,
              title: accountTitle(account),
              ...(reason === null ? {} : { subtitle: reason, attributes: { disabled: true } }),
            }))}
            onPressAction={({ nativeEvent }) => {
              const choice = choices.find(({ account }) => account.key === nativeEvent.event);
              if (choice?.reason === null) change(choice.account, {});
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Add account`}
              className="active:opacity-70"
            >
              {addRow}
            </Pressable>
          </Menu>
        )}
      </SettingsSection>
    </>
  );
}

function AccountRuleSection(props: {
  readonly account: PlacementRuleAccount;
  readonly environmentLabel?: string;
  readonly disabled: boolean;
  readonly onChange: (change: PlacementRuleChange | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { account, disabled } = props;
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
      title={[accountTitle(account), props.environmentLabel]
        .filter((part) => part !== undefined)
        .join(" · ")}
      {...(account.driver === null
        ? {}
        : { titleIcon: <ProviderIcon provider={account.driver} size={16} /> })}
      {...(account.block === null ? {} : { footer: placementRuleBlockCopy(account.block, m) })}
    >
      {account.hasSession
        ? minimum(gt`5-hour minimum`, account.rule?.minSessionPercent ?? 0, (minSessionPercent) =>
            props.onChange({ minSessionPercent }),
          )
        : null}
      {account.hasWeekly
        ? minimum(gt`Weekly minimum`, account.rule?.minWeeklyPercent ?? 0, (minWeeklyPercent) =>
            props.onChange({ minWeeklyPercent }),
          )
        : null}
      {account.hasCredit
        ? minimum(gt`Credit minimum`, account.rule?.minCreditPercent ?? 0, (minCreditPercent) =>
            props.onChange({ minCreditPercent }),
          )
        : null}
      {account.bankedResets === null ? null : (
        <SettingsSwitchRow
          label={gt`Schedule banked reset`}
          subtitle={gt`${{ count: account.bankedResets }} banked · used at 0% weekly or 30 seconds before expiry`}
          value={account.rule?.useBankedResets === true}
          disabled={disabled}
          onValueChange={(useBankedResets) => props.onChange({ useBankedResets })}
        />
      )}
      {account.hasSession ? (
        <SettingsSwitchRow
          label={gt`Auto-start 5-hour window`}
          subtitle={gt`Sends a tiny request after each reset`}
          value={account.rule?.autoStartSession === true}
          disabled={disabled}
          onValueChange={(autoStartSession) => props.onChange({ autoStartSession })}
        />
      ) : null}
      <ListActionRow
        icon="trash"
        label={gt`Remove rule`}
        tone="danger"
        disabled={disabled}
        onPress={() => props.onChange(null)}
      />
    </SettingsSection>
  );
}
