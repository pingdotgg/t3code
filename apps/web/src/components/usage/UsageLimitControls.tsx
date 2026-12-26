import {
  collectLimitAccounts,
  collectLimitPools,
  type LimitPool,
} from "@t3tools/shared/usageLimits";
import { useGT } from "gt-react";
import { BotIcon, ChevronDownIcon, SlidersHorizontalIcon } from "lucide-react";

import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import type { LimitPresentations } from "./UsageLimitAccount";
import type { UsageLimitsDetail, UsageLimitsView } from "./usagePagePreferences";

const ALL = "all";
const DETAILS = ["simple", "detailed"] as const;
const WINDOWS = ["weekly", "session"] as const;
const CHARTS = ["remaining", "rate"] as const;
const BURN_HOURS = [1, 3, 6, 24] as const;
const FUTURES = ["same", "double", "half", "none"] as const;

/** Takes the provider filter's place on Limits: one provider or all, each with its accounts. */
export function LimitProviderFilter({
  presentations,
  now,
  selected,
  onSelect,
}: {
  readonly presentations: LimitPresentations;
  readonly now: number;
  readonly selected: LimitPool["driver"] | null;
  readonly onSelect: (driver: LimitPool["driver"] | null) => void;
}) {
  const gt = useGT();
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const nameOf = (driver: LimitPool["driver"]) =>
    providerClients.get(driver)?.label ?? String(driver);
  const current = pools.find(({ driver }) => driver === selected);
  const label = current ? nameOf(current.driver) : gt`All providers`;
  const count = (accounts: number) => (
    <span className="ms-auto ps-4 text-muted-foreground tabular-nums">{accounts}</span>
  );
  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="outline" />}
        aria-label={gt`Providers: ${{ label }}`}
        className="min-w-0 max-w-60"
      >
        {current ? (
          <ProviderInstanceIcon
            driverKind={current.driver}
            displayName={label}
            iconClassName="size-4"
          />
        ) : (
          <BotIcon aria-hidden className="size-4" />
        )}
        <span className="hidden min-w-0 truncate @4xl/usage-page:inline">{label}</span>
        <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup
          value={current?.driver ?? ALL}
          onValueChange={(value) =>
            onSelect(pools.find(({ driver }) => driver === value)?.driver ?? null)
          }
        >
          <MenuRadioItem value={ALL} closeOnClick>
            <span className="flex min-w-0 items-center gap-2">
              {gt`All providers`}
              {count(pools.reduce((sum, { accounts }) => sum + accounts.length, 0))}
            </span>
          </MenuRadioItem>
          <MenuSeparator />
          {pools.map(({ driver, accounts }) => (
            <MenuRadioItem key={driver} value={driver} closeOnClick>
              <span className="flex min-w-0 items-center gap-2">
                <ProviderInstanceIcon
                  driverKind={driver}
                  displayName={nameOf(driver)}
                  iconClassName="size-3.5"
                />
                <span className="truncate">{nameOf(driver)}</span>
                {count(accounts.length)}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

export function useFutureUsageLabels(): Record<UsageLimitsView["future"], string> {
  const gt = useGT();
  return {
    same: gt`Same as now`,
    double: gt`Twice as much`,
    half: gt`Half as much`,
    none: gt`No usage`,
  };
}

function ChoiceSubmenu<T extends string | number>({
  label,
  value,
  options,
  onSelect,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: ReadonlyArray<readonly [value: T, label: string]>;
  readonly onSelect: (value: T) => void;
}) {
  return (
    <MenuSub>
      <MenuSubTrigger>
        <span className="flex flex-1 items-center justify-between gap-6">
          {label}
          <span className="text-muted-foreground">
            {options.find(([option]) => option === value)?.[1]}
          </span>
        </span>
      </MenuSubTrigger>
      <MenuSubPopup>
        <MenuRadioGroup value={value} onValueChange={(next: T) => onSelect(next)}>
          {options.map(([option, name]) => (
            <MenuRadioItem key={option} value={option}>
              {name}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}

/**
 * How Limits looks, in one menu where the other tabs pick their period, so every tab has the same
 * controls. What only the charts use shows with them.
 */
export function LimitViewMenu({
  detail,
  onDetailChange,
  view,
  onViewChange,
}: {
  readonly detail: UsageLimitsDetail;
  readonly onDetailChange: (detail: UsageLimitsDetail) => void;
  readonly view: UsageLimitsView;
  readonly onViewChange: (view: UsageLimitsView) => void;
}) {
  const gt = useGT();
  const futures = useFutureUsageLabels();
  const details: Record<UsageLimitsDetail, string> = {
    simple: gt`Simple`,
    detailed: gt`Detailed`,
  };
  const windows: Record<UsageLimitsView["window"], string> = {
    weekly: gt`Weekly`,
    session: gt`Session`,
  };
  const charts: Record<UsageLimitsView["chart"], string> = {
    remaining: gt`Remaining`,
    rate: gt`Drain rate`,
  };
  const label = details[detail];
  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="outline" />}
        aria-label={gt`Limits view: ${{ label }}`}
        className="min-w-0 flex-1 justify-start @xl/usage-page:flex-none"
      >
        <SlidersHorizontalIcon aria-hidden className="size-4" />
        <span className="truncate">{label}</span>
        <ChevronDownIcon aria-hidden className="ms-auto size-3 shrink-0 text-muted-foreground/70" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuRadioGroup
          value={detail}
          onValueChange={(next: UsageLimitsDetail) => onDetailChange(next)}
        >
          {DETAILS.map((option) => (
            <MenuRadioItem key={option} value={option} closeOnClick>
              {details[option]}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {detail === "detailed" ? (
          <>
            <MenuSeparator />
            <ChoiceSubmenu
              label={gt`Limit`}
              value={view.window}
              options={WINDOWS.map((window) => [window, windows[window]] as const)}
              onSelect={(window) => onViewChange({ ...view, window })}
            />
            <ChoiceSubmenu
              label={gt`Chart`}
              value={view.chart}
              options={CHARTS.map((chart) => [chart, charts[chart]] as const)}
              onSelect={(chart) => onViewChange({ ...view, chart })}
            />
            <ChoiceSubmenu
              label={gt`Burn rate`}
              value={view.burnHours}
              options={BURN_HOURS.map((hours) => [hours, gt`Last ${{ hours }}h`] as const)}
              onSelect={(burnHours) => onViewChange({ ...view, burnHours })}
            />
            <ChoiceSubmenu
              label={gt`Future usage`}
              value={view.future}
              options={FUTURES.map((future) => [future, futures[future]] as const)}
              onSelect={(future) => onViewChange({ ...view, future })}
            />
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
