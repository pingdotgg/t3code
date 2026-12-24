import {
  type PlacementRuleAccount,
  placementRuleAccounts,
  type PlacementRuleChange,
  placementRulePatch,
} from "@t3tools/client-runtime/state/placement-rules";
import { MAX_PLACEMENT_MINIMUM_PERCENT } from "@t3tools/contracts/placement";
import { useState } from "react";
import { useGT } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Empty, EmptyDescription, EmptyHeader } from "../ui/empty";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const PERCENT: Intl.NumberFormatOptions = {
  style: "unit",
  unit: "percent",
  maximumFractionDigits: 0,
};

/** What the placement profiles leave unused on each account they list. */
export function PlacementRulesSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { target, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["placementRules"]);
  const providersByEnvironment = useEnvironmentProviders();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const accounts = placementRuleAccounts({
    settings,
    providers:
      (target ? providersByEnvironment.get(target.environmentId) : undefined) ??
      EMPTY_SERVER_PROVIDERS,
    sources:
      connectedEnvironments.find(
        (environment) => environment.environmentId === target?.environmentId,
      )?.serverConfig?.usageLimitSources ?? [],
    now,
  });
  return (
    <SettingsSection
      {...searchableSetting("placement-rules")}
      description={
        mixed
          ? gt`The selected environments have different rules. Changing an account's rule changes it in all of them.`
          : gt`Keep part of an account's usage for yourself. Before an account falls below its minimum, threads in a profile move to the next account, or pause until the limit resets. A model you pick outside a profile ignores these rules.`
      }
    >
      {accounts.length === 0 ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyDescription>
              {gt`Add an account to a profile to set rules for it.`}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        accounts.map((account) => (
          <SettingsRow
            key={account.key}
            serverScoped
            settingKeys={["placementRules"]}
            mixed={mixed}
            title={
              <span className="flex min-w-0 items-center gap-2">
                {account.driver === null ? null : (
                  <ProviderInstanceIcon
                    driverKind={account.driver}
                    displayName={account.name}
                    size="compact"
                    badgeContent="none"
                  />
                )}
                <span className="truncate">{account.name}</span>
              </span>
            }
            description={account.providerName ?? undefined}
            control={
              <AccountRule
                account={account}
                onChange={(change) => updateSettings(placementRulePatch(account, change))}
              />
            }
          />
        ))
      )}
    </SettingsSection>
  );
}

function AccountRule({
  account,
  onChange,
}: {
  readonly account: PlacementRuleAccount;
  readonly onChange: (change: PlacementRuleChange) => void;
}) {
  const gt = useGT();
  if (!account.hasSession && !account.hasWeekly && account.bankedResets === null) {
    return <span className="text-xs text-muted-foreground">{gt`Reports no usage limits`}</span>;
  }
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
      {account.hasSession ? (
        <MinimumField
          label={gt`5-hour minimum`}
          accountName={account.name}
          value={account.rule.minSessionPercent ?? 0}
          onCommit={(minSessionPercent) => onChange({ minSessionPercent })}
        />
      ) : null}
      {account.hasWeekly ? (
        <MinimumField
          label={gt`Weekly minimum`}
          accountName={account.name}
          value={account.rule.minWeeklyPercent ?? 0}
          onCommit={(minWeeklyPercent) => onChange({ minWeeklyPercent })}
        />
      ) : null}
      {account.bankedResets === null ? null : (
        <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
          {gt`Use a banked reset at 0%`}
          <span className="flex h-7 items-center gap-2 tabular-nums">
            <Switch
              aria-label={gt`Use a banked reset at 0% for ${{ account: account.name }}`}
              checked={account.rule.useBankedResets === true}
              onCheckedChange={(useBankedResets) => onChange({ useBankedResets })}
            />
            {gt`${{ count: account.bankedResets }} banked`}
          </span>
        </label>
      )}
    </div>
  );
}

function MinimumField({
  label,
  accountName,
  value,
  onCommit,
}: {
  readonly label: string;
  readonly accountName: string;
  readonly value: number;
  readonly onCommit: (percent: number) => void;
}) {
  const gt = useGT();
  const fieldLabel = `${label} · ${accountName}`;
  const [draft, setDraft] = useState<{ readonly value: number | null } | null>(null);
  return (
    <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
      {label}
      <NumberField
        className="w-36 sm:w-32"
        size="sm"
        min={0}
        max={MAX_PLACEMENT_MINIMUM_PERCENT}
        step={5}
        format={PERCENT}
        value={draft === null ? value : draft.value}
        onValueChange={(next) => setDraft({ value: next })}
        onValueCommitted={(next) => {
          setDraft(null);
          const percent = Math.round(next ?? 0);
          if (percent !== value) onCommit(percent);
        }}
      >
        <NumberFieldGroup>
          <NumberFieldDecrement aria-label={gt`Decrease ${{ label: fieldLabel }}`} />
          <NumberFieldInput aria-label={fieldLabel} onKeyDown={commitNumberFieldOnEnter} />
          <NumberFieldIncrement aria-label={gt`Increase ${{ label: fieldLabel }}`} />
        </NumberFieldGroup>
      </NumberField>
    </div>
  );
}
