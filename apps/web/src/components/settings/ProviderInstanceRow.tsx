import { providerClients } from "@t3tools/client-runtime/provider-clients";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useMessages } from "gt-react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { InlineCodeText } from "./InlineCodeText";
import {
  type ProjectOverrideControl,
  ProviderEnableControl,
  providerInstanceView,
  providerSetupStep,
  ProviderTitleIcon,
  ProviderUpdateButton,
} from "./ProviderInstanceParts";
import { SettingsItem } from "./SettingsItem";

/** A provider in the list: how it is doing, its switch, and the next step when there is one. */
export function ProviderInstanceRow({
  environmentId,
  instanceId,
  instance,
  badgeText,
  provider,
  projectOverride,
  isUpdateDispatching,
  readOnly,
  onOpen,
  onUpdate,
  onRunUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly badgeText: string | undefined;
  readonly provider: ServerProvider | undefined;
  readonly projectOverride: ProjectOverrideControl | undefined;
  readonly isUpdateDispatching: boolean;
  readonly readOnly: boolean;
  readonly onOpen: () => void;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
  /** Undefined where this session can't change the provider. */
  readonly onRunUpdate: ((targetVersion: string | undefined) => void) | undefined;
}) {
  const m = useMessages();
  const { name, enabled, tone, summary, version, versionLabel } = providerInstanceView(
    { instance, provider, projectOverride, isUpdateDispatching },
    m,
  );
  const step = enabled ? providerSetupStep(provider) : null;
  const { run } = version;
  const headline = version.progress ?? summary.headline;
  // An account's own name need not say which provider it is.
  const brand = providerClients.get(instance.driver)?.label;
  const showsBrand = brand !== undefined && !name.includes(brand);
  const reason =
    version.progress !== null || step !== null
      ? null
      : (version.problem ?? (tone === "warning" || tone === "danger" ? summary.detail : null));
  const facts = [
    ...(run !== null && versionLabel ? [versionLabel] : []),
    ...(reason === null ? [] : [reason]),
  ];

  return (
    <SettingsItem
      data-settings-list-item={instanceId}
      icon={<ProviderTitleIcon instance={instance} badgeText={badgeText} />}
      name={name}
      muted={!enabled}
      badge={
        showsBrand ? (
          <Badge variant="secondary" size="sm">
            {brand}
          </Badge>
        ) : null
      }
      // The switch already says a provider is off, so only one in use has a status.
      status={enabled ? { tone } : undefined}
      detail={
        enabled ? (
          <>
            <span className="text-foreground/80">
              <InlineCodeText>{headline}</InlineCodeText>
            </span>
            {facts.length > 0 ? <InlineCodeText>{`, ${facts.join(", ")}`}</InlineCodeText> : null}
          </>
        ) : undefined
      }
      onOpen={onOpen}
      actions={
        <>
          {run !== null && onRunUpdate ? (
            <ProviderUpdateButton
              label={run.label}
              tooltip={version.advisory?.title}
              isUpdating={version.isUpdating}
              onRun={() => onRunUpdate(run.targetVersion)}
            />
          ) : null}
          {step !== null && !readOnly ? (
            <Button size="sm" variant="outline" onClick={onOpen}>
              {step === "install" ? <T>Install</T> : <T>Sign in</T>}
            </Button>
          ) : null}
          <ProviderEnableControl
            environmentId={environmentId}
            instance={instance}
            projectOverride={projectOverride}
            readOnly={readOnly}
            onUpdate={onUpdate}
          />
        </>
      }
    />
  );
}
