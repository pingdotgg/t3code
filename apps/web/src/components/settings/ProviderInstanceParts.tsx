import { type MessageResolver } from "../../i18n/messages";
import {
  canManageProviderAccount,
  isProviderSwitchFixed,
  managedProviderEnableDenial,
  providerInstanceName,
  readProviderConfigText,
  withProviderEnabled,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  getProviderInstanceSummary,
  installedProviderVersion,
  providerStatusTone,
} from "@t3tools/client-runtime/provider-status";
import {
  hasProviderCompatibilityWarning,
  providerVersionState,
} from "@t3tools/client-runtime/provider-update";
import {
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";
import { CheckIcon, LayersIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { normalizeProviderAccentColor, providerInstanceEntriesFor } from "../../providerInstances";
import { useManagedPolicy } from "../../state/managedPolicy";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ManagedControl } from "../ManagedPolicy";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { useScopedProjectName } from "./SettingsScopeContext";
import { SettingResetButton } from "./settingsLayout";

export interface ProjectOverrideControl {
  readonly overridden: boolean;
  readonly mixed: boolean;
  readonly effectiveEnabled: boolean;
  readonly disabled: boolean;
  /** Why this environment cannot take a choice for the project. */
  readonly denial: string | undefined;
  readonly onChange: (next: boolean) => void;
  readonly onReset: () => void;
}

/** What the provider list and the open provider both say about it. */
export function providerInstanceView(
  {
    instance,
    provider,
    projectOverride,
    isUpdateDispatching,
  }: {
    readonly instance: ProviderInstanceConfig;
    readonly provider: ServerProvider | undefined;
    readonly projectOverride:
      | Pick<ProjectOverrideControl, "effectiveEnabled" | "mixed">
      | undefined;
    readonly isUpdateDispatching: boolean;
  },
  resolve: MessageResolver,
) {
  const switchedOn = projectOverride?.effectiveEnabled ?? resolveProviderInstanceEnabled(instance);
  // On in some of a project's checkouts still runs there, so its status shows.
  const enabled = switchedOn || projectOverride?.mixed === true;
  return {
    name: providerInstanceName(instance),
    switchedOn,
    enabled,
    tone: providerStatusTone(provider, enabled),
    summary: getProviderInstanceSummary(provider, enabled, resolve),
    versionLabel: installedProviderVersion(provider),
    version: providerVersionState(provider, { enabled, dispatching: isUpdateDispatching }, resolve),
    hasCompatibilityWarning: enabled && hasProviderCompatibilityWarning(provider),
  };
}

/** What the account rows offer next, or null when nothing is missing. */
export function providerSetupStep(
  provider: ServerProvider | undefined,
): "install" | "signIn" | null {
  if (provider === undefined) return null;
  if (!provider.installed) return provider.setup?.canInstall === true ? "install" : null;
  return provider.auth.status === "unauthenticated" && canManageProviderAccount(provider)
    ? "signIn"
    : null;
}

/** Each account's initials as the model picker shows them, for the accounts that have any. */
export function providerBadgeTexts(
  providers: ReadonlyArray<ServerProvider>,
  settings: Parameters<typeof providerInstanceEntriesFor>[1],
): ReadonlyMap<string, string> {
  const entries = providerInstanceEntriesFor(providers, settings, null);
  return new Map(
    entries
      .filter((entry) => shouldShowInstanceBadge(entry, entries))
      .map((entry) => [entry.instanceId, resolveProviderInstanceInitials(entry, entries)]),
  );
}

export function ProviderTitleIcon({
  instance,
  badgeText,
  large = false,
}: {
  readonly instance: ProviderInstanceConfig;
  /** The initials the model picker gives this account, or undefined where it shows none. */
  readonly badgeText?: string | undefined;
  readonly large?: boolean;
}) {
  const accentColor = normalizeProviderAccentColor(instance.accentColor);
  const local = readProviderConfigText(instance.config, "source") === "local";
  return (
    <ProviderInstanceIcon
      driverKind={instance.driver}
      displayName={providerInstanceName(instance)}
      accentColor={accentColor}
      acpRegistryAgentId={
        local ? undefined : (readProviderConfigText(instance.config, "agentId") ?? undefined)
      }
      acpRegistryIconUrl={
        local
          ? undefined
          : (readProviderConfigText(instance.config, "registryIconUrl") ?? undefined)
      }
      showBadge={badgeText !== undefined || accentColor !== undefined}
      badgeText={badgeText}
      indicatorBackground="var(--background)"
      className={large ? "size-7" : "size-5"}
      iconClassName={cn("text-foreground", large ? "size-7" : "size-5")}
    />
  );
}

export function ProviderUpdateButton({
  label,
  tooltip,
  isUpdating,
  onRun,
}: {
  readonly label: string;
  readonly tooltip?: string | undefined;
  readonly isUpdating: boolean;
  readonly onRun: () => void;
}) {
  const gt = useGT();
  const button = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      aria-busy={isUpdating}
      disabled={isUpdating}
      onClick={onRun}
    >
      {isUpdating ? <Spinner /> : null}
      {isUpdating ? gt`Updating` : label}
    </Button>
  );
  return tooltip === undefined || isUpdating ? (
    button
  ) : (
    <SharedTooltipTrigger render={button} label={tooltip} />
  );
}

