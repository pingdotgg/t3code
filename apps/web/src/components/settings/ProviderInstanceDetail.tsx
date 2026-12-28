import { usageAccessReadsSentence } from "@t3tools/client-runtime/state/usage-access";
import {
  readInstanceCustomModels,
  withCustomModels,
} from "@t3tools/client-runtime/custom-model-editor";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  nextProviderEnvironmentWithFieldSecret,
  nextProviderEnvironmentWithFieldValue,
  providerEnvironmentWithoutNames,
} from "@t3tools/client-runtime/provider-environment-variables";
import {
  canManageProviderAccount,
  managedInstanceLocks,
  managedInstanceReason,
  managedProviderEnableDenial,
  withGenericProviderEnvironment,
  withProviderAccentColor,
  withProviderConfig,
  withProviderDisplayName,
  withProviderEnabled,
  withProviderEnvironment,
  missingProviderProgram,
  signInKeyText,
} from "@t3tools/client-runtime/provider-instance-settings";
import { providerModelsForDisplay } from "@t3tools/client-runtime/provider-models";
import type { AcpRegistryUrlAuthAction } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpCircleIcon,
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  LogInIcon,
  MoreVertical,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { useManagedPolicy } from "../../state/managedPolicy";
import { ManagedControl, ManagedNotice } from "../ManagedPolicy";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { PROVIDER_PRESENTATION } from "../usage/usageProviders";
import { AcpSessionManagementSection } from "./AcpSessionManagementSection";
import {
  type CustomModelSave,
  customModelsKey,
  pendingCustomModelSaves,
  settleCustomModelSave,
} from "./customModelSaves.logic";
import { InlineCodeText } from "./InlineCodeText";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import {
  ProviderSignInKeyRow,
  ProviderEnvironmentSection,
  readProviderEnvironmentVariable,
} from "./ProviderEnvironmentSection";
import {
  type ProjectOverrideControl,
  ProviderEnableControl,
  providerInstanceView,
  ProviderTitleIcon,
  ProviderUpdateButton,
} from "./ProviderInstanceParts";
import { ProviderModelsSection } from "./ProviderModelsSection";
import type { SignInKeyChoice } from "./ProviderAuthenticationSection";
import { ProviderSettingsForm } from "./ProviderSettingsForm";
import type { ProviderMenuAction } from "./ProviderSetupSection";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SaveMark, useSaveFeedback } from "./SaveFeedback";
import type { SecretSource } from "./SecretSourceInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const NO_PROJECTS: ReadonlyArray<{
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}> = [];

/** A command to run by hand, with its copy button. */
function ManualCommand({
  command,
  name,
  installs = false,
}: {
  readonly command: string;
  readonly name: string;
  readonly installs?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { copyToClipboard } = useCopyToClipboard<void>({
    onCopy: () => {
      toastManager.add({
        type: "success",
        title: installs
          ? gt`${{ provider: name }} install command copied`
          : gt`${{ provider: name }} update command copied`,
        description: installs
          ? gt`Run it in a terminal, then refresh.`
          : gt`Run it in a terminal when you are ready to update.`,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: installs
            ? gt`Could not copy ${{ provider: name }} install command`
            : gt`Could not copy ${{ provider: name }} update command`,
          description: thrownErrorMessage(error, m) ?? error.message,
        }),
      );
    },
  });
  return (
    <div className="flex w-fit max-w-full min-w-0 items-center gap-1 rounded-md border border-border/70 bg-background/60 py-0.5 pr-0.5 pl-2">
      <code dir="ltr" className="min-w-0 truncate font-mono text-xs text-foreground">
        {command}
      </code>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            onClick={() => copyToClipboard(command)}
            aria-label={installs ? gt`Copy install command` : gt`Copy update command`}
          >
            <CopyIcon />
          </Button>
        }
        label={gt`Copy command`}
      />
    </div>
  );
}

/**
 * Every custom model save writes the whole list, so the next edit starts from the last list sent
 * until the config stream echoes it, which can land before or after the save's reply.
 */
