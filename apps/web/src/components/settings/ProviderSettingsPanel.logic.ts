import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  sessionGrantsScope,
  type ServerProvider,
  type ServerSettings,
  type SessionGrantInput,
} from "@t3tools/contracts";
import { resolveProviderAccountBilling } from "@t3tools/shared/providerAccounts";

export interface ProviderEnvironmentOptionLike {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pinned?: boolean;
}

export function isProviderSettingsEnvironmentAvailable(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly hasServerConfig: boolean;
}): boolean {
  return input.connectionPhase === "connected" && input.hasServerConfig;
}

export function compareProviderEnvironmentBaseOrder(
  left: ProviderEnvironmentOptionLike,
  right: ProviderEnvironmentOptionLike,
  primaryEnvironmentId: EnvironmentId | null,
): number {
  const leftIsPrimary = left.environmentId === primaryEnvironmentId;
  const rightIsPrimary = right.environmentId === primaryEnvironmentId;
  if (leftIsPrimary !== rightIsPrimary) {
    return leftIsPrimary ? -1 : 1;
  }
  return (
    left.label.localeCompare(right.label) ||
    String(left.environmentId).localeCompare(String(right.environmentId))
  );
}

export function buildProviderEnvironmentOptions<T extends ProviderEnvironmentOptionLike>(
  environments: ReadonlyArray<T>,
  primaryEnvironmentId: EnvironmentId | null,
  environmentIds?: readonly EnvironmentId[],
): ReadonlyArray<T> {
  const allowed = environmentIds ? new Set(environmentIds) : null;
  return environments
    .filter((environment) => !allowed || allowed.has(environment.environmentId))
    .toSorted((left, right) => {
      const leftPinned = left.pinned === true;
      const rightPinned = right.pinned === true;
      if (leftPinned !== rightPinned) {
        return leftPinned ? -1 : 1;
      }
      return compareProviderEnvironmentBaseOrder(left, right, primaryEnvironmentId);
    });
}

export function resolveSelectedProviderEnvironmentId(
  environments: ReadonlyArray<ProviderEnvironmentOptionLike>,
  selectedEnvironmentId: EnvironmentId | null,
  primaryEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  if (
    selectedEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === selectedEnvironmentId)
  ) {
    return selectedEnvironmentId;
  }
  if (
    primaryEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === primaryEnvironmentId)
  ) {
    return primaryEnvironmentId;
  }
  return (
    environments.toSorted((left, right) =>
      compareProviderEnvironmentBaseOrder(left, right, primaryEnvironmentId),
    )[0]?.environmentId ?? null
  );
}

export type ProviderEnvironmentAccess =
  | { readonly kind: "editable" }
  | { readonly kind: "loading"; readonly reason: "config" | "permissions" }
  | { readonly kind: "read-only" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "error" };

export type ProviderOperateAccess = "granted" | "denied" | "pending";

export function resolveRemoteOperateAccess(input: {
  readonly session: SessionGrantInput | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
}): ProviderOperateAccess {
  if (input.hasError) return "denied";
  if (input.session === null) return input.isPending ? "pending" : "denied";
  return sessionGrantsScope(input.session, AuthProvidersManageScope) ? "granted" : "denied";
}

/** Send providerInstances even when empty; omission preserves the stored map for older clients. */

/** Older servers save an instance without the fields their schema lacks (e.g. `usageAccess`). */
export function providerInstanceFieldsDropped(
  sent: ProviderInstanceConfig,
  saved: ProviderInstanceConfig | undefined,
): boolean {
  if (saved === undefined) return false;
  return Object.entries(sent).some(
    ([key, value]) =>
      key !== "config" &&
      value !== undefined &&
      saved[key as keyof ProviderInstanceConfig] === undefined,
  );
}

export function buildProviderInstanceOverridePatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: readonly ProjectId[],
  instanceId: ProviderInstanceId,
  value: boolean | undefined,
): Record<ProjectId, ProjectSettingsOverrides | null> {
  const patch: Record<ProjectId, ProjectSettingsOverrides | null> = {};
  for (const projectId of projectIds) {
    const current = settings.projectSettingsOverrides[projectId];
    const instances = { ...current?.providerInstances };
    const instance = { ...instances[instanceId] };
    if (value === undefined) delete instance.enabled;
    else instance.enabled = value;
    if (Object.keys(instance).length > 0) instances[instanceId] = instance;
    else delete instances[instanceId];

    const { providerInstances: _omit, ...rest } = current ?? {};
    const nextEntry: ProjectSettingsOverrides = { ...rest, providerInstances: instances };
    patch[projectId] =
      Object.keys(rest).length === 0 && Object.keys(instances).length === 0 ? null : nextEntry;
  }
  return patch;
}

export function classifyProviderEnvironmentAccess(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly hasServerConfig: boolean;
  readonly operateAccess: ProviderOperateAccess;
}): ProviderEnvironmentAccess {
  if (input.connectionPhase === "error") {
    return { kind: "error" };
  }
  if (input.connectionPhase !== "connected") {
    return { kind: "unavailable" };
  }
  if (!input.hasServerConfig) {
    return { kind: "loading", reason: "config" };
  }
  if (input.operateAccess === "pending") {
    return { kind: "loading", reason: "permissions" };
  }
  if (input.operateAccess === "denied") {
    return { kind: "read-only" };
  }
  return { kind: "editable" };
}

export type ProviderAccountBillingFilter = "all" | "subscription" | "api" | "unknown";

/** Whether one account row matches the list's search text, provider and billing filters. */
export function providerAccountMatches(input: {
  readonly query: string;
  readonly driverFilter: string;
  readonly billingFilter: ProviderAccountBillingFilter;
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly driverLabel: string | undefined;
  readonly instance: ProviderInstanceConfig | undefined;
  readonly liveProvider: ServerProvider | undefined;
}): boolean {
  if (input.driverFilter !== "all" && input.driver !== input.driverFilter) return false;
  if (input.billingFilter !== "all") {
    const { billing } = resolveProviderAccountBilling({
      driver: input.driver,
      snapshot: input.liveProvider,
      config: input.instance,
    });
    if (billing !== input.billingFilter) return false;
  }
  const query = input.query.trim().toLocaleLowerCase();
  if (query === "") return true;
  return [
    input.instanceId,
    input.driver,
    input.driverLabel,
    input.instance?.displayName,
    input.liveProvider?.displayName,
    input.liveProvider?.auth.email,
    input.liveProvider?.auth.label,
  ].some((text) => text?.toLocaleLowerCase().includes(query) === true);
}
