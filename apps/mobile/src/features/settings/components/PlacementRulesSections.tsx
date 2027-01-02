import { useAtomValue } from "@effect/atom-react";
import {
  type PlacementRuleAccount,
  placementRuleBlockCopy,
  placementRuleChoices,
  type PlacementRuleChange,
  placementRulePatch,
  unifiedPlacementRuleAccounts,
  unifiedPlacementRules,
} from "@t3tools/client-runtime/state/placement-rules";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { MAX_PLACEMENT_MINIMUM_PERCENT } from "@t3tools/contracts/placement";
import { useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { ProviderIcon } from "../../../components/ProviderIcon";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { Menu } from "../../../components/ui/Menu";
import { NumberField } from "../../../components/ui/NumberField";
import { useNowMinuteMs } from "../../../lib/clock";
import { environmentPresentations } from "../../../state/presentation";
import { usePlacementSettings } from "../usePlacementSettings";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

const accountTitle = (account: PlacementRuleAccount) =>
  account.providerName === null ? account.name : `${account.name} · ${account.providerName}`;

/** The accounts with a rule on any selected environment, and a menu to add one. */
export function PlacementRulesSections() {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const { targets, disabled, note, save } = usePlacementSettings("placementRules");
  const mixed = scopedSettingsAreMixed(targets, ["placementRules"]);
  const accounts = unifiedPlacementRuleAccounts(
    targets.map(({ environment, settings }) => ({
      settings,
      providers: providers.get(environment.environmentId) ?? [],
      sources: environment.serverConfig.usageLimitSources ?? [],
    })),
    now,
  );
  const choices = placementRuleChoices(accounts, m);
  const change = ({ key }: PlacementRuleAccount, next: PlacementRuleChange | null) =>
    void save((current) =>
      placementRulePatch({ key, rule: unifiedPlacementRules(current)[key] ?? null }, next),
    );
  const addDisabled = disabled || choices.length === 0;
  const addRow = <ListRowLayout icon="plus" label={gt`Add account`} disabled={addDisabled} />;
  return (
    <>
      <SettingsSection
        title={gt`Rules`}
        footer={
          note ??
          (mixed
            ? gt`The selected environments have different rules. Changing an account's rule changes it in all of them.`
            : gt`Keep part of an account's usage for yourself. Before an account falls below its minimum, threads in a profile move to the next account, or pause until the limit resets. A model you pick outside a profile ignores these rules.`)
        }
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
      {accounts
        .filter((account) => account.rule !== null)
        .map((account) => (
          <AccountRuleSection
            key={account.key}
            account={account}
            disabled={disabled}
            onChange={(next) => change(account, next)}
          />
        ))}
    </>
  );
}

function AccountRuleSection(props: {
  readonly account: PlacementRuleAccount;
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
      title={accountTitle(account)}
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
