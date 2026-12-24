import { useAtomValue } from "@effect/atom-react";
import {
  type PlacementRuleAccount,
  placementRuleAccounts,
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
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ControlRow, Note, SETTINGS_SECTION_GAP, StepperField, ToggleRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** The rules of every account the profiles list. Each machine schedules on its own rules. */
export function PlacementRulesSections(props: {
  readonly targets: readonly ScopedMobileSettingsTarget<SettingsTarget>[];
  /** Whether a save is running. One at a time: each carries an account's whole rule as shown. */
  readonly pending: boolean;
  readonly onChange: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => void;
}) {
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
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <Note>
        {accounts.length === 0
          ? m(msg("Add an account to a profile to set rules for it."))
          : m(
              msg(
                "Keep part of an account's usage for yourself. Before an account falls below its minimum, threads in a profile move to the next account, or pause until the limit resets. A model you pick outside a profile ignores these rules.",
              ),
            )}
      </Note>
      {accounts.map(({ account, environmentId, label, managed }) => (
        <AccountRuleSection
          key={`${environmentId}:${account.key}`}
          account={account}
          environmentId={environmentId}
          {...(props.targets.length > 1 ? { environmentLabel: label } : {})}
          {...(managed === undefined ? {} : { managed })}
          pending={props.pending}
          onChange={(change) => props.onChange(environmentId, placementRulePatch(account, change))}
        />
      ))}
    </View>
  );
}

function AccountRuleSection(props: {
  readonly account: PlacementRuleAccount;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string;
  readonly managed?: string;
  readonly pending: boolean;
  readonly onChange: (change: PlacementRuleChange) => void;
}) {
  const m = useMessages();
  const { account } = props;
  const writable = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const disabled = props.pending || !writable || props.managed !== undefined;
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
      title={[account.name, account.providerName, props.environmentLabel]
        .filter((part) => part != null)
        .join(" · ")}
      {...(props.managed === undefined ? {} : { footer: props.managed })}
    >
      {account.hasSession
        ? minimum(
            m(msg("5-hour minimum")),
            account.rule.minSessionPercent ?? 0,
            (minSessionPercent) => props.onChange({ minSessionPercent }),
          )
        : null}
      {account.hasWeekly
        ? minimum(
            m(msg("Weekly minimum")),
            account.rule.minWeeklyPercent ?? 0,
            (minWeeklyPercent) => props.onChange({ minWeeklyPercent }),
          )
        : null}
      {account.bankedResets === null ? null : (
        <ToggleRow
          title={m(msg("Use a banked reset at 0%"))}
          description={m(msg`${{ count: account.bankedResets }} banked`)}
          value={account.rule.useBankedResets === true}
          disabled={disabled}
          onChange={(useBankedResets) => props.onChange({ useBankedResets })}
        />
      )}
      {!account.hasSession && !account.hasWeekly && account.bankedResets === null ? (
        <ControlRow title={m(msg("Reports no usage limits"))} disabled />
      ) : null}
    </GroupedSection>
  );
}