function useCustomModelSaves(
  stored: ReadonlyArray<CustomModelDefinition>,
  save: (next: ReadonlyArray<CustomModelDefinition>) => Promise<boolean>,
) {
  const [saves, setSaves] = useState<ReadonlyArray<CustomModelSave>>([]);
  const storedKey = customModelsKey(stored);
  const [previousStoredKey, setPreviousStoredKey] = useState(storedKey);
  if (previousStoredKey !== storedKey) {
    setPreviousStoredKey(storedKey);
    // Unchanged contents can match a queued restore, so only a stream change can be an echo.
    setSaves((list) => pendingCustomModelSaves(list, storedKey));
  }
  const current = saves.at(-1)?.models ?? stored;
  const update = useStableCallback(async (next: ReadonlyArray<CustomModelDefinition>) => {
    const sent: CustomModelSave = { models: next, key: customModelsKey(next) };
    setSaves((list) => [...list, sent]);
    const saved = await save(next);
    setSaves((list) => settleCustomModelSave(list, sent, saved));
    return saved;
  });
  return [current, update] as const;
}

/** Everything about one provider: how it is doing, its account, how it starts, and its models. */
export function ProviderInstanceDetail({
  environmentId,
  instanceId,
  instance,
  driverOption,
  provider,
  readOnly,
  canWriteSettings,
  projectOverride,
  secretSources,
  account,
  managedRuntime,
  acpProjects = NO_PROJECTS,
  hiddenModels,
  favoriteModels,
  modelOrder,
  isUpdateDispatching,
  onUpdate,
  onRemove,
  programActions,
  onRunUpdate,
  onAcceptUrlAuth,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onToggleFavorite,
  onModelOrderChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  /** Undefined for a driver this build does not know: its configuration is only preserved. */
  readonly driverOption: ProviderClientDefinition | undefined;
  readonly provider: ServerProvider | undefined;
  readonly readOnly: boolean;
  readonly canWriteSettings: boolean;
  readonly projectOverride: ProjectOverrideControl | undefined;
  readonly secretSources: ReadonlyArray<SecretSource>;
  /** Rows that install the provider or manage its account. */
  readonly account: (key: {
    readonly signInKey: SignInKeyChoice | undefined;
    /** Shown in place of the account while a key is used instead. */
    readonly keyRow: ReactNode;
    /** View only, or pinned by the policy, which still allows signing in. */
    readonly settingsLocked: boolean;
  }) => ReactNode;
  /** Replaces the launch fields where T3 Code manages the runtime itself. */
  readonly managedRuntime: ReactNode;
  readonly acpProjects?: typeof NO_PROJECTS | undefined;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  /** This client asked for an update whose answer is still out. */
  readonly isUpdateDispatching: boolean;
  readonly onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>;
  /** Undefined when there is nothing to remove: a built-in provider with no saved settings. */
  readonly onRemove: { readonly kind: "remove" | "reset"; readonly run: () => void } | undefined;
  /** Reinstalls or removes the provider's program. */
  readonly programActions: ReadonlyArray<ProviderMenuAction>;
  /** Undefined where this session can't change the provider. */
  readonly onRunUpdate: ((targetVersion: string | undefined) => void) | undefined;
  readonly onAcceptUrlAuth: ((action: AcpRegistryUrlAuthAction) => void) | undefined;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => Promise<boolean>;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onToggleFavorite: (model: string) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { name, enabled, tone, summary, versionLabel, version, ...view } = providerInstanceView(
    { instance, provider, projectOverride, isUpdateDispatching },
    m,
  );
  const { advisory, isReinstall, isUpdating, progress, problem, restartNotice, run } = version;
  const canRunUpdate = run !== null && onRunUpdate !== undefined;
  const strongAdvisory = view.hasCompatibilityWarning || isReinstall;
  // The account rows below offer the install or the sign-in.
  const fixedByAccountRow =
    !readOnly &&
    provider !== undefined &&
    (provider.installed
      ? provider.auth.status === "unauthenticated" && canManageProviderAccount(provider)
      : provider.setup?.canInstall === true);
  const showsProblem =
    (tone === "warning" || tone === "danger") && !fixedByAccountRow && !isReinstall && !progress;
  const missing = showsProblem ? missingProviderProgram(provider, instance.config, m) : null;
  const problemDetail = missing?.detail ?? summary.detail;
  const urlAuthAction = provider?.auth.action;
  const email = provider?.auth.email?.trim();

  const managedPolicy = useManagedPolicy(environmentId);
  const instanceLocks = managedInstanceLocks(managedPolicy, instance.driver, m);
  const enableDenial = managedProviderEnableDenial(managedPolicy, instance.driver);
  const managedReason = managedInstanceReason(managedPolicy, instanceId, m);
  const settingsLocked = readOnly || managedReason !== undefined;

  const [customModels, updateCustomModels] = useCustomModelSaves(
    readInstanceCustomModels(instance),
    (next) => onUpdate(withCustomModels(instance, next)),
  );
  const readsUsage = Object.values(PROVIDER_PRESENTATION).some(
    (presentation) => presentation.driverKind === instance.driver,
  );
  const signInKey = driverOption?.signInKey && signInKeyText(driverOption.signInKey, m);
  const keyVariable =
    signInKey && readProviderEnvironmentVariable(instance.environment, signInKey.name);
  const [enteringKey, setEnteringKey] = useState(false);
  const environmentFieldNames = new Set(signInKey ? [signInKey.name] : []);
  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) =>
    onUpdate(withProviderEnvironment(instance, environment));
  const nameSave = useSaveFeedback();
  const usageSave = useSaveFeedback();
  const accountRows = account({
    settingsLocked,
    signInKey: signInKey && {
      ...signInKey,
      disabled: settingsLocked,
      onUse: () => setEnteringKey(true),
    },
    keyRow:
      signInKey && (enteringKey || keyVariable) ? (
        <ProviderSignInKeyRow
          signInKey={signInKey}
          variable={keyVariable}
          managedReason={
            managedReason ??
            (instanceLocks?.wholeEnvironment || instanceLocks?.environmentNames.has(signInKey.name)
              ? instanceLocks.reason
              : undefined)
          }
          readOnly={readOnly}
          secretSources={secretSources}
          environmentId={environmentId}
          onChange={(value) =>
            updateEnvironment(
              nextProviderEnvironmentWithFieldValue(instance.environment, signInKey, value),
            )
          }
          onSecretChange={(secret) =>
            updateEnvironment(
              nextProviderEnvironmentWithFieldSecret(instance.environment, signInKey, secret),
            )
          }
          onClose={() => {
            setEnteringKey(false);
            if (keyVariable === undefined) return;
            return updateEnvironment(
              providerEnvironmentWithoutNames(instance.environment, new Set([signInKey.name])),
            );
          }}
        />
      ) : undefined,
  });
  const inertWhen = (locked: boolean) => ({
    inert: locked,
    "aria-disabled": locked || undefined,
    className: locked ? "opacity-50 select-none" : undefined,
  });
  const inertWhenLocked = inertWhen(settingsLocked);
  // Without a form, the section holds text such as the managed runtime's paths, which stay copyable.
  const hasLaunchForm = !managedRuntime && driverOption !== undefined;
  const launchLocked = hasLaunchForm ? settingsLocked : readOnly;
  const environmentLocked =
    instanceLocks?.wholeEnvironment === true || (settingsLocked && !launchLocked);

  return (
    <>
      <header className="flex items-center gap-3 px-3 sm:px-4">
        <ProviderTitleIcon instance={instance} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 dir="auto" className="truncate text-base font-semibold text-foreground">
              {name}
            </h2>
            {driverOption?.badgeLabel ? (
              <Badge variant="warning" size="sm" className="shrink-0">
                {driverOption.badgeLabel}
              </Badge>
            ) : null}
          </div>
          <div aria-live="polite" className="text-xs text-muted-foreground">
            <span>{progress ?? summary.headline}</span>
            {!accountRows && email && enabled && provider?.auth.status === "authenticated" ? (
              <>
                <span aria-hidden> · </span>
                <RedactedSensitiveText
                  value={email}
                  ariaLabel={gt`Toggle account email visibility`}
                  revealTooltip={gt`Click to reveal email`}
                  hideTooltip={gt`Click to hide email`}
                  className="inline-block max-w-full truncate align-bottom"
                />
              </>
            ) : null}
            {versionLabel ? (
              <>
                <span aria-hidden> · </span>
                <span className="tabular-nums">{versionLabel}</span>
              </>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!readOnly && (onRemove || programActions.length > 0) ? (
            <ManagedControl reason={programActions.length > 0 ? undefined : managedReason}>
              <Menu>
                <SharedTooltipTrigger
                  render={
                    <MenuTrigger
                      render={
                        <Button
                          size="icon-sm"
                          variant="ghost-muted"
                          aria-label={gt`More actions for ${{ name }}`}
                        />
                      }
                    />
                  }
                  label={gt`More actions`}
                >
                  <MoreVertical />
                </SharedTooltipTrigger>
                <MenuPopup align="end">
                  {programActions.map(({ label, destructive, disabled, run }) => (
                    <MenuItem
                      key={label}
                      variant={destructive ? "destructive" : "default"}
                      disabled={disabled}
                      onClick={run}
                    >
                      {label}
                    </MenuItem>
                  ))}
                  {programActions.length > 0 && onRemove ? <MenuSeparator /> : null}
                  {onRemove ? (
                    <MenuItem
                      variant="destructive"
                      disabled={managedReason !== undefined}
                      onClick={onRemove.run}
                    >
                      {onRemove.kind === "remove" ? (
                        <T>Remove provider</T>
                      ) : (
                        <T>Reset to defaults</T>
                      )}
                    </MenuItem>
                  ) : null}
                </MenuPopup>
              </Menu>
            </ManagedControl>
          ) : null}
          <ProviderEnableControl
            environmentId={environmentId}
            instance={instance}
            projectOverride={projectOverride}
            readOnly={readOnly}
            managedReason={managedReason}
            onUpdate={onUpdate}
          />
        </div>
      </header>

      <div className="space-y-3 px-3 empty:hidden sm:px-4">
        {managedReason ? <ManagedNotice>{managedReason}</ManagedNotice> : null}
        {projectOverride ? (
          <p className="text-xs text-muted-foreground">
            <T>
              The switch applies to this project. Everything below applies to the whole environment.
            </T>
          </p>
        ) : null}

        {projectOverride && accountRows && !resolveProviderInstanceEnabled(instance) ? (
          <Alert variant="info" role="note">
            <InfoIcon />
            <AlertDescription>
              {gt`${{ provider: name }} is off for this environment. Turn it on there to install it or sign in.`}
            </AlertDescription>
            <AlertAction>
              <ManagedControl reason={managedReason ?? enableDenial}>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={readOnly}
                  onClick={() => void onUpdate(withProviderEnabled(instance, true))}
                >
                  {gt({ context: "verb, enables a provider" })`Turn on`}
                </Button>
              </ManagedControl>
            </AlertAction>
          </Alert>
        ) : null}

        {urlAuthAction && onAcceptUrlAuth ? (
          <Alert variant="warning">
            <LogInIcon />
            <AlertTitle>
              <T>Sign in to continue</T>
            </AlertTitle>
            <AlertDescription>
              <p>
                <InlineCodeText>{urlAuthAction.message}</InlineCodeText>
              </p>
              <code dir="ltr" className="font-mono text-xs break-all">
                {urlAuthAction.url}
              </code>
            </AlertDescription>
            <AlertAction>
              <Button
                render={
                  <a
                    href={urlAuthAction.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => onAcceptUrlAuth(urlAuthAction)}
                  />
                }
                size="xs"
                variant="outline"
              >
                <ExternalLinkIcon />
                <T>Continue authentication</T>
              </Button>
            </AlertAction>
          </Alert>
        ) : showsProblem ? (
          <Alert variant={tone === "danger" ? "error" : "warning"} controlAlignment="first-line">
            <AlertTriangleIcon />
            <AlertTitle>
              <span className="text-foreground [overflow-wrap:anywhere]">
                <InlineCodeText>{missing?.title ?? summary.headline}</InlineCodeText>
              </span>
            </AlertTitle>
            {problemDetail ? (
              <AlertDescription>
                <p className="text-muted-foreground [overflow-wrap:anywhere]">
                  <InlineCodeText>{problemDetail}</InlineCodeText>
                </p>
                {missing?.installCommand ? (
                  <ManualCommand command={missing.installCommand} name={name} installs />
                ) : null}
              </AlertDescription>
            ) : null}
            {missing && !settingsLocked ? (
              <AlertAction>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    document.getElementById(`provider-instance-${instanceId}-binaryPath`)?.focus()
                  }
                >
                  <T>Edit command</T>
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        ) : null}

        {advisory ? (
          <Alert variant={strongAdvisory ? "warning" : "info"} role="status">
            {strongAdvisory ? (
              <AlertTriangleIcon />
            ) : advisory.checkFailed ? (
              <InfoIcon />
            ) : (
              <ArrowUpCircleIcon />
            )}
            <AlertTitle>{advisory.title}</AlertTitle>
            <AlertDescription>
              {advisory.detail ? (
                <p className="[overflow-wrap:anywhere]">
                  <InlineCodeText>{advisory.detail}</InlineCodeText>
                </p>
              ) : null}
              {isReinstall && summary.detail ? (
                <p className="text-xs [overflow-wrap:anywhere]">
                  <InlineCodeText>{summary.detail}</InlineCodeText>
                </p>
              ) : null}
              {problem ? (
                <p className="text-warning [overflow-wrap:anywhere]">
                  <InlineCodeText>{problem}</InlineCodeText>
                </p>
              ) : null}
              {/* Shown where T3 Code can't run it, or its own try did not work. */}
              {advisory.updateCommand && (!canRunUpdate || problem) ? (
                <ManualCommand command={advisory.updateCommand} name={name} />
              ) : null}
            </AlertDescription>
            {canRunUpdate ? (
              <AlertAction>
                <ProviderUpdateButton
                  label={run.label}
                  isUpdating={isUpdating}
                  onRun={() => onRunUpdate(run.targetVersion)}
                />
              </AlertAction>
            ) : null}
          </Alert>
        ) : null}

        {restartNotice ? (
          <Alert variant="info" role="status">
            <InfoIcon />
            <AlertDescription>
              <p className="[overflow-wrap:anywhere]">
                <InlineCodeText>{restartNotice}</InlineCodeText>
              </p>
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      <SettingsSection
        title={gt`Account`}
        hideTitle
        className="has-[>[data-slot=settings-group]:empty]:hidden"
      >
        {accountRows}
        {driverOption ? (
          <div {...inertWhenLocked} className={cn("empty:hidden", inertWhenLocked.className)}>
            <ProviderSettingsForm
              definition={driverOption}
              part="signIn"
              value={instance.config}
              idPrefix={`provider-instance-${instanceId}`}
              onChange={(config) => onUpdate(withProviderConfig(instance, config))}
              managed={
                instanceLocks && { keys: instanceLocks.configKeys, reason: instanceLocks.reason }
              }
              environmentId={environmentId}
            />
          </div>
        ) : null}
        {readsUsage ? (
          <SettingsRow
            title={
              <>
                <T>Show in Usage</T>
                <SaveMark status={usageSave.status} />
              </>
            }
            description={usageAccessReadsSentence(instance.driver, m)}
            control={
              <Switch
                checked={instance.usageAccess === "allowed"}
                disabled={settingsLocked}
                onCheckedChange={(checked) =>
                  usageSave.track(
                    onUpdate({ ...instance, usageAccess: checked ? "allowed" : "denied" }),
                  )
                }
                aria-label={gt`Show ${{ provider: name }} in Usage`}
              />
            }
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title={gt`Launch settings`} {...inertWhen(launchLocked)}>
        {managedRuntime ??
          (driverOption ? (
            <ProviderSettingsForm
              definition={driverOption}
              part="launch"
              value={instance.config}
              idPrefix={`provider-instance-${instanceId}`}
              onChange={(config) => onUpdate(withProviderConfig(instance, config))}
              managed={
                instanceLocks && { keys: instanceLocks.configKeys, reason: instanceLocks.reason }
              }
              environmentId={environmentId}
            />
          ) : (
            <SettingsRow
              title={gt`Not supported`}
              description={
                (instance.driver === "grok" ? provider?.unavailableReason : undefined) ?? (
                  <T>
                    This provider uses{" "}
                    <code className="text-foreground">
                      <Var>{String(instance.driver)}</Var>
                    </code>
                    , which this version of T3 Code doesn't include. Its settings are kept.
                  </T>
                )
              }
            />
          ))}
        <div inert={environmentLocked}>
          {instanceLocks?.wholeEnvironment ? (
            <div className="px-3 pt-3 sm:px-4">
              <ManagedNotice>{instanceLocks.reason}</ManagedNotice>
            </div>
          ) : null}
          <div className={environmentLocked ? "opacity-50" : undefined}>
            <ProviderEnvironmentSection
              environment={providerEnvironmentWithoutNames(
                instance.environment,
                environmentFieldNames,
              )}
              onChange={(environment) =>
                onUpdate(
                  withGenericProviderEnvironment(instance, environmentFieldNames, environment),
                )
              }
              secretSources={secretSources}
              environmentId={environmentId}
              managed={
                instanceLocks && {
                  names: instanceLocks.environmentNames,
                  reason: instanceLocks.reason,
                }
              }
            />
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title={gt`Appearance`}>
        <SettingsRow
          title={
            <>
              <T>Display name</T>
              <SaveMark status={nameSave.status} />
            </>
          }
          description={gt`Shown in the model picker and in threads.`}
          control={
            <div
              {...inertWhenLocked}
              className={cn(
                "flex w-full min-w-0 items-center justify-end gap-2 @min-[32rem]/settings-row:w-auto",
                inertWhenLocked.className,
              )}
            >
              <ProviderAccentColorPicker
                layout="inline"
                displayName={name}
                value={normalizeProviderAccentColor(instance.accentColor)}
                onCommit={(value) =>
                  nameSave.track(onUpdate(withProviderAccentColor(instance, value)))
                }
              />
              <DraftInput
                id={`provider-instance-${instanceId}-display-name`}
                aria-label={gt`Display name`}
                size="sm"
                className="min-w-0 flex-1 @min-[32rem]/settings-row:w-56"
                value={instance.displayName ?? ""}
                onCommit={(value) =>
                  nameSave.track(onUpdate(withProviderDisplayName(instance, value)))
                }
                placeholder={driverOption?.label ?? gt`Provider name`}
                spellCheck={false}
              />
            </div>
          }
        />
      </SettingsSection>

      {provider?.driver === "acpRegistry" ? (
        <AcpSessionManagementSection
          environmentId={environmentId}
          instanceId={instanceId}
          provider={provider}
          projects={acpProjects}
          readOnly={readOnly}
        />
      ) : null}

      {driverOption !== undefined ? (
        <ProviderModelsSection
          canManageCustomModels={!settingsLocked}
          canWritePreferences={canWriteSettings}
          instanceId={instanceId}
          driverKind={isProviderDriverKind(instance.driver) ? instance.driver : null}
          models={providerModelsForDisplay(provider?.models, customModels)}
          customModels={customModels}
          hiddenModels={hiddenModels}
          favoriteModels={favoriteModels}
          modelOrder={modelOrder}
          onChange={updateCustomModels}
          onHiddenModelsChange={onHiddenModelsChange}
          onFavoriteModelsChange={onFavoriteModelsChange}
          onToggleFavorite={onToggleFavorite}
          onModelOrderChange={onModelOrderChange}
        />
      ) : null}
    </>
  );
}
