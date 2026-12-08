import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import {
  defaultInstanceIdForDriver,
  isManagedSettingPath,
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderAccountBilling,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  resolveProviderAccountBilling,
  type ResolvedProviderAccountBilling,
} from "@t3tools/shared/providerAccounts";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
export const DEFAULT_CLAUDE_INSTANCE_ID = defaultInstanceIdForDriver(CLAUDE_DRIVER);

export type ProviderBillingChoice = ProviderAccountBilling | "unknown";

export const PROVIDER_BILLING_CHOICES: readonly ProviderBillingChoice[] = [
  "unknown",
  "subscription",
  "api",
];

export type ProviderAccountControlKey =
  | "billing"
  | "routingPriority"
  | "autoRouting"
  | "apiSpendingAuthorized";

export interface AccountBillingState {
  readonly billing: ResolvedProviderAccountBilling;
  readonly billingChoice: ProviderBillingChoice;
  readonly billingEditable: boolean;
  readonly showAutomatedSpending: boolean;
  readonly apiSpendingAuthorized: boolean;
  readonly autoRouting: boolean;
  readonly routingPriorityText: string;
}

export type RoutingPriorityParseResult =
  | { readonly valid: true; readonly value: number | undefined }
  | { readonly valid: false };

export function resolveAccountBillingState(input: {
  readonly driver: ProviderDriverKind;
  readonly snapshot?: Pick<ServerProvider, "auth"> | undefined;
  readonly config?: ProviderInstanceConfig | undefined;
}): AccountBillingState {
  const billing = resolveProviderAccountBilling({
    driver: input.driver,
    snapshot: input.snapshot,
    config: input.config,
  });
  return {
    billing,
    billingChoice: input.config?.billing ?? "unknown",
    billingEditable: billing.source !== "detected",
    showAutomatedSpending: billing.billing === "api",
    apiSpendingAuthorized: input.config?.apiSpendingAuthorized === true,
    autoRouting: input.config?.autoRouting === true,
    routingPriorityText:
      input.config?.routingPriority === undefined ? "" : String(input.config.routingPriority),
  };
}

export function parseRoutingPriority(raw: string): RoutingPriorityParseResult {
  const trimmed = raw.trim();
  if (trimmed === "") return { valid: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) return { valid: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return { valid: false };
  return { valid: true, value: parsed };
}

export function withProviderInstanceField<K extends ProviderAccountControlKey>(
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  key: K,
  value: ProviderInstanceConfig[K] | undefined,
): ProviderInstanceConfig {
  const base: ProviderInstanceConfig = instance ?? { driver };
  const { [key]: _omit, ...rest } = base;
  return (value === undefined ? rest : { ...rest, [key]: value }) as ProviderInstanceConfig;
}

export function withAccountBilling(
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  choice: ProviderBillingChoice,
): ProviderInstanceConfig {
  return withProviderInstanceField(
    instance,
    driver,
    "billing",
    choice === "unknown" ? undefined : choice,
  );
}

export function withAccountApiSpending(
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  authorized: boolean,
): ProviderInstanceConfig {
  return withProviderInstanceField(
    instance,
    driver,
    "apiSpendingAuthorized",
    authorized ? true : undefined,
  );
}

export function withAccountAutoRouting(
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  enabled: boolean,
): ProviderInstanceConfig {
  return withProviderInstanceField(instance, driver, "autoRouting", enabled ? true : undefined);
}

export function withAccountRoutingPriority(
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  raw: string,
): ProviderInstanceConfig | null {
  const parsed = parseRoutingPriority(raw);
  if (!parsed.valid) return null;
  return withProviderInstanceField(instance, driver, "routingPriority", parsed.value);
}

export function planAccountFieldMutation(
  input: {
    readonly providerInstances: ServerSettings["providerInstances"];
    readonly policy: ManagedPolicySummary | undefined;
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly next: (current: ProviderInstanceConfig | undefined) => ProviderInstanceConfig | null;
  },
  resolve: MessageResolver,
): { readonly mutation: ProviderInstanceMutation } | { readonly error: string } | null {
  if (input.policy && isManagedSettingPath(input.policy, `providerInstances.${input.instanceId}`)) {
    return {
      error: resolve(msg`Managed by ${{ organization: input.policy.organization }}.`),
    };
  }
  const current = Object.hasOwn(input.providerInstances, input.instanceId)
    ? input.providerInstances[input.instanceId]
    : undefined;
  const instance = input.next(current);
  if (instance === null) return null;
  return {
    mutation: { operation: "upsert", instanceId: input.instanceId, instance },
  };
}

export interface ClaudeAccountDraft {
  readonly name: string;
  readonly configDir: string;
}

function configRecord(instance: ProviderInstanceConfig | undefined): Record<string, unknown> {
  const config = instance?.config;
  return config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};
}

export function claudeConfigDir(instance: ProviderInstanceConfig | undefined): string {
  const homePath = configRecord(instance).homePath;
  return typeof homePath === "string" ? homePath : "";
}

/** Adds a Claude instance (`instanceId` null) or edits one, keeping every field the form doesn't show. */
export function planClaudeAccountSave(
  input: {
    readonly providerInstances: ServerSettings["providerInstances"];
    readonly policy: ManagedPolicySummary | undefined;
    readonly instanceId: ProviderInstanceId | null;
    readonly draft: ClaudeAccountDraft;
  },
  resolve: MessageResolver,
): { readonly mutation: ProviderInstanceMutation } | { readonly error: string } {
  const name = input.draft.name.trim();
  const configDir = input.draft.configDir.trim();
  const adding = input.instanceId === null;
  if (adding && name.length === 0) return { error: resolve(msg("Enter a name for this account.")) };
  if (adding && configDir.length === 0) {
    return {
      error: resolve(
        msg`Enter the ${{ provider: "Claude" }} config folder this account is signed in with.`,
      ),
    };
  }
  const instanceId =
    input.instanceId ??
    ProviderInstanceId.make(
      deriveAvailableInstanceId(
        (label) => deriveInstanceId(CLAUDE_DRIVER, label) || CLAUDE_DRIVER,
        name,
        new Set([DEFAULT_CLAUDE_INSTANCE_ID, ...Object.keys(input.providerInstances)]),
      ),
    );
  if (input.policy && isManagedSettingPath(input.policy, `providerInstances.${instanceId}`)) {
    return {
      error: resolve(msg`Managed by ${{ organization: input.policy.organization }}.`),
    };
  }
  const current: ProviderInstanceConfig = Object.hasOwn(input.providerInstances, instanceId)
    ? input.providerInstances[instanceId]!
    : { driver: CLAUDE_DRIVER };
  const { displayName: _displayName, config: _config, ...rest } = current;
  const { homePath: _homePath, ...config } = configRecord(current);
  const nextConfig = configDir ? { ...config, homePath: configDir } : config;
  const instance: ProviderInstanceConfig = {
    ...rest,
    ...(adding ? { enabled: true } : {}),
    ...(name ? { displayName: name } : {}),
    ...(Object.keys(nextConfig).length > 0 ? { config: nextConfig } : {}),
  };
  return {
    mutation: { operation: adding ? "create" : "upsert", instanceId, instance },
  };
}