function ProjectOverrideInheritance({
  projectEnabled,
  deviceEnabled,
}: {
  /** Null when the project's checkouts disagree. */
  readonly projectEnabled: boolean | null;
  readonly deviceEnabled: boolean;
}) {
  const gt = useGT();
  const layers = [
    {
      key: "project",
      label: gt({ context: "settings layer" })`Project`,
      enabled: projectEnabled,
      effective: true,
    },
    {
      key: "device",
      label: gt({ context: "settings layer" })`Device`,
      enabled: deviceEnabled,
      effective: false,
    },
  ];
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={gt`Overridden for this project. Show where this value comes from`}
              />
            }
          />
        }
        label={<T>Overridden for this project</T>}
      >
        <LayersIcon className="size-3 text-foreground" />
      </SharedTooltipTrigger>
      <PopoverPopup align="end" width="md" padding="none">
        <ol role="list" className="px-3 py-2.5 text-sm">
          {layers.map((layer) => (
            <li
              key={layer.key}
              className={cn(
                "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                layer.effective && "bg-foreground/[0.06]",
              )}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.label}
              </span>
              <span
                className={cn(
                  "flex items-center gap-1.5",
                  layer.effective ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.enabled === null
                  ? gt({ context: "values differ across targets" })`Mixed`
                  : layer.enabled
                    ? gt({ context: "setting state" })`On`
                    : gt({ context: "setting state" })`Off`}
                {layer.effective ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-foreground" />
                ) : (
                  <span aria-hidden className="size-3.5 shrink-0" />
                )}
              </span>
            </li>
          ))}
        </ol>
      </PopoverPopup>
    </Popover>
  );
}

/** Turns the provider on or off, for the selected project when there is one. */
export function ProviderEnableControl({
  environmentId,
  instance,
  projectOverride,
  readOnly,
  onUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly instance: ProviderInstanceConfig;
  readonly projectOverride: ProjectOverrideControl | undefined;
  readonly readOnly: boolean;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
}) {
  const gt = useGT();
  const denial = managedProviderEnableDenial(useManagedPolicy(environmentId), instance.driver);
  const name = providerInstanceName(instance);
  const deviceEnabled = resolveProviderInstanceEnabled(instance);
  const switchedOn = projectOverride?.effectiveEnabled ?? deviceEnabled;
  const mixed = projectOverride?.mixed === true;
  const projectName = useScopedProjectName();
  return (
    <span className="flex shrink-0 items-center gap-1">
      {projectOverride?.overridden ? (
        <span className="flex items-center">
          <ProjectOverrideInheritance
            projectEnabled={mixed ? null : switchedOn}
            deviceEnabled={deviceEnabled}
          />
          <SettingResetButton
            ariaLabel={gt`Reset ${{ provider: name }} enablement to default`}
            tooltip={gt`Reset to the device setting`}
            disabled={projectOverride.disabled}
            onClick={projectOverride.onReset}
          />
        </span>
      ) : null}
      {/* The policy refuses switching it on; switching it off stays the user's call. */}
      <ManagedControl
        reason={projectOverride?.denial ?? (switchedOn || mixed ? undefined : denial)}
      >
        <Switch
          checked={switchedOn}
          mixed={mixed}
          disabled={
            isProviderSwitchFixed(instance.driver) ||
            (projectOverride ? projectOverride.disabled : readOnly)
          }
          onCheckedChange={(checked) => {
            const next = checked && denial === undefined;
            if (projectOverride) projectOverride.onChange(next);
            else void onUpdate(withProviderEnabled(instance, next));
          }}
          aria-label={
            projectOverride && projectName
              ? gt`Use ${{ provider: name }} in ${{ project: projectName }}`
              : gt`Enable ${{ provider: name }}`
          }
        />
      </ManagedControl>
    </span>
  );
}
