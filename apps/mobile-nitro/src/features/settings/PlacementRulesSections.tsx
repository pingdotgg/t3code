import { useAtomValue } from "@effect/atom-react";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  type PlacementRuleAccount,
  placementRuleBlockCopy,
  placementRuleChoices,
  type PlacementRuleChange,
  placementRulePatch,
  unifiedPlacementRuleAccounts,
  unifiedPlacementRules,
} from "@t3tools/client-runtime/state/placement-rules";
import { MAX_PLACEMENT_MINIMUM_PERCENT } from "@t3tools/contracts/placement";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  ActionRow,
  ControlRow,
  SETTINGS_SECTION_GAP,
  StepperField,
  ToggleRow,
} from "./controls.tsx";
import { usePlacementSettings } from "./usePlacementSettings.ts";

const accountTitle = (account: PlacementRuleAccount) =>
  account.providerName === null ? account.name : `${account.name} · ${account.providerName}`;

/** The accounts with a rule on any selected environment, and a menu to add one. */
export function PlacementRulesSections() {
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
  const change = ({ key }: PlacementRuleAccount, next: PlacementRuleChange | null) =>
    void save((current) =>
      placementRulePatch({ key, rule: unifiedPlacementRules(current)[key] ?? null }, next),
    );
  const choices = placementRuleChoices(accounts, m);
  const addDisabled = disabled || choices.length === 0;
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection
        title={m(msg("Rules"))}
        footer={
          note ??
          (mixed
            ? m(
                msg(
                  "The selected environments have different rules. Changing an account's rule changes it in all of them.",
                ),
              )
            : m(
                msg(
                  "Keep part of an account's usage for yourself. Before an account falls below its minimum, threads in a profile move to the next account, or pause until the limit resets. A model you pick outside a profile ignores these rules.",
                ),
              ))
        }
      >
        <View>
          <ActionRow icon="plus" title={m(msg("Add account"))} disabled={addDisabled} />
          {addDisabled ? null : (
            <MenuOverlay
              accessibilityTitle={m(msg("Add account"))}
              items={choices.map(({ account, reason }) => ({
                id: account.key,
                title: accountTitle(account),
                group: "",
                on: false,
                ...(reason === null ? {} : { subtitle: reason, disabled: true }),
              }))}
              onSelect={(id) => {
                const choice = choices.find(({ account }) => account.key === id);
                if (choice?.reason === null) change(choice.account, {});
              }}
            />
          )}
        </View>
      </GroupedSection>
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
    </View>
  );
}

function AccountRuleSection(props: {
  readonly account: PlacementRuleAccount;
  readonly disabled: boolean;
  readonly onChange: (change: PlacementRuleChange | null) => void;
}) {
  const m = useMessages();
  const { account, disabled } = props;
  const minimum = (title: string, value: number, onValueChange: (percent: number) => void) => (
    <ControlRow title={title} disabled={disabled}>
      <StepperField
        value={value}
        label={`${value}%`}
        promptTitle={title}
        min={0}
        max={MAX_PLACEMENT_MINIMUM_PERCENT}
        step={5}
        disabled={disabled}
        onValueChange={onValueChange}
      />
    </ControlRow>
  );
  return (
    <GroupedSection
      title={accountTitle(account)}
      {...(account.block === null ? {} : { footer: placementRuleBlockCopy(account.block, m) })}
    >
      {account.hasSession
        ? minimum(
            m(msg("5-hour minimum")),
            account.rule?.minSessionPercent ?? 0,
            (minSessionPercent) => props.onChange({ minSessionPercent }),
          )
        : null}
      {account.hasWeekly
        ? minimum(
            m(msg("Weekly minimum")),
            account.rule?.minWeeklyPercent ?? 0,
            (minWeeklyPercent) => props.onChange({ minWeeklyPercent }),
          )
        : null}
      {account.hasCredit
        ? minimum(
            m(msg("Credit minimum")),
            account.rule?.minCreditPercent ?? 0,
            (minCreditPercent) => props.onChange({ minCreditPercent }),
          )
        : null}
      {account.bankedResets === null ? null : (
        <ToggleRow
          title={m(msg("Schedule banked reset"))}
          description={m(
            msg`${{ count: account.bankedResets }} banked · used at 0% weekly or 30 seconds before expiry`,
          )}
          value={account.rule?.useBankedResets === true}
          disabled={disabled}
          onChange={(useBankedResets) => props.onChange({ useBankedResets })}
        />
      )}
      {account.hasSession ? (
        <ToggleRow
          title={m(msg("Auto-start 5-hour window"))}
          description={m(msg("Sends a tiny request after each reset"))}
          value={account.rule?.autoStartSession === true}
          disabled={disabled}
          onChange={(autoStartSession) => props.onChange({ autoStartSession })}
        />
      ) : null}
      <ActionRow
        icon="trash"
        title={m(msg("Remove rule"))}
        destructive
        disabled={disabled}
        onPress={() => props.onChange(null)}
      />
    </GroupedSection>
  );
}
