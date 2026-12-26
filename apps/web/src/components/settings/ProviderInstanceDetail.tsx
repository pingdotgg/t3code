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
  managedInstanceLocks,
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
import {
  deriveProviderSettingsFields,
  type ProviderSettingsFieldModel,
} from "@t3tools/client-runtime/provider-settings-form";
import type { AcpRegistryUrlAuthAction } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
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
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { CopyIcon, MoreVertical } from "lucide-react";
import { type ReactNode, useState } from "react";
import { flushSync } from "react-dom";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { useManagedPolicy } from "../../state/managedPolicy";
import { ManagedControl, ManagedNotice } from "../ManagedPolicy";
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
  providerSetupStep,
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
import { SETTINGS_DETAIL_ICON_CLASS_NAME, SettingsDetailHead } from "./SettingsDetailHead";
import { SettingsNote } from "./SettingsNote";
import { SettingsStatusDot } from "./SettingsStatusDot";
import { useEnvironments } from "../../state/environments";
import { useScopedProjectName } from "./SettingsScopeContext";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { scrollToSettingsTarget, SettingsRow, SettingsSection } from "./settingsLayout";

const NO_PROJECTS: ReadonlyArray<{
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}> = [];

/** Divides rows that sit in one wrapper of a section. */
const FORM_ROWS = "*:not-first:border-t *:not-first:border-border/50";

