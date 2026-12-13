import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  SandboxEntry,
  SandboxStatusInput,
  SandboxStatusResult,
} from "@t3tools/contracts";
import {
  clearProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import { useNavigate } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BoxIcon,
  CheckIcon,
  ChevronDownIcon,
  LoaderCircleIcon,
  MoonIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  ScaleIcon,
  ServerIcon,
  Trash2Icon,
} from "lucide-react";
import { memo, useState } from "react";

import type { DraftSandboxTarget } from "../composerDraftStore";
import { isConfirmDialogActive } from "../confirmDialog";
import { environmentCatalog } from "../connection/catalog";
import type { AddProjectTarget } from "../hooks/useAddProjectTargets";
import { updateClientSettings, useClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { shortcutLabelForCommand } from "../keybindings";
import { readLocalApi } from "../localApi";
import {
  invalidateSandboxStatus,
  matchSandboxConnectedEnvironment,
  sandboxEnvironment,
  useLastCreatedSandboxName,
  useLastSandboxProfile,
  useSandboxDefaultProfileOverride,
  useSandboxSleepStates,
} from "../state/sandbox";
import {
  extractSandboxNameFromCatalogEntry,
  formatSandboxDisplayLabel,
  isSandboxCatalogEntry,
  type SandboxSleepState,
} from "../state/sandbox.logic";
import { readEnvironment, useEnvironmentDisplayLabels } from "../state/environments";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { cn } from "~/lib/utils";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import {
  normalizeDraftSandboxTarget,
  partitionConsolidatedTargets,
  rankSandboxesForProject,
  repoMatchesSandbox,
  resolveDefaultRunTargetPanelView,
  resolveEffectiveDefaultProfile,
  resolveEffectiveProfile,
  resolveRunTargetTriggerSummary,
  resolveSandboxLaunchTriggerLabel,
  resolveSandboxTargetExplicitBranch,
  type SandboxLaunchTriggerState,
  validateDraftSandboxName,
} from "./BranchToolbarSandboxSelector.logic";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { ComposerControl, ComposerControlIcon } from "./chat/ComposerControl";
import { ThreadDetailsControl } from "./chat/ThreadDetailsControl";
import { composerFloatingLayerProps } from "./chat/composerEventScope";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./chat/threadDetailsPanelStyles";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Toggle, ToggleGroup } from "./ui/toggle-group";
import { stackedThreadToast, toastManager } from "./ui/toast";

type RunTargetPanelView = "targets" | "new";

const EMPTY_SANDBOX_STATUS_INPUT: SandboxStatusInput = {};

export interface BranchToolbarRunTargetSelectorProps {
  readonly environmentId: EnvironmentId;
  readonly isSandboxEnvironment?: boolean | undefined;
  readonly sandboxHostEnvironmentId: EnvironmentId;
  readonly sandboxHostProjectId?: ProjectId | undefined;
  readonly projectCwd?: string | null | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly availableEnvironments: readonly EnvironmentOption[];
  readonly autoEnvironmentLabel?: string | undefined;
  readonly onAutoEnvironment?: (() => void) | undefined;
  readonly onEnvironmentChange?: ((environmentId: EnvironmentId) => void) | undefined;
  readonly addTargets: readonly AddProjectTarget[];
  readonly onAddToMachine?: ((environmentId: EnvironmentId | null) => void) | undefined;
  readonly currentBranch: string | null;
  readonly repoUrl: string | undefined;
  readonly value: DraftSandboxTarget | undefined;
  readonly onChange: (next: DraftSandboxTarget) => void;
  readonly onLaunchNow?: ((targetOverride?: DraftSandboxTarget) => void) | undefined;
  readonly launchBusy?: boolean | undefined;
  readonly launchState?: SandboxLaunchTriggerState | null | undefined;
  readonly disabled?: boolean | undefined;
  readonly onComposerFocusRequest?: (() => void) | undefined;
  readonly displayMode?: "toolbar" | "panel" | undefined;
}

export const BranchToolbarRunTargetSelector = memo(function BranchToolbarRunTargetSelector({
  environmentId,
  isSandboxEnvironment = false,
  sandboxHostEnvironmentId,
  sandboxHostProjectId,
  projectCwd,
  projectId,
  availableEnvironments,
  autoEnvironmentLabel,
  onAutoEnvironment,
  onEnvironmentChange,
  addTargets,
  onAddToMachine,
  currentBranch,
  repoUrl,
  value,
  onChange,
  onLaunchNow,
  launchBusy = false,
  launchState = null,
  disabled = false,
  onComposerFocusRequest,
  displayMode = "toolbar",
}: BranchToolbarRunTargetSelectorProps) {
  const gt = useGT();
  const environmentDisplayLabels = useEnvironmentDisplayLabels();
  const messages = useMessages();
  const navigate = useNavigate();
  const target = normalizeDraftSandboxTarget(value);

  const [open, setOpen] = useState(false);
  const [panelView, setPanelView] = useState<RunTargetPanelView>("new");
  const [existingFilter, setExistingFilter] = useState("");
  const [mutatingSandbox, setMutatingSandbox] = useState<string | null>(null);

  const isPanel = displayMode === "panel";
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  const shortcutLabel = shortcutLabelForCommand(keybindings, "composer.host");
  const newSandboxShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "composer.sendInNewSandbox",
    {
      context: {
        composerFocus: true,
        draftThreadRoute: true,
        composerRequiresModifier: sendShortcut === "mod-enter",
      },
    },
  );

  const hasControlPlane = useClientSettings(
    (settings) => settings.sandboxControlPlaneUrl.trim().length > 0,
  );
  const localProjectCwd = !hasControlPlane && projectCwd ? projectCwd : undefined;
  const statusInput: SandboxStatusInput = localProjectCwd
    ? { projectCwd: localProjectCwd }
    : EMPTY_SANDBOX_STATUS_INPUT;

  const statusResult = useAtomValue(
    sandboxEnvironment.status({
      environmentId: sandboxHostEnvironmentId,
      input: statusInput,
    }),
  );
  const statusData: SandboxStatusResult | null = selectEnvironmentQueryData(statusResult);
  const sleepStates = useSandboxSleepStates(sandboxHostEnvironmentId);
  const statusError = AsyncResult.isFailure(statusResult)
    ? thrownErrorMessage(Cause.squash(statusResult.cause), messages)
    : (statusData?.error ?? null);
  const catalogEntries = useAtomValue(environmentCatalog.catalogValueAtom).entries;

  const sleepSandbox = useAtomCommand(sandboxEnvironment.sleep, { reportFailure: false });
  const removeSandbox = useAtomCommand(sandboxEnvironment.remove, { reportFailure: false });
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const canWriteHostSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(sandboxHostEnvironmentId),
  );
  const [savingDefaultProfile, setSavingDefaultProfile] = useState(false);
  const defaultProfileOverride = useSandboxDefaultProfileOverride();

  const hostServerConfig = useAtomValue(
    serverEnvironment.configValueAtom(sandboxHostEnvironmentId),
  );
  const effectiveSettingsProjectId = sandboxHostProjectId ?? projectId;
  const resolvedProjectSettings = hostServerConfig
    ? effectiveSettingsProjectId
      ? resolveProjectSettings(hostServerConfig.settings, effectiveSettingsProjectId).settings
      : hostServerConfig.settings
    : null;
  const projectDefaultProfile = resolvedProjectSettings?.sandboxProfile?.trim() || null;
  const hasProjectProfileOverride =
    effectiveSettingsProjectId !== undefined &&
    hostServerConfig?.settings.projectSettingsOverrides[effectiveSettingsProjectId]
      ?.sandboxProfile !== undefined;
  const canWriteProjectSettings =
    canWriteHostSettings &&
    effectiveSettingsProjectId !== undefined &&
    hostServerConfig?.environment.capabilities.projectSettingsOverrides === true;

  const profiles = statusData?.profiles ?? [];
  const sandboxes = statusData?.sandboxes ?? [];
  const inheritedDefaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    statusData?.defaultProfile ?? null,
    defaultProfileOverride,
  );
  // A project's own default wins; else the profile this browser last used for it.
  const lastUsedProfile = useLastSandboxProfile({ repo: repoUrl, projectCwd });
  const defaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    statusData?.defaultProfile ?? null,
    [projectDefaultProfile, lastUsedProfile, defaultProfileOverride],
  );
  const effectiveProfile = resolveEffectiveProfile(profiles, defaultProfile, target.profile);
  const selectedProfileInfo = profiles.find((profile) => profile.name === effectiveProfile) ?? null;
  const createProviders = selectedProfileInfo?.providers ?? [];
  const effectiveCreateProvider =
    target.provider && createProviders.some((candidate) => candidate.name === target.provider)
      ? target.provider
      : (createProviders[0]?.name ?? "");
  const defaultSandboxProfileForShortcut = defaultProfile ?? profiles[0]?.name ?? null;
  const isProjectDefaultProfile =
    defaultSandboxProfileForShortcut !== null &&
    projectDefaultProfile === defaultSandboxProfileForShortcut;

  const lastCreatedSandboxName = useLastCreatedSandboxName();

  const { machineEnvironments, sandboxConnectedEnvironmentIds, connectedEnvBySandboxName } =
    partitionConsolidatedTargets({
      availableEnvironments,
      sandboxes,
      matchConnectedEnvironment: (sandbox) =>
        matchSandboxConnectedEnvironment(sandbox, catalogEntries),
      isSandboxEnvironment: (env) => {
        if (isSandboxEnvironment && env.environmentId === environmentId) {
          return true;
        }
        const entry = catalogEntries.get(env.environmentId);
        return entry ? isSandboxCatalogEntry(entry) : false;
      },
    });
  const machineAddTargets = addTargets.filter((candidate) => {
    if (sandboxConnectedEnvironmentIds.has(candidate.environmentId)) {
      return false;
    }
    const entry = catalogEntries.get(candidate.environmentId);
    return !entry || !isSandboxCatalogEntry(entry);
  });
  const activeEnvironment =
    availableEnvironments.find((env) => env.environmentId === environmentId) ?? null;
  const activeSandboxFromEnvironment =
    target.mode === "local" && !autoEnvironmentLabel
      ? (sandboxes.find((entry) => connectedEnvBySandboxName.get(entry.name) === environmentId) ??
        null)
      : null;
  const activeSandboxCatalogEntry =
    target.mode === "local" && !autoEnvironmentLabel && activeSandboxFromEnvironment === null
      ? (catalogEntries.get(environmentId) ?? null)
      : null;
  const activeSandboxEnvironmentFallback =
    target.mode === "local" &&
    !autoEnvironmentLabel &&
    activeSandboxFromEnvironment === null &&
    (isSandboxEnvironment ||
      (activeSandboxCatalogEntry !== null && isSandboxCatalogEntry(activeSandboxCatalogEntry)))
      ? {
          label:
            activeEnvironment?.label ??
            (activeSandboxCatalogEntry
              ? extractSandboxNameFromCatalogEntry(activeSandboxCatalogEntry)
              : null) ??
            activeSandboxCatalogEntry?.target.label ??
            environmentId,
        }
      : null;
  const explicitCloneBranch = resolveSandboxTargetExplicitBranch(target, currentBranch);

  const triggerSummary = resolveRunTargetTriggerSummary(
    {
      target,
      sandboxes,
      defaultProfile,
      activeEnvironment,
      autoEnvironmentLabel,
      activeSandboxFromEnvironment,
      activeSandboxEnvironmentFallback,
      sandboxNameScript,
    },
    messages,
  );
  const activeSandboxName =
    triggerSummary.kind !== "sandbox-existing"
      ? null
      : target.mode === "existing"
        ? target.sandboxName?.trim() || null
        : (activeSandboxFromEnvironment?.name ??
          formatSandboxDisplayLabel(activeSandboxEnvironmentFallback?.label) ??
          sleepStates.sandboxNameByEnvironmentId.get(environmentId) ??
          null);
  const rankedSandboxes = rankSandboxesForProject({
    sandboxes,
    projectRepoUrl: target.repoUrl ?? repoUrl,
    preferredProfile: effectiveProfile,
    preferredSandboxName: activeSandboxName ?? lastCreatedSandboxName,
    preferredOwner: statusData?.currentOwner,
  });
  const existingQuery = existingFilter.trim().toLowerCase();
  const filteredSandboxes = existingQuery
    ? rankedSandboxes.filter(
        (entry) =>
          entry.name.toLowerCase().includes(existingQuery) ||
          entry.profile.toLowerCase().includes(existingQuery) ||
          (entry.provider?.toLowerCase().includes(existingQuery) ?? false) ||
          (entry.repo?.toLowerCase().includes(existingQuery) ?? false) ||
          (entry.branch?.toLowerCase().includes(existingQuery) ?? false),
      )
    : rankedSandboxes;
  const existingSandboxMissing =
    target.mode === "existing" &&
    activeSandboxName !== null &&
    statusData?.available === true &&
    statusData.error === null &&
    !sandboxes.some((entry) => entry.name === activeSandboxName);
  const selectedSandboxSleepState: SandboxSleepState | null =
    triggerSummary.kind === "sandbox-existing" && triggerSummary.hasStatusDot
      ? ((activeSandboxName ? sleepStates.bySandboxName.get(activeSandboxName) : undefined) ??
        (target.mode === "local" ? sleepStates.byEnvironmentId.get(environmentId) : undefined) ??
        (existingSandboxMissing ? "deleted" : triggerSummary.isAwake ? "awake" : "asleep"))
      : null;
  const triggerSleepLabel =
    selectedSandboxSleepState === "asleep"
      ? gt`Asleep`
      : selectedSandboxSleepState === "waking"
        ? gt`Waking…`
        : selectedSandboxSleepState === "deleted"
          ? gt`Deleted`
          : null;

  const buildNewSandboxTarget = (
    overrides: Partial<Omit<DraftSandboxTarget, "mode">> = {},
  ): DraftSandboxTarget => {
    const base: DraftSandboxTarget =
      target.mode === "new"
        ? target
        : {
            mode: "new",
            ...(effectiveProfile ? { profile: effectiveProfile } : {}),
            ...(repoUrl ? { repoUrl } : {}),
          };
    const merged: DraftSandboxTarget = { ...base, ...overrides, mode: "new" };
    let next = merged;
    if (overrides.sandboxName === "") {
      const { sandboxName: _prevName, ...withoutName } = next;
      next = withoutName;
    }
    if (overrides.repoUrl === "") {
      const { repoUrl: _prevRepo, ...withoutRepo } = next;
      next = withoutRepo;
    }
    if (overrides.provider === "") {
      const { provider: _prevProvider, ...withoutProvider } = next;
      next = withoutProvider;
    }
    return next;
  };

  const nameValidationMessage =
    panelView === "new" && target.mode === "new"
      ? validateDraftSandboxName(target.sandboxName ?? "", messages)
      : null;

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setPanelView(
        resolveDefaultRunTargetPanelView({
          sandboxCliAvailable: statusData?.available,
          targetKind: triggerSummary.kind,
        }),
      );
    } else if (!isConfirmDialogActive()) {
      onComposerFocusRequest?.();
    }
    setOpen(nextOpen);
  };

  const activateNewSandboxView = () => {
    setPanelView("new");
    if (target.mode !== "new") {
      onChange(buildNewSandboxTarget());
    }
  };

  const handleSelectAuto = () => {
    if (target.mode !== "local") {
      onChange({ mode: "local" });
    }
    onAutoEnvironment?.();
    setOpen(false);
    onComposerFocusRequest?.();
  };

  const handleSelectMachine = (env: EnvironmentOption) => {
    if (onEnvironmentChange === undefined && env.environmentId !== environmentId) {
      return;
    }
    if (target.mode !== "local") {
      onChange({ mode: "local" });
    }
    if (env.environmentId !== environmentId || Boolean(autoEnvironmentLabel)) {
      onEnvironmentChange?.(env.environmentId);
    }
    setOpen(false);
    onComposerFocusRequest?.();
  };

  const handleSelectSandbox = (sandbox: SandboxEntry, connectedEnvId: EnvironmentId | null) => {
    if (
      target.mode === "local" &&
      !autoEnvironmentLabel &&
      connectedEnvId !== null &&
      connectedEnvId === environmentId
    ) {
      setOpen(false);
      onComposerFocusRequest?.();
      return;
    }
    const canSwitchDirectly =
      connectedEnvId !== null &&
      sandbox.status === "awake" &&
      onEnvironmentChange !== undefined &&
      availableEnvironments.some(
        (env) => env.environmentId === connectedEnvId && env.projectId !== null,
      ) &&
      readEnvironment(connectedEnvId)?.connection.phase === "connected";
    if (canSwitchDirectly) {
      if (target.mode !== "local") {
        onChange({ mode: "local" });
      }
      if (connectedEnvId !== environmentId || Boolean(autoEnvironmentLabel)) {
        onEnvironmentChange(connectedEnvId);
      }
      setOpen(false);
      onComposerFocusRequest?.();
      return;
    }
    onChange({
      mode: "existing",
      sandboxName: sandbox.name,
      profile: sandbox.profile,
    });
    setOpen(false);
    onComposerFocusRequest?.();
  };

  const handleSleepSandbox = async (sandbox: SandboxEntry) => {
    const connectedEnvId = connectedEnvBySandboxName.get(sandbox.name) ?? null;
    setMutatingSandbox(sandbox.name);
    const result = await sleepSandbox({
      environmentId: sandboxHostEnvironmentId,
      input: {
        name: sandbox.name,
        ...(sandbox.profile ? { profile: sandbox.profile } : {}),
        ...(localProjectCwd ? { projectCwd: localProjectCwd } : {}),
      },
    });
    setMutatingSandbox(null);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not sleep ${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
      return;
    }
    if (connectedEnvId !== null && connectedEnvId === environmentId) {
      onEnvironmentChange?.(sandboxHostEnvironmentId);
    }
  };

  const handleRemoveSandbox = async (sandbox: SandboxEntry) => {
    setOpen(false);
    const confirmed = await readLocalApi()?.dialogs.confirm(
      m(
        msg`Remove sandbox "${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}"? Unpushed workspace changes inside the sandbox may be lost.`,
      ),
      { variant: "destructive" },
    );
    if (!confirmed) return;

    const connectedEnvId = connectedEnvBySandboxName.get(sandbox.name) ?? null;
    setMutatingSandbox(sandbox.name);
    const result = await removeSandbox({
      environmentId: sandboxHostEnvironmentId,
      input: {
        name: sandbox.name,
        ...(sandbox.profile ? { profile: sandbox.profile } : {}),
        ...(localProjectCwd ? { projectCwd: localProjectCwd } : {}),
        force: true,
      },
    });
    setMutatingSandbox(null);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not remove ${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
      return;
    }
    if (connectedEnvId !== null && connectedEnvId === environmentId) {
      onEnvironmentChange?.(sandboxHostEnvironmentId);
    }
    if (target.mode === "existing" && target.sandboxName === sandbox.name) {
      onChange({ mode: "local" });
    }
  };

  const handleSetProjectDefaultProfile = async (profileName: string | null) => {
    if (savingDefaultProfile || !canWriteProjectSettings || !hostServerConfig) return;
    setSavingDefaultProfile(true);
    const nextProjectOverride =
      profileName === null
        ? clearProjectSettingsOverrides(hostServerConfig.settings, effectiveSettingsProjectId, [
            "sandboxProfile",
          ])
        : {
            ...hostServerConfig.settings.projectSettingsOverrides[effectiveSettingsProjectId],
            sandboxProfile: profileName,
          };
    const result = await updateServerSettings({
      environmentId: sandboxHostEnvironmentId,
      input: {
        patch: {
          projectSettingsOverrides: {
            [effectiveSettingsProjectId]: nextProjectOverride,
          },
        },
      },
    });
    setSavingDefaultProfile(false);
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update project default profile`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
    }
  };

  const handleSetDefaultProfile = async (profileName: string) => {
    if (savingDefaultProfile) return;
    setSavingDefaultProfile(true);
    await updateClientSettings({ sandboxDefaultProfile: profileName });
    setSavingDefaultProfile(false);
  };

  const canLaunchNew =
    panelView === "new" &&
    Boolean(statusData?.available) &&
    Boolean(effectiveProfile) &&
    !nameValidationMessage &&
    !launchBusy;

  const showMachinesSection =
    Boolean(onAutoEnvironment) ||
    machineEnvironments.length > 0 ||
    Boolean(onAddToMachine && machineAddTargets.length > 0);

  const iconClassName = isPanel
    ? cn(THREAD_DETAILS_PANEL_ICON_CLASS, "-mx-px size-4.5")
    : "size-3 shrink-0";

  const activeLaunchLabel =
    launchBusy && launchState
      ? resolveSandboxLaunchTriggerLabel(launchState, sandboxNameScript, messages)
      : null;

  const triggerGlyph =
    activeLaunchLabel !== null ? (
      <LoaderCircleIcon className="size-3 shrink-0 animate-spin text-primary" aria-hidden="true" />
    ) : triggerSummary.kind === "sandbox-existing" && triggerSummary.hasStatusDot ? (
      selectedSandboxSleepState === "waking" ? (
        <LoaderCircleIcon
          className="size-3 shrink-0 animate-spin text-primary"
          aria-hidden="true"
        />
      ) : selectedSandboxSleepState === "asleep" ? (
        <MoonIcon className="size-3 shrink-0 text-warning-foreground" aria-hidden="true" />
      ) : selectedSandboxSleepState === "deleted" ? (
        <span aria-hidden="true" className="size-1.75 shrink-0 rounded-full bg-error" />
      ) : (
        <span aria-hidden="true" className="size-1.75 shrink-0 rounded-full bg-success" />
      )
    ) : triggerSummary.kind === "sandbox-new" || triggerSummary.kind === "sandbox-existing" ? (
      isPanel ? (
        <BoxIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden="true" />
      ) : (
        <ComposerControlIcon icon={BoxIcon} size="xs" />
      )
    ) : triggerSummary.kind === "auto" ? (
      <ScaleIcon
        className={isPanel ? THREAD_DETAILS_PANEL_ICON_CLASS : "size-3 shrink-0"}
        aria-hidden="true"
      />
    ) : (
      <EnvironmentMachineIcon kind={triggerSummary.machine} className={iconClassName} />
    );

  const noticeBanner =
    statusData && !statusData.available ? (
      <div className="rounded-lg border border-border/70 bg-muted/35 p-2.5 text-xs text-muted-foreground leading-relaxed">
        {statusData.error ??
          gt`Install sbxctl (sbx) on this machine or set a control plane in Settings → Connections to run prompts in sandboxes.`}
      </div>
    ) : statusError ? (
      <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-2.5 text-xs text-destructive-foreground">
        {statusError}
      </div>
    ) : null;

  const showDefaultProfileHint =
    !isPanel &&
    !disabled &&
    target.mode === "local" &&
    activeLaunchLabel === null &&
    statusData?.available === true &&
    defaultSandboxProfileForShortcut !== null;

  const openNewSandboxPopover = () => {
    setPanelView("new");
    setOpen(true);
  };

  return (
    <>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <SharedTooltipTrigger
          render={
            <span className={cn("min-w-0", isPanel ? "flex w-full" : "inline-flex max-w-full")} />
          }
          label={
            activeLaunchLabel ? (
              <>
                {activeLaunchLabel.tooltip}
                {shortcutLabel ? ` · ${shortcutLabel}` : null}
              </>
            ) : (
              <>
                {triggerSummary.label}
                {triggerSleepLabel ? ` · ${triggerSleepLabel}` : null}
                {shortcutLabel ? ` · ${shortcutLabel}` : null}
              </>
            )
          }
        >
          <PopoverTrigger
            disabled={disabled}
            render={
              isPanel ? (
                <ThreadDetailsControl part="select" />
              ) : (
                <ComposerControl
                  size="xs"
                  className={cn(
                    "min-w-0 max-w-48",
                    (activeLaunchLabel !== null || triggerSummary.isHighlighted) &&
                      "border-primary/25 bg-primary/[0.08] text-foreground hover:bg-primary/[0.12] dark:bg-primary/[0.14]",
                  )}
                />
              )
            }
            aria-label={gt`Run on`}
            data-composer-shortcut="composer.host"
            data-composer-context-control
            data-sandbox-selector-trigger
            data-sandbox-mode={target.mode}
            data-sandbox-status={selectedSandboxSleepState ?? undefined}
            className={isPanel ? "w-full active:scale-100" : undefined}
          >
            {triggerGlyph}
            <ComposerContextLabel displayMode={displayMode}>
              {activeLaunchLabel ? activeLaunchLabel.label : triggerSummary.label}
            </ComposerContextLabel>
            {activeLaunchLabel ? (
              activeLaunchLabel.suffix ? (
                <span className="shrink-0 text-primary">· {activeLaunchLabel.suffix}</span>
              ) : null
            ) : triggerSleepLabel ? (
              <span
                className={
                  selectedSandboxSleepState === "asleep"
                    ? "shrink-0 text-warning-foreground"
                    : selectedSandboxSleepState === "deleted"
                      ? "shrink-0 text-error-foreground"
                      : "shrink-0 text-primary"
                }
              >
                · {triggerSleepLabel}
              </span>
            ) : null}
            {isPanel ? null : (
              <ChevronDownIcon
                aria-hidden="true"
                data-composer-control-chevron
                className="size-3 opacity-60"
              />
            )}
          </PopoverTrigger>
        </SharedTooltipTrigger>

        <PopoverPopup
          side={isPanel ? "bottom" : "top"}
          align="start"
          sideOffset={8}
          width="lg"
          padding="compact"
          className="w-[min(25rem,calc(100vw-1.5rem))]"
          {...(isPanel ? {} : composerFloatingLayerProps)}
        >
          <div className="flex flex-col gap-3 px-3 py-1">
            <div className="flex items-center justify-between gap-2">
              <div className="font-medium text-foreground text-xs">
                <T>Run on</T>
              </div>
              <ToggleGroup
                variant="segmented"
                value={[panelView]}
                onValueChange={(values) => {
                  const next = values.find(
                    (entry): entry is RunTargetPanelView => entry === "targets" || entry === "new",
                  );
                  if (!next) return;
                  setPanelView(next);
                }}
              >
                <Toggle value="new" variant="segmented">
                  <T>New sandbox</T>
                </Toggle>
                <Toggle value="targets" variant="segmented">
                  <T>Connections</T>
                </Toggle>
              </ToggleGroup>
            </div>

            {panelView === "targets" ? (
              <div className="flex flex-col gap-3">
                {showMachinesSection ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="font-medium text-2xs text-muted-foreground">
                      <T>Machines</T>
                    </div>
                    <div className="flex flex-col gap-1">
                      {onAutoEnvironment ? (
                        <button
                          type="button"
                          onClick={handleSelectAuto}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            target.mode === "local" && autoEnvironmentLabel
                              ? "border-primary/40 bg-primary/[0.08] text-foreground"
                              : "border-border/50 bg-background/40 text-foreground hover:border-border hover:bg-accent/60",
                          )}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            <ScaleIcon
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span className="truncate font-medium">
                              {autoEnvironmentLabel ?? gt`Auto balance`}
                            </span>
                          </span>
                          {target.mode === "local" && autoEnvironmentLabel ? (
                            <CheckIcon
                              className="size-3.5 shrink-0 text-primary"
                              aria-hidden="true"
                            />
                          ) : null}
                        </button>
                      ) : null}

                      {machineEnvironments.map((env) => {
                        const isSelected =
                          target.mode === "local" &&
                          !autoEnvironmentLabel &&
                          env.environmentId === environmentId;
                        const isRowDisabled =
                          onEnvironmentChange === undefined && env.environmentId !== environmentId;
                        return (
                          <button
                            key={env.environmentId}
                            type="button"
                            disabled={isRowDisabled}
                            onClick={() => handleSelectMachine(env)}
                            className={cn(
                              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                              isSelected
                                ? "border-primary/40 bg-primary/[0.08] text-foreground"
                                : "border-border/50 bg-background/40 text-foreground hover:border-border hover:bg-accent/60",
                            )}
                          >
                            <span className="flex min-w-0 flex-1 items-center gap-2">
                              <EnvironmentMachineIcon
                                kind={env.machine}
                                className="size-3.5 shrink-0 text-muted-foreground"
                              />
                              <span className="truncate font-medium">
                                {environmentDisplayLabels.get(env.environmentId) ?? env.label}
                              </span>
                              {env.isPrimary && machineEnvironments.length > 1 ? (
                                <Badge size="sm" variant="outline">
                                  <T>This device</T>
                                </Badge>
                              ) : null}
                            </span>
                            {isSelected ? (
                              <CheckIcon
                                className="size-3.5 shrink-0 text-primary"
                                aria-hidden="true"
                              />
                            ) : null}
                          </button>
                        );
                      })}

                      {onAddToMachine && machineAddTargets.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onAddToMachine(
                              machineAddTargets.length === 1
                                ? (machineAddTargets[0]?.environmentId ?? null)
                                : null,
                            );
                          }}
                          className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-transparent px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <PlusIcon className="size-3 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 truncate">
                            <T>Add to another machine</T>
                          </span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                <div
                  className={cn(
                    "flex flex-col gap-2",
                    showMachinesSection && "border-t border-border/60 pt-2.5",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-medium text-2xs text-muted-foreground">
                      <T>Sandboxes</T>
                    </div>
                    <Button size="xs" variant="ghost-muted" onClick={activateNewSandboxView}>
                      <PlusIcon className="size-3" aria-hidden="true" />
                      <T>New</T>
                    </Button>
                  </div>

                  {noticeBanner}

                  {statusData === null || statusData.available ? (
                    <>
                      {rankedSandboxes.length > 4 ? (
                        <Input
                          size="compact"
                          type="search"
                          value={existingFilter}
                          placeholder={gt`Filter sandboxes by name or repo…`}
                          onChange={(event) => setExistingFilter(event.target.value)}
                        />
                      ) : null}

                      {filteredSandboxes.length === 0 ? (
                        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
                          <ServerIcon className="size-4 opacity-60" aria-hidden="true" />
                          <span>
                            {statusResult.waiting && !statusData
                              ? gt`Loading sandboxes…`
                              : sandboxes.length === 0
                                ? gt`No existing sandboxes found.`
                                : gt`No sandboxes match that filter.`}
                          </span>
                          {!statusResult.waiting || statusData ? (
                            <Button size="xs" variant="outline" onClick={activateNewSandboxView}>
                              <PlusIcon className="size-3.5" aria-hidden="true" />
                              <T>Create new sandbox</T>
                            </Button>
                          ) : null}
                        </div>
                      ) : (
                        <div className="flex max-h-52 flex-col gap-1 overflow-y-auto pr-0.5">
                          {filteredSandboxes.map((sandbox) => {
                            const connectedEnvId =
                              connectedEnvBySandboxName.get(sandbox.name) ?? null;
                            const isSelected =
                              (target.mode === "existing" && target.sandboxName === sandbox.name) ||
                              (target.mode === "local" &&
                                !autoEnvironmentLabel &&
                                connectedEnvId !== null &&
                                connectedEnvId === environmentId);
                            const matchesProjectRepo = repoMatchesSandbox(sandbox.repo, repoUrl);
                            const isRecentlyCreated =
                              lastCreatedSandboxName !== null &&
                              sandbox.name === lastCreatedSandboxName;
                            const isBusy = mutatingSandbox === sandbox.name;

                            return (
                              <div
                                key={sandbox.name}
                                role="button"
                                tabIndex={0}
                                data-sandbox-highlighted={isRecentlyCreated ? "true" : undefined}
                                onClick={() => handleSelectSandbox(sandbox, connectedEnvId)}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    handleSelectSandbox(sandbox, connectedEnvId);
                                  }
                                }}
                                className={cn(
                                  "group flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                  isSelected
                                    ? "border-primary/50 bg-primary/[0.10] ring-1 ring-primary/30"
                                    : isRecentlyCreated
                                      ? "border-primary/45 bg-primary/[0.06] ring-1 ring-primary/25 hover:border-primary/65 hover:bg-primary/[0.10]"
                                      : "border-border/50 bg-background/40 hover:border-border hover:bg-accent/60",
                                )}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      aria-hidden="true"
                                      className={cn(
                                        "size-1.75 shrink-0 rounded-full",
                                        sandbox.status === "awake" ? "bg-success" : "bg-warning",
                                      )}
                                    />
                                    <span className="truncate font-medium text-foreground text-xs">
                                      {displaySandboxName(sandbox.name, sandboxNameScript)}
                                    </span>
                                    <Badge size="sm" variant="outline">
                                      {sandbox.profile}
                                    </Badge>
                                    {isRecentlyCreated ? (
                                      <Badge size="sm" variant="info">
                                        <T>New</T>
                                      </Badge>
                                    ) : null}
                                    {connectedEnvId ? (
                                      <Badge size="sm" variant="success">
                                        <T>Connected</T>
                                      </Badge>
                                    ) : null}
                                    {matchesProjectRepo ? (
                                      <Badge size="sm" variant="info">
                                        <T>Repo</T>
                                      </Badge>
                                    ) : null}
                                  </div>
                                  {sandbox.repo || sandbox.branch ? (
                                    <div className="mt-0.5 truncate pl-3 font-mono text-2xs text-muted-foreground">
                                      {[sandbox.repo, sandbox.branch].filter(Boolean).join(" · ")}
                                    </div>
                                  ) : null}
                                </div>

                                <div className="flex shrink-0 items-center gap-0.5">
                                  {sandbox.status === "awake" ? (
                                    <Button
                                      size="icon-xs"
                                      variant="ghost-muted"
                                      disabled={isBusy}
                                      aria-label={gt`Sleep ${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}`}
                                      title={gt`Sleep sandbox`}
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        void handleSleepSandbox(sandbox);
                                      }}
                                    >
                                      <MoonIcon className="size-3.5" aria-hidden="true" />
                                    </Button>
                                  ) : null}
                                  <Button
                                    size="icon-xs"
                                    variant="ghost-destructive"
                                    disabled={isBusy}
                                    aria-label={gt`Remove ${{ sandbox: displaySandboxName(sandbox.name, sandboxNameScript) }}`}
                                    title={gt`Remove sandbox`}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      void handleRemoveSandbox(sandbox);
                                    }}
                                  >
                                    <Trash2Icon className="size-3.5" aria-hidden="true" />
                                  </Button>
                                  {isSelected ? (
                                    <CheckIcon
                                      className="ml-0.5 size-3.5 text-primary"
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {target.mode === "existing" && target.sandboxName && onLaunchNow ? (
                        <div className="flex items-center justify-end">
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={launchBusy}
                            onClick={() => {
                              setOpen(false);
                              onLaunchNow();
                              onComposerFocusRequest?.();
                            }}
                          >
                            <PlayIcon className="size-3" aria-hidden="true" />
                            {launchBusy ? gt`Connecting…` : gt`Connect now`}
                          </Button>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2.5">
                {noticeBanner}

                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <label className="font-medium text-2xs text-muted-foreground">
                      <T>Profile</T>
                    </label>
                    {selectedProfileInfo ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {selectedProfileInfo.provider ? (
                          <Badge size="sm" variant="outline">
                            {selectedProfileInfo.provider}
                          </Badge>
                        ) : null}
                        {selectedProfileInfo.hasS3Plugin ? (
                          <Badge size="sm" variant="info">
                            s3
                          </Badge>
                        ) : null}
                        {selectedProfileInfo.hasT3Plugin ? (
                          <Badge size="sm" variant="info">
                            t3
                          </Badge>
                        ) : null}
                        {selectedProfileInfo.hasSshPlugin ? (
                          <Badge size="sm" variant="secondary">
                            ssh
                          </Badge>
                        ) : null}
                        {selectedProfileInfo.hasTailscalePlugin ? (
                          <Badge size="sm" variant="secondary">
                            tailscale
                          </Badge>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  {profiles.length > 0 ? (
                    <Select
                      value={effectiveProfile ?? ""}
                      onValueChange={(nextProfile) => {
                        if (typeof nextProfile !== "string" || nextProfile.length === 0) return;
                        onChange(buildNewSandboxTarget({ profile: nextProfile, provider: "" }));
                      }}
                    >
                      <SelectTrigger size="xs">
                        <SelectValue>{effectiveProfile ?? gt`Select profile`}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup matchTriggerWidth>
                        {profiles.map((profile) => (
                          <SelectItem key={profile.name} value={profile.name}>
                            <span className="flex items-center justify-between gap-2">
                              <span className="truncate font-medium">{profile.name}</span>
                              {profile.provider ||
                              profile.name === projectDefaultProfile ||
                              profile.name === defaultProfile ? (
                                <span className="text-2xs text-muted-foreground">
                                  {profile.name === projectDefaultProfile
                                    ? profile.provider
                                      ? gt`${{ provider: profile.provider }} · project default`
                                      : gt`project default`
                                    : profile.name === lastUsedProfile
                                      ? profile.provider
                                        ? gt`${{ provider: profile.provider }} · last used`
                                        : gt`last used`
                                      : profile.name === defaultProfile
                                        ? profile.provider
                                          ? gt`${{ provider: profile.provider }} · default`
                                          : gt`default`
                                        : profile.provider}
                                </span>
                              ) : null}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  ) : (
                    <div className="rounded-md border border-border/60 bg-muted/25 px-2.5 py-1.5 text-xs text-muted-foreground">
                      {statusResult.waiting ? gt`Loading profiles…` : gt`No sandbox profiles found`}
                    </div>
                  )}
                  {selectedProfileInfo &&
                  !selectedProfileInfo.error &&
                  effectiveProfile &&
                  ((canWriteProjectSettings &&
                    (effectiveProfile !== projectDefaultProfile ||
                      (hasProjectProfileOverride && effectiveProfile === projectDefaultProfile))) ||
                    effectiveProfile !== inheritedDefaultProfile ||
                    (defaultProfileOverride !== null &&
                      effectiveProfile === defaultProfileOverride)) ? (
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      {canWriteProjectSettings && effectiveProfile !== projectDefaultProfile ? (
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={savingDefaultProfile}
                          onClick={() => void handleSetProjectDefaultProfile(effectiveProfile)}
                        >
                          <T>Default for project</T>
                        </Button>
                      ) : canWriteProjectSettings &&
                        hasProjectProfileOverride &&
                        effectiveProfile === projectDefaultProfile ? (
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={savingDefaultProfile}
                          onClick={() => void handleSetProjectDefaultProfile(null)}
                        >
                          <T>Reset project default</T>
                        </Button>
                      ) : null}
                      {effectiveProfile !== inheritedDefaultProfile ? (
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={savingDefaultProfile}
                          onClick={() => void handleSetDefaultProfile(effectiveProfile)}
                        >
                          <T>Set as default</T>
                        </Button>
                      ) : defaultProfileOverride !== null &&
                        effectiveProfile === defaultProfileOverride ? (
                        <Button
                          size="xs"
                          variant="ghost-muted"
                          disabled={savingDefaultProfile}
                          onClick={() => void updateClientSettings({ sandboxDefaultProfile: "" })}
                        >
                          <T>Reset default</T>
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {createProviders.length > 1 ? (
                  <div className="flex flex-col gap-1">
                    <label className="font-medium text-2xs text-muted-foreground">
                      <T>Runs on</T>
                    </label>
                    <Select
                      value={effectiveCreateProvider}
                      onValueChange={(nextProvider) => {
                        if (typeof nextProvider !== "string" || nextProvider.length === 0) return;
                        onChange(
                          buildNewSandboxTarget({
                            provider: nextProvider === createProviders[0]?.name ? "" : nextProvider,
                          }),
                        );
                      }}
                    >
                      <SelectTrigger size="xs">
                        <SelectValue>
                          {createProviders.find((p) => p.name === effectiveCreateProvider)
                            ?.description ?? effectiveCreateProvider}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup matchTriggerWidth>
                        {createProviders.map((provider, index) => (
                          <SelectItem key={provider.name} value={provider.name}>
                            <span className="flex items-center justify-between gap-2">
                              <span className="truncate font-medium">{provider.description}</span>
                              {index === 0 ? (
                                <span className="text-2xs text-muted-foreground">
                                  <T>default</T>
                                </span>
                              ) : null}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}

                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="sandbox-new-name"
                    className="font-medium text-2xs text-muted-foreground"
                  >
                    <T>Sandbox name (optional)</T>
                  </label>
                  <Input
                    id="sandbox-new-name"
                    size="compact"
                    value={target.mode === "new" ? (target.sandboxName ?? "") : ""}
                    aria-invalid={nameValidationMessage ? true : undefined}
                    placeholder={gt`Auto-generated if left blank`}
                    onChange={(event) => {
                      onChange(buildNewSandboxTarget({ sandboxName: event.target.value }));
                    }}
                  />
                  {nameValidationMessage ? (
                    <p className="text-2xs text-destructive-foreground">{nameValidationMessage}</p>
                  ) : null}
                </div>

                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="sandbox-new-repo"
                    className="font-medium text-2xs text-muted-foreground"
                  >
                    <T>Repository to clone (optional)</T>
                  </label>
                  <Input
                    id="sandbox-new-repo"
                    size="compact"
                    value={target.mode === "new" ? (target.repoUrl ?? "") : (repoUrl ?? "")}
                    placeholder="https://github.com/owner/repo"
                    onChange={(event) => {
                      onChange(buildNewSandboxTarget({ repoUrl: event.target.value }));
                    }}
                  />
                </div>

                {currentBranch ? (
                  <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border/50 bg-muted/20 px-2.5 py-1.5 text-xs">
                    <Checkbox
                      checked={Boolean(
                        currentBranch &&
                        target.mode === "new" &&
                        explicitCloneBranch === currentBranch,
                      )}
                      onCheckedChange={(checked) => {
                        const {
                          branch: _prevBranch,
                          useCurrentBranch: _prevUseCurrent,
                          ...rest
                        } = buildNewSandboxTarget();
                        onChange({
                          ...rest,
                          mode: "new",
                          ...(checked ? { branch: currentBranch } : {}),
                        });
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      <T>
                        Clone current branch{" "}
                        <span className="font-mono text-muted-foreground">
                          <Var>{currentBranch}</Var>
                        </span>
                      </T>
                    </span>
                  </label>
                ) : null}

                {onLaunchNow ? (
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <span className="text-2xs text-muted-foreground">
                      <T>Starts on send, or pre-warm now.</T>
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {target.mode !== "new" ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={
                            !effectiveProfile || Boolean(nameValidationMessage) || launchBusy
                          }
                          onClick={() => {
                            onChange(buildNewSandboxTarget());
                            setOpen(false);
                            onComposerFocusRequest?.();
                          }}
                        >
                          <T>Use on send</T>
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canLaunchNew}
                        onClick={() => {
                          const nextTarget = buildNewSandboxTarget();
                          onChange(nextTarget);
                          setOpen(false);
                          onLaunchNow(nextTarget);
                          onComposerFocusRequest?.();
                        }}
                      >
                        <PlayIcon className="size-3" aria-hidden="true" />
                        {launchBusy ? gt`Launching…` : gt`Launch now`}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            <div className="flex items-center justify-between border-t border-border/60 pt-2">
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={statusResult.waiting}
                onClick={() => invalidateSandboxStatus(sandboxHostEnvironmentId, true)}
              >
                <RefreshCwIcon
                  className={cn("size-3", statusResult.waiting && "animate-spin")}
                  aria-hidden="true"
                />
                <T>Refresh</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setOpen(false);
                  void navigate({ to: "/sandboxes" });
                }}
              >
                <T>All sandboxes</T>
                <ArrowUpRightIcon className="size-3" aria-hidden="true" />
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
      {showDefaultProfileHint ? (
        <SharedTooltipTrigger
          render={<span className="hidden min-w-0 @md/composer-surface:inline-flex" />}
          label={
            newSandboxShortcutLabel
              ? isProjectDefaultProfile
                ? gt`Press ${{ shortcut: newSandboxShortcutLabel }} to send in a new ${{ profile: defaultSandboxProfileForShortcut }} sandbox (project default)`
                : gt`Press ${{ shortcut: newSandboxShortcutLabel }} to send in a new ${{ profile: defaultSandboxProfileForShortcut }} sandbox`
              : isProjectDefaultProfile
                ? gt`New sandboxes use ${{ profile: defaultSandboxProfileForShortcut }} (project default)`
                : gt`New sandboxes use ${{ profile: defaultSandboxProfileForShortcut }}`
          }
        >
          <button
            type="button"
            data-sandbox-default-profile-hint
            onClick={openNewSandboxPopover}
            className="inline-flex h-7 min-w-0 max-w-44 cursor-pointer items-center gap-1 rounded px-1.5 text-sm text-muted-foreground/80 transition-colors outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:h-6 sm:text-xs"
          >
            <BoxIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
            <span className="truncate text-foreground/80">{defaultSandboxProfileForShortcut}</span>
          </button>
        </SharedTooltipTrigger>
      ) : null}
    </>
  );
});
