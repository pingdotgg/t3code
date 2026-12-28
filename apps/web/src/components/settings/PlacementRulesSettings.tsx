import {
  type PlacementRuleAccount,
  placementRuleAccounts,
  placementRuleBlockCopy,
  placementRuleChoices,
  type PlacementRuleChange,
  placementRulePatch,
} from "@t3tools/client-runtime/state/placement-rules";
import { MAX_PLACEMENT_MINIMUM_PERCENT } from "@t3tools/contracts/placement";
import { ChevronDownIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useGT, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader } from "../ui/empty";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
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
import { SettingsRow, SettingsSection, useSettingsControlLock } from "./settingsLayout";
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

const RULE_KEYS = ["placementRules"] as const;

/** What the placement profiles leave unused on the accounts added here. */
export function PlacementRulesSettings() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const { target, targets, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(RULE_KEYS);
  const lock = useSettingsControlLock({ serverScoped: true, settingKeys: RULE_KEYS });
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
  const ruled = accounts.filter((account) => account.rule !== null);
  return (
    <SettingsSection
      {...searchableSetting("placement-rules")}
      headerAction={
        <AddAccountMenu
          accounts={accounts}
          disabled={lock.reason !== undefined}
          onAdd={(account) => {
            // The change goes to every selected environment, so it keeps a rule one of them has.
            const rule = targets
              .map(({ settings }) => settings.placementRules[account.key])
              .find((candidate) => candidate !== undefined);
            updateSettings(placementRulePatch({ key: account.key, rule: rule ?? null }, {}));
          }}
        />
      }
      description={
        mixed
          ? gt`The selected environments have different rules. Changing an account's rule changes it in all of them.`
          : gt`Keep part of an account's usage for yourself. Before an account falls below its minimum, threads in a profile move to the next account, or pause until the limit resets. A model you pick outside a profile ignores these rules.`
      }
    >
      {ruled.length === 0 ? (
        <Empty size="compact">
          <EmptyHeader>
            <EmptyDescription>{gt`No account has a rule yet.`}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        ruled.map((account) => (
          <SettingsRow
            key={account.key}
            serverScoped
            settingKeys={RULE_KEYS}
            mixed={mixed}
            title={
              <span className="flex min-w-0 items-center gap-2">
                <AccountIcon account={account} />
                <span className="truncate">{account.name}</span>
              </span>
            }
            description={[
              account.providerName,
              account.block === null ? null : placementRuleBlockCopy(account.block, m),
            ]
              .filter((part) => part !== null)
              .join(" · ")}
            control={
              <div className="flex w-full items-start justify-between gap-4">
                <div className="flex min-w-0 flex-wrap items-start gap-x-4 gap-y-3 @min-[32rem]/settings-row:max-w-[min(24rem,60cqw)]">
                  <AccountRule
                    account={account}
                    onChange={(change) => updateSettings(placementRulePatch(account, change))}
                  />
                </div>
                <Button
                  size="icon-xs"
                  variant="ghost-destructive"
                  aria-label={gt`Remove the rule for ${{ account: account.name }}`}
                  onClick={() => updateSettings(placementRulePatch(account, null))}
                >
                  <Trash2Icon />
                </Button>
              </div>
            }
          />
        ))
      )}
    </SettingsSection>
  );
}

function AccountIcon({ account }: { readonly account: PlacementRuleAccount }) {
  return account.driver === null ? null : (
    <ProviderInstanceIcon
      driverKind={account.driver}
      displayName={account.name}
      size="compact"
      badgeContent="none"
    />
  );
}

/** Lists every account, so one that can't have a rule says why instead of missing. */
function AddAccountMenu({
  accounts,
  disabled,
  onAdd,
}: {
  readonly accounts: ReadonlyArray<PlacementRuleAccount>;
  readonly disabled: boolean;
  readonly onAdd: (account: PlacementRuleAccount) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Menu>
      <MenuTrigger
        render={<Button size="sm" variant="outline" disabled={disabled || accounts.length === 0} />}
      >
        <PlusIcon className="size-3.5" />
        {gt`Add account`}
        <ChevronDownIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end" className="max-h-96 w-80">
        {placementRuleChoices(accounts, m).map(({ account, reason }) => (
          <MenuItem key={account.key} disabled={reason !== null} onClick={() => onAdd(account)}>
            <AccountIcon account={account} />
            <span className="flex min-w-0 flex-1 flex-col">
              <MenuItemLabel>
                {account.providerName === null
                  ? account.name
                  : `${account.name} · ${account.providerName}`}
              </MenuItemLabel>
              {reason === null ? null : <span className="text-xs">{reason}</span>}
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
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
  return (
    <>
      {account.hasSession ? (
        <MinimumField
          label={gt`5-hour minimum`}
          accountName={account.name}
          value={account.rule?.minSessionPercent ?? 0}
          onCommit={(minSessionPercent) => onChange({ minSessionPercent })}
        />
      ) : null}
      {account.hasWeekly ? (
        <MinimumField
          label={gt`Weekly minimum`}
          accountName={account.name}
          value={account.rule?.minWeeklyPercent ?? 0}
          onCommit={(minWeeklyPercent) => onChange({ minWeeklyPercent })}
        />
      ) : null}
      {account.hasCredit ? (
        <MinimumField
          label={gt`Credit minimum`}
          accountName={account.name}
          value={account.rule?.minCreditPercent ?? 0}
          onCommit={(minCreditPercent) => onChange({ minCreditPercent })}
        />
      ) : null}
      {account.bankedResets === null ? null : (
        <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
          {gt`Schedule banked reset`}
          <span className="flex min-h-7 items-center gap-2 tabular-nums">
            <Switch
              aria-label={gt`Schedule banked reset for ${{ account: account.name }}`}
              checked={account.rule?.useBankedResets === true}
              onCheckedChange={(useBankedResets) => onChange({ useBankedResets })}
            />
            {gt`${{ count: account.bankedResets }} banked · used at 0% weekly or 30 seconds before expiry`}
          </span>
        </label>
      )}
      {account.hasSession ? (
        <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
          {gt`Auto-start 5-hour window`}
          <span className="flex min-h-7 items-center gap-2">
            <Switch
              aria-label={gt`Auto-start 5-hour window for ${{ account: account.name }}`}
              checked={account.rule?.autoStartSession === true}
              onCheckedChange={(autoStartSession) => onChange({ autoStartSession })}
            />
            {gt`Sends a tiny request after each reset`}
          </span>
        </label>
      ) : null}
    </>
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