/** Whether a field holds something other than what an empty one stands for. */
function isFieldChanged(config: unknown, field: ProviderSettingsFieldModel) {
  if (config === null || typeof config !== "object") return false;
  const value = (config as Record<string, unknown>)[field.key];
  if (value === undefined || value === null || value === "") return false;
  return typeof value === "boolean" ? value !== (field.defaultBooleanValue ?? false) : true;
}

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
    <div className="flex w-fit max-w-full min-w-0 items-center gap-1 rounded-md border border-border/60 py-0.5 ps-2 pe-0.5">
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
  badgeText,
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
  readonly badgeText: string | undefined;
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
  const scopedProjectName = useScopedProjectName();
  const projectName = projectOverride ? scopedProjectName : undefined;
  const { environments } = useEnvironments();
  const environment = environments.find((candidate) => candidate.environmentId === environmentId);
  // Accounts on two machines can share a name, so with more than one the page says whose it is.
  const machine =
    environment && environments.length > 1
      ? settingsScopeEnvironmentLabel(environment, environments)
      : undefined;
  const { name, enabled, tone, summary, versionLabel, version, ...view } = providerInstanceView(
    { instance, provider, projectOverride, isUpdateDispatching },
    m,
  );
  const { advisory, isReinstall, isUpdating, progress, problem, restartNotice, run } = version;
  const canRunUpdate = run !== null && onRunUpdate !== undefined;
  const strongAdvisory = view.hasCompatibilityWarning || isReinstall;
  // The account rows below offer the install or the sign-in.
  const setupStep = readOnly ? null : providerSetupStep(provider);
  const fixedByAccountRow = setupStep !== null;
  const accountId = `provider-instance-${instanceId}-account`;
  // A plain update needs no more than its button beside the version.
  const updatesFromHeader = canRunUpdate && !strongAdvisory && problem === null;
  const showsProblem =
    (tone === "warning" || tone === "danger") && !fixedByAccountRow && !isReinstall && !progress;
  const missing = showsProblem ? missingProviderProgram(provider, instance.config, m) : null;
  const problemDetail = missing?.detail ?? summary.detail;
  const urlAuthAction = provider?.auth.action;
  const email = provider?.auth.email?.trim();

  const managedPolicy = useManagedPolicy(environmentId);
  const instanceLocks = managedInstanceLocks(managedPolicy, instance.driver, m);
  const enableDenial = managedProviderEnableDenial(managedPolicy, instance.driver);
  const removalDenial =
    managedPolicy !== undefined &&
    isManagedSettingPath(managedPolicy, `providerInstances.${instanceId}`)
      ? gt`Managed by ${{ organization: managedPolicy.organization }}.`
      : undefined;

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
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const editCommand = () => {
    flushSync(() => setAdvancedOpen(true));
    scrollToSettingsTarget(`provider-instance-${instanceId}-binaryPath`, { highlight: false });
  };
  const variableCount = providerEnvironmentWithoutNames(
    instance.environment,
    environmentFieldNames,
  ).length;
  const configFields = driverOption
    ? deriveProviderSettingsFields(driverOption, instance.config ?? {}, m)
    : [];
  const signInFieldCount = configFields.filter((field) => field.signIn === true).length;
  const hasLaunchFields = configFields.length > signInFieldCount;
  const changedAdvanced = [
    ...(managedRuntime
      ? []
      : configFields
          .filter((field) => field.signIn !== true && isFieldChanged(instance.config, field))
          .map((field) => field.label)),
    ...(variableCount > 0
      ? [
          gt`${plural(
            { count: variableCount },
            {
              one: part`${{ count: variableCount }} environment variable`,
              other: part`${{ count: variableCount }} environment variables`,
            },
          )}`,
        ]
      : []),
  ];
  const nameSave = useSaveFeedback();
  const colorSave = useSaveFeedback();
  const usageSave = useSaveFeedback();
  const accountRows = account({
    signInKey: signInKey && { ...signInKey, onUse: () => setEnteringKey(true) },
    keyRow:
      signInKey && (enteringKey || keyVariable) ? (
        <ProviderSignInKeyRow
          signInKey={signInKey}
          variable={keyVariable}
          managedReason={
            instanceLocks?.wholeEnvironment || instanceLocks?.environmentNames.has(signInKey.name)
              ? instanceLocks.reason
              : undefined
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
  const driverLabel = driverOption?.label;
  const headBadges = [
    ...(driverLabel && !name.includes(driverLabel) ? [driverLabel] : []),
    ...(driverOption?.badgeLabel ? [driverOption.badgeLabel] : []),
  ];
  const appearanceTitle = readsUsage ? gt`Name and usage` : gt`Name and color`;

  return (
    <>
      <div className="flex flex-col gap-5">
        <SettingsDetailHead
          wideActions={projectName !== undefined}
          icon={
            <span className={cn(SETTINGS_DETAIL_ICON_CLASS_NAME, !enabled && "opacity-50")}>
              <ProviderTitleIcon instance={instance} badgeText={badgeText} large />
            </span>
          }
          name={
            headBadges.length > 0 ? (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <h1
                  dir="auto"
                  className="min-w-0 text-xl font-semibold tracking-tight text-foreground [overflow-wrap:anywhere] @lg/settings-page:text-2xl"
                >
                  {name}
                </h1>
                {headBadges.map((label) => (
                  <Badge key={label} variant="secondary" size="sm">
                    {label}
                  </Badge>
                ))}
              </div>
            ) : (
              name
            )
          }
          detail={
            <>
              <SettingsStatusDot tone={tone} />
              <div aria-live="polite" className="min-w-0 [overflow-wrap:anywhere]">
                <span className={enabled ? "font-medium text-foreground" : undefined}>
                  {progress ?? summary.headline}
                </span>
                {!accountRows && email && enabled && provider?.auth.status === "authenticated" ? (
                  <>
                    <span aria-hidden>, </span>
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
                    <span aria-hidden>, </span>
                    <span className="tabular-nums">{versionLabel}</span>
                  </>
                ) : null}
                {machine ? <span>{gt`, on ${{ environment: machine }}`}</span> : null}
              </div>
            </>
          }
          actions={
            <>
              {enabled && setupStep && accountRows && !progress ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => scrollToSettingsTarget(accountId)}
                >
                  {setupStep === "install" ? <T>Install</T> : <T>Sign in</T>}
                </Button>
              ) : null}
              {updatesFromHeader ? (
                <ProviderUpdateButton
                  label={run.label}
                  tooltip={advisory?.detail ?? advisory?.title}
                  isUpdating={isUpdating}
                  onRun={() => onRunUpdate(run.targetVersion)}
                />
              ) : null}
              {!readOnly && (onRemove || programActions.length > 0) ? (
                <ManagedControl reason={programActions.length > 0 ? undefined : removalDenial}>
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
                          disabled={removalDenial !== undefined}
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
              {projectName ? (
                <span className="max-w-64 text-end text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {gt`Use in ${{ project: projectName }}`}
                </span>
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
        <SettingsSection
          title={appearanceTitle}
          description={
            !projectOverride
              ? undefined
              : machine
                ? gt`This and everything below applies to every project on ${{ environment: machine }}.`
                : gt`This and everything below applies to every project.`
          }
        >
          <SettingsRow
            title={
              <>
                {gt({ context: "noun, display name" })`Name`}
                <SaveMark status={nameSave.status} />
              </>
            }
            control={
              <fieldset disabled={readOnly} className="w-full min-w-0">
                <DraftInput
                  id={`provider-instance-${instanceId}-display-name`}
                  aria-label={gt({ context: "noun, display name" })`Name`}
                  size="sm"
                  className="w-full min-w-0 @min-[32rem]/settings-row:w-52"
                  value={instance.displayName ?? ""}
                  onCommit={(value) =>
                    nameSave.track(onUpdate(withProviderDisplayName(instance, value)))
                  }
                  placeholder={driverOption?.label ?? gt`Provider name`}
                  spellCheck={false}
                />
              </fieldset>
            }
          />
          <SettingsRow
            title={
              <>
                <T>Color</T>
                <SaveMark status={colorSave.status} />
              </>
            }
            description={gt`Colors the initials on the logo, to tell accounts apart.`}
            control={
              <fieldset disabled={readOnly} className={readOnly ? "min-w-0 opacity-50" : "min-w-0"}>
                <ProviderAccentColorPicker
                  layout="swatches"
                  displayName={name}
                  value={normalizeProviderAccentColor(instance.accentColor)}
                  onCommit={(value) =>
                    colorSave.track(onUpdate(withProviderAccentColor(instance, value)))
                  }
                />
              </fieldset>
            }
          />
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
                  disabled={readOnly}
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

        <div className="flex flex-col gap-2 empty:hidden">
          {projectOverride && accountRows && !resolveProviderInstanceEnabled(instance) ? (
            <SettingsNote
              action={
                <ManagedControl reason={enableDenial}>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={readOnly}
                    onClick={() => void onUpdate(withProviderEnabled(instance, true))}
                  >
                    {gt({ context: "verb, enables a provider" })`Turn on`}
                  </Button>
                </ManagedControl>
              }
            >
              {gt`${{ provider: name }} is off for this environment. Turn it on there to install it or sign in.`}
            </SettingsNote>
          ) : null}

          {urlAuthAction && onAcceptUrlAuth ? (
            <SettingsNote
              tone="warning"
              title={<T>Sign in to continue</T>}
              action={
                <Button
                  render={
                    <a
                      href={urlAuthAction.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => onAcceptUrlAuth(urlAuthAction)}
                    />
                  }
                  size="sm"
                  variant="outline"
                >
                  <T>Continue authentication</T>
                </Button>
              }
            >
              <p>
                <InlineCodeText>{urlAuthAction.message}</InlineCodeText>
              </p>
              <code dir="ltr" className="font-mono break-all">
                {urlAuthAction.url}
              </code>
            </SettingsNote>
          ) : showsProblem ? (
            <SettingsNote
              tone={tone === "danger" ? "danger" : "warning"}
              title={<InlineCodeText>{missing?.title ?? summary.headline}</InlineCodeText>}
              action={
                missing && !readOnly ? (
                  <Button size="sm" variant="outline" onClick={editCommand}>
                    <T>Edit command</T>
                  </Button>
                ) : null
              }
            >
              {problemDetail ? (
                <p>
                  <InlineCodeText>{problemDetail}</InlineCodeText>
                </p>
              ) : null}
              {missing?.installCommand ? (
                <ManualCommand command={missing.installCommand} name={name} installs />
              ) : null}
            </SettingsNote>
          ) : null}

          {advisory && !updatesFromHeader ? (
            <SettingsNote
              // A version that works in part is worth knowing, not worth an alarm.
              tone={problem || isReinstall ? "warning" : "neutral"}
              role="status"
              title={advisory.title}
              action={
                canRunUpdate ? (
                  <ProviderUpdateButton
                    label={run.label}
                    isUpdating={isUpdating}
                    onRun={() => onRunUpdate(run.targetVersion)}
                  />
                ) : null
              }
            >
              {advisory.detail ? (
                <p>
                  <InlineCodeText>{advisory.detail}</InlineCodeText>
                </p>
              ) : null}
              {isReinstall && summary.detail ? (
                <p>
                  <InlineCodeText>{summary.detail}</InlineCodeText>
                </p>
              ) : null}
              {problem ? (
                <p>
                  <InlineCodeText>{problem}</InlineCodeText>
                </p>
              ) : null}
              {/* Shown where T3 Code can't run it, or its own try did not work. */}
              {advisory.updateCommand && (!canRunUpdate || problem) ? (
                <ManualCommand command={advisory.updateCommand} name={name} />
              ) : null}
            </SettingsNote>
          ) : null}

          {restartNotice ? (
            <SettingsNote role="status">
              <InlineCodeText>{restartNotice}</InlineCodeText>
            </SettingsNote>
          ) : null}

          {driverOption ? null : (
            <SettingsNote title={<T>Not supported</T>}>
              {(instance.driver === "grok" ? provider?.unavailableReason : undefined) ?? (
                <T>
                  This provider uses{" "}
                  <code className="text-foreground">
                    <Var>{String(instance.driver)}</Var>
                  </code>
                  , which this version of T3 Code doesn't include. Its settings are kept.
                </T>
              )}
            </SettingsNote>
          )}
        </div>

        <SettingsSection
          id={accountId}
          title={gt`Account`}
          hideTitle
          className="has-[>[data-slot=settings-group]:empty]:hidden"
        >
          {accountRows}
          {signInFieldCount > 0 && driverOption ? (
            <fieldset disabled={readOnly} className={cn("min-w-0", FORM_ROWS)}>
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
                readOnly={readOnly}
              />
            </fieldset>
          ) : null}
        </SettingsSection>
      </div>

      {driverOption !== undefined ? (
        <ProviderModelsSection
          canManageCustomModels={!readOnly}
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

      <SettingsSection
        title={gt({ context: "section of rarely changed provider settings" })`Advanced`}
        collapsible
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
        description={gt`Command, folders and environment variables`}
        summary={
          changedAdvanced.length > 0
            ? gt`Changed: ${{ settings: changedAdvanced.join(", ") }}`
            : undefined
        }
      >
        {managedRuntime || hasLaunchFields ? (
          <fieldset disabled={readOnly} className={cn("min-w-0", FORM_ROWS)}>
            {managedRuntime ??
              (driverOption ? (
                <ProviderSettingsForm
                  definition={driverOption}
                  part="launch"
                  value={instance.config}
                  idPrefix={`provider-instance-${instanceId}`}
                  onChange={(config) => onUpdate(withProviderConfig(instance, config))}
                  managed={
                    instanceLocks && {
                      keys: instanceLocks.configKeys,
                      reason: instanceLocks.reason,
                    }
                  }
                  environmentId={environmentId}
                  readOnly={readOnly}
                />
              ) : null)}
          </fieldset>
        ) : null}
        <div>
          {instanceLocks?.wholeEnvironment ? (
            <div className="pt-3">
              <ManagedNotice>{instanceLocks.reason}</ManagedNotice>
            </div>
          ) : null}
          {/* Disabled rather than inert, so a screen reader still reads the names and values. */}
          <fieldset
            disabled={readOnly || instanceLocks?.wholeEnvironment === true}
            className="min-w-0"
          >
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
          </fieldset>
        </div>
        {provider?.driver === "acpRegistry" ? (
          <AcpSessionManagementSection
            environmentId={environmentId}
            instanceId={instanceId}
            provider={provider}
            projects={acpProjects}
            readOnly={readOnly}
          />
        ) : null}
      </SettingsSection>
    </>
  );
}
