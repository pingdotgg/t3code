import { useAtomValue } from "@effect/atom-react";
import {
  type PlacementRuleAccount,
  placementRuleAccounts,
  placementRuleBlockCopy,
  placementRuleChoices,
  type PlacementRuleChange,
  placementRulePatch,
} from "@t3tools/client-runtime/state/placement-rules";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MAX_PLACEMENT_MINIMUM_PERCENT } from "@t3tools/contracts/placement";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  ActionRow,
  ControlRow,
  Note,
  SETTINGS_SECTION_GAP,
  StepperField,
  ToggleRow,
} from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** The accounts with a rule, and a menu to add one. Each machine schedules on its own rules. */
export function PlacementRulesSections(props: {
  readonly targets: readonly ScopedMobileSettingsTarget<SettingsTarget>[];
  /** Whether a save is running. One at a time: each carries an account's whole rule as shown. */
  readonly pending: boolean;
  readonly onChange: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <Note>
        {m(
          msg(
            "Keep part of an account's usage for yourself. Before an account falls below its minimum, threads in a profile move to the next account, or pause until the limit resets. A model you pick outside a profile ignores these rules.",
          ),
        )}
      </Note>
      {props.targets.map((target) => (
        <EnvironmentRules
          key={target.environment.environmentId}
          target={target}
          named={props.targets.length > 1}
          pending={props.pending}
          onChange={(patch) => props.onChange(target.environment.environmentId, patch)}
        />
      ))}
    </View>
  );
}

const accountTitle = (account: PlacementRuleAccount) =>
  account.providerName === null ? account.name : `${account.name} · ${account.providerName}`;

function EnvironmentRules(props: {
  readonly target: ScopedMobileSettingsTarget<SettingsTarget>;
  /** Whether to name the environment, when several are shown. */
  readonly named: boolean;
  readonly pending: boolean;
  readonly onChange: (patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  const now = useNowMinuteMs();
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const { environmentId, label, serverConfig } = props.target.environment;
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const managed = managedSettingReason([props.target], ["placementRules"], m);
  const disabled = props.pending || !writable || managed !== undefined;
  const accounts = placementRuleAccounts({
    settings: serverConfig.settings,
    providers: providers.get(environmentId) ?? [],
    sources: serverConfig.usageLimitSources ?? [],
    now,
  });
  const choices = placementRuleChoices(accounts, m);
  const addDisabled = disabled || choices.length === 0;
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
            onChange={(change) => props.onChange(placementRulePatch(account, change))}
          />
        ))}
      <GroupedSection
        {...(props.named ? { title: label } : {})}
        {...(managed === undefined ? {} : { footer: managed })}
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
                if (choice?.reason === null) props.onChange(placementRulePatch(choice.account, {}));
              }}
            />
          )}
        </View>
      </GroupedSection>
    </>
  );
}

function AccountRuleSection(props: {
  readonly account: PlacementRuleAccount;
  readonly environmentLabel?: string;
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
      title={[accountTitle(account), props.environmentLabel]
        .filter((part) => part !== undefined)
        .join(" · ")}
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
