import type {
  EnvironmentId,
  ProviderAccountBilling,
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { resolveProviderAccountBilling } from "@t3tools/shared/providerAccounts";
import { useGT, useLocale } from "gt-react";

import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type BillingChoice = ProviderAccountBilling | "unknown";

/** Billing, spending consent, routing priority and eligibility, and last use for one account. */
export function ProviderAccountSection(props: {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly liveProvider: ServerProvider | undefined;
  readonly displayName: string;
  readonly environmentId: EnvironmentId | undefined;
  readonly readOnly: boolean;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { instance, displayName } = props;
  const { data: activity } = useEnvironmentQuery(
    props.environmentId === undefined
      ? null
      : serverEnvironment.providerAccountActivity({
          environmentId: props.environmentId,
          input: {},
        }),
  );
  const billing = resolveProviderAccountBilling({
    driver: instance.driver,
    snapshot: props.liveProvider,
    config: instance,
  });
  const lastUsedAt = activity?.accounts.find(
    (account) => account.instanceId === props.instanceId,
  )?.lastUsedAt;
  const lastUsedTime = lastUsedAt === undefined ? Number.NaN : Date.parse(lastUsedAt);

  const choiceLabel: Record<BillingChoice, string> = {
    subscription: gt`Subscription`,
    api: gt`API, billed per use`,
    unknown: gt`Not known`,
  };

  const withField = <
    K extends "billing" | "routingPriority" | "autoRouting" | "apiSpendingAuthorized",
  >(
    key: K,
    value: ProviderInstanceConfig[K] | undefined,
  ) => {
    const { [key]: _omit, ...rest } = instance;
    return props.onUpdate(
      (value === undefined ? rest : { ...rest, [key]: value }) as ProviderInstanceConfig,
    );
  };

  const updateSpending = async (authorize: boolean) => {
    if (!authorize) {
      await withField("apiSpendingAuthorized", undefined);
      return;
    }
    const confirmed = await settlePromise(() =>
      ensureLocalApi().dialogs.confirm(
        gt`Let agents, delegated tasks, workflows and scheduled tasks spend on ${{ account: displayName }}? Each request is charged to this API account. You can revoke this at any time.`,
      ),
    );
    if (confirmed._tag === "Success" && confirmed.value) {
      await withField("apiSpendingAuthorized", true);
    }
  };

  const updatePriority = (value: string) => {
    const trimmed = value.trim();
    const parsed = Number(trimmed);
    if (trimmed === "") void withField("routingPriority", undefined);
    else if (Number.isInteger(parsed) && parsed >= 0) void withField("routingPriority", parsed);
  };

  return (
    <SettingsSection title={gt`Billing and routing`}>
      <SettingsRow
        title={gt`Billing`}
        description={
          billing.source === "detected"
            ? gt`Read from this account's sign-in.`
            : gt`The sign-in does not say how this account is billed. Choose API if it charges per use, so automated work asks first.`
        }
        control={
          billing.source === "detected" ? (
            <span className="text-sm text-muted-foreground" data-account-billing={billing.billing}>
              {choiceLabel[billing.billing]}
            </span>
          ) : (
            <Select
              value={instance.billing ?? "unknown"}
              disabled={props.readOnly}
              onValueChange={(value) => {
                if (value === null) return;
                void withField(
                  "billing",
                  value === "unknown" ? undefined : (value as ProviderAccountBilling),
                );
              }}
            >
              <SelectTrigger
                aria-label={gt`Billing for ${{ account: displayName }}`}
                className="w-48"
                size="sm"
              >
                <SelectValue>{choiceLabel[instance.billing ?? "unknown"]}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {(["unknown", "subscription", "api"] as const).map((choice) => (
                  <SelectItem key={choice} value={choice}>
                    {choiceLabel[choice]}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )
        }
      />
      {billing.billing === "api" ? (
        <SettingsRow
          title={gt`Automated spending`}
          description={gt`Agents, delegated tasks, workflows and scheduled tasks can use this account only while this is on. You can always pick it yourself. T3 Code cannot cap spending: costs are estimated after the fact, so set a limit in the provider's billing console.`}
          control={
            <Switch
              checked={instance.apiSpendingAuthorized === true}
              disabled={props.readOnly}
              onCheckedChange={(checked) => void updateSpending(Boolean(checked))}
              aria-label={gt`Allow automated spending on ${{ account: displayName }}`}
            />
          }
        />
      ) : null}
      <SettingsRow
        title={gt`Automatic routing`}
        description={gt`Lets automatic routing choose this account once it is available. It does not allow API spending.`}
        control={
          <Switch
            checked={instance.autoRouting === true}
            disabled={props.readOnly}
            onCheckedChange={(checked) => void withField("autoRouting", checked ? true : undefined)}
            aria-label={gt`Automatic routing for ${{ account: displayName }}`}
          />
        }
      />
      <SettingsRow
        title={gt`Priority`}
        description={gt`Lower numbers are tried first. Leave empty to rank after accounts with a priority.`}
        control={
          <DraftInput
            id={`provider-instance-${props.instanceId}-priority`}
            size="sm"
            inputMode="numeric"
            className="w-24"
            disabled={props.readOnly}
            value={instance.routingPriority === undefined ? "" : String(instance.routingPriority)}
            onCommit={updatePriority}
            placeholder={gt`None`}
            aria-label={gt`Priority for ${{ account: displayName }}`}
          />
        }
      />
      {props.environmentId === undefined ? null : (
        <SettingsRow
          title={gt`Last used`}
          status={
            <span className="text-sm text-muted-foreground" data-account-last-used>
              {Number.isFinite(lastUsedTime)
                ? new Intl.DateTimeFormat(locale, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(lastUsedTime)
                : activity === null
                  ? gt`Loading`
                  : gt`Never on this environment`}
            </span>
          }
        />
      )}
    </SettingsSection>
  );
}
