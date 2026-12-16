import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_ACTIVITY_WINDOWS,
  BOT_ENTRY_PLACEMENTS,
  BOT_ICON_IDS,
  DEFAULT_BOT_ACTIVITY_WINDOW,
  DEFAULT_BOT_ENTRY_PLACEMENT,
  DEFAULT_BOT_NAME,
  effectiveBotName,
  type BotActivityWindow,
  type BotEntryPlacement,
  type BotIconId,
  type EnvironmentId,
  type ModelSelection,
  type SelectProviderOptionDescriptor,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BOT_ICON_LABELS, BotPetIcon } from "../bot/BotPetIcon";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { AdvancedSettings } from "./AdvancedSettings";
import { BotDetailsItemsRow } from "./BotDetailsItemsRow";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting, type SettingsSearchItemId } from "./settingsSearch";

const ADVANCED_BOT_SETTING_IDS: ReadonlyArray<SettingsSearchItemId> = [
  "bot-entry-placement",
  "bot-watchdog-semantic-inspection",
  "bot-auto-triage-new-issues",
  "bot-activity-window",
  "bot-wechat",
  "bot-details-items",
];

function isBotIconId(value: string): value is BotIconId {
  return (BOT_ICON_IDS as readonly string[]).includes(value);
}

function isBotEntryPlacement(value: string | null): value is BotEntryPlacement {
  return value !== null && (BOT_ENTRY_PLACEMENTS as readonly string[]).includes(value);
}

function isBotActivityWindow(value: string | null): value is BotActivityWindow {
  return value !== null && (BOT_ACTIVITY_WINDOWS as readonly string[]).includes(value);
}

export function BotSettingsPanel() {
  const gt = useGT();
  const { environment, connectedEnvironments } = useSettingsScope();
  const activeEnvironment =
    environment ??
    connectedEnvironments.find(
      (candidate) => candidate.serverConfig?.settings.botEnabled === true,
    ) ??
    connectedEnvironments[0] ??
    null;
  const settings = activeEnvironment?.serverConfig?.settings ?? null;
  if (activeEnvironment === null || settings === null) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          {gt`Connect an environment to configure the assistant.`}
        </p>
      </SettingsPageContainer>
    );
  }
  if (!settings.botEnabled) {
    return (
      <SettingsPageContainer>
        <BotEnableCard
          key={`bot-enable:${activeEnvironment.environmentId}`}
          environmentId={activeEnvironment.environmentId}
          settings={settings}
        />
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <BotAgentSettingsSection
        key={`bot:${activeEnvironment.environmentId}`}
        environmentId={activeEnvironment.environmentId}
        settings={settings}
      />
    </SettingsPageContainer>
  );
}

function BotEnableCard({
  environmentId,
  settings,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
}) {
  const gt = useGT();
  const m = useMessages();
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const botName = effectiveBotName(settings.botName);

  const enable = async () => {
    if (!permitted || busy) return;
    setBusy(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { botEnabled: true } },
    });
    setBusy(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not enable ${{ name: botName }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  return (
    <SettingsSection
      id="bot"
      title={botName}
      icon={<BotPetIcon icon={settings.botIcon} />}
      description={gt`Turn on ${{ name: botName }} to configure its model, supervision scope, and instructions.`}
    >
      <SettingsRow
        serverScoped
        title={gt`Enable ${{ name: botName }}`}
        settingKeys={["botEnabled"]}
        description={
          <T>
            Turn it on to save the setting immediately, or manage it in{" "}
            <Link
              to="/settings/labs"
              hash="bot-beta"
              className="text-foreground underline underline-offset-2"
            >
              Labs settings
            </Link>
            .
          </T>
        }
        status={permitted ? undefined : gt`This connection cannot change settings.`}
        control={
          <Switch
            checked={false}
            disabled={!permitted || busy}
            aria-label={gt`Enable ${{ name: botName }}`}
            onCheckedChange={(checked) => {
              if (checked === true) void enable();
            }}
          />
        }
      />
    </SettingsSection>
  );
}

function BotModelRow({
  environmentId,
  settingId,
  settingKey,
  title,
  description,
  autoLabel,
  customLabel,
  resetCustomAriaLabel,
  value,
  saving,
  permitted,
  environmentSettings,
  providers,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly settingId: SettingsSearchItemId;
  readonly settingKey: "botModelSelection" | "botLaneModelSelection";
  readonly title: string;
  readonly description: string;
  readonly autoLabel: string;
  readonly customLabel: string;
  readonly resetCustomAriaLabel: string;
  readonly value: ModelSelection | null;
  readonly saving: boolean;
  readonly permitted: boolean;
  readonly environmentSettings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onChange: (next: ModelSelection | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const [modeDraft, setModeDraft] = useState<"auto" | "custom">(value === null ? "auto" : "custom");
  const [syncedHasCustom, setSyncedHasCustom] = useState(value !== null);
  if (syncedHasCustom !== (value !== null)) {
    setSyncedHasCustom(value !== null);
    setModeDraft(value === null ? "auto" : "custom");
  }

  const entries = deriveProviderInstanceEntries(providers);
  const modelOptions = new Map(
    getCustomModelOptionsByInstance(
      environmentSettings,
      providers,
      value?.instanceId,
      value?.model,
    ),
  );
  const selectedProvider = entries.find((entry) => entry.instanceId === value?.instanceId);
  const selectedModel = selectedProvider?.models.find(
    (candidate) => candidate.slug === value?.model,
  );
  if (selectedProvider && selectedModel) {
    const options = modelOptions.get(selectedProvider.instanceId) ?? [];
    if (!options.some((option) => option.slug === selectedModel.slug)) {
      modelOptions.set(selectedProvider.instanceId, [selectedModel, ...options]);
    }
  }
  const optionDescriptors =
    selectedModel?.capabilities?.optionDescriptors?.filter(
      (descriptor): descriptor is SelectProviderOptionDescriptor =>
        descriptor.type === "select" && descriptor.role !== "mode",
    ) ?? [];
  const selectedOptions = value?.options?.filter((option) =>
    optionDescriptors.some(
      (descriptor) =>
        descriptor.id === option.id &&
        descriptor.options.some((choice) => choice.id === option.value),
    ),
  );
  const traits: TraitsSelectionInput | null =
    selectedProvider && selectedModel && value
      ? {
          provider: selectedProvider.driverKind,
          instanceId: selectedProvider.instanceId,
          models: [
            {
              ...selectedModel,
              capabilities: { ...selectedModel.capabilities, optionDescriptors },
            },
          ],
          model: value.model,
          modelOptions: selectedOptions,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) => {
            const { options: _previous, ...selection } = value;
            onChange({
              ...selection,
              ...(options ? { options } : {}),
            });
          },
        }
      : null;
  const effort = describeComposerEffort(traits, "label", "sm", m);
  const firstReadyEntry = entries.find(
    (entry) =>
      isProviderInstancePickerReady(entry) &&
      modelOptions.get(entry.instanceId)?.some((candidate) => !candidate.isUnavailable),
  );
  const activeInstanceId = value?.instanceId ?? firstReadyEntry?.instanceId;

  return (
    <SettingsRow
      serverScoped
      {...searchableSetting(settingId)}
      title={title}
      settingKeys={[settingKey]}
      description={description}
      resetAction={
        value !== null ? (
          <SettingResetButton
            ariaLabel={resetCustomAriaLabel}
            onClick={() => {
              setModeDraft("auto");
              onChange(null);
            }}
          />
        ) : null
      }
      control={
        <div className="flex w-full flex-col items-stretch gap-2 sm:w-64">
          <Select
            value={modeDraft}
            disabled={saving || !permitted}
            onValueChange={(next) => {
              if (next !== "auto" && next !== "custom") return;
              setModeDraft(next);
              if (next === "auto" && value !== null) {
                onChange(null);
                return;
              }
              if (next === "custom" && value === null) {
                const defaultModel = firstReadyEntry
                  ? modelOptions
                      .get(firstReadyEntry.instanceId)
                      ?.find((candidate) => !candidate.isUnavailable)
                  : undefined;
                if (firstReadyEntry && defaultModel) {
                  onChange({
                    instanceId: firstReadyEntry.instanceId,
                    model: defaultModel.slug,
                  });
                }
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`${{ setting: title }} mode`}>
              <SelectValue>{modeDraft === "auto" ? autoLabel : customLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="auto">{autoLabel}</SelectItem>
              <SelectItem value="custom">{customLabel}</SelectItem>
            </SelectPopup>
          </Select>
          {modeDraft === "custom" ? (
            activeInstanceId === undefined ? (
              <div className="flex flex-col gap-1">
                <p className="text-xs text-muted-foreground">
                  {gt`No available models. Set up a provider first.`}
                </p>
                <Link
                  to="/settings/providers"
                  search={{ machine: environmentId }}
                  className="w-fit text-xs underline underline-offset-2"
                >
                  {gt`Manage providers`}
                </Link>
              </div>
            ) : (
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={activeInstanceId}
                model={value?.model ?? ""}
                {...(value === null ? { triggerLabel: gt`Choose model` } : {})}
                triggerAriaLabel={gt`Provider and model`}
                triggerClassName={`${SETTINGS_PICKER_TRIGGER_CLASSNAME} w-full sm:max-w-none`}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={modelOptions}
                isComposerOwned={false}
                triggerSuffix={effort.suffix}
                triggerDetail={effort.detail}
                effortColumn={<ComposerEffortColumn traits={traits} />}
                footer={<ComposerPickerFooter traits={traits} />}
                disabled={saving || !permitted}
                onInstanceModelChange={(instanceId, model) => {
                  if (value?.instanceId === instanceId && value.model === model) return;
                  onChange({ instanceId, model });
                }}
              />
            )
          ) : null}
        </div>
      }
    />
  );
}

function BotAgentSettingsSection({
  environmentId,
  settings,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const formId = useId();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "bot settings");
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const environmentSettings = useEnvironmentSettings(environmentId);
  const [savingKeys, setSavingKeys] = useState<ReadonlySet<string>>(() => new Set());

  const [nameDraft, setNameDraft] = useState(settings.botName);
  const [syncedName, setSyncedName] = useState(settings.botName);
  if (syncedName !== settings.botName) {
    setSyncedName(settings.botName);
    setNameDraft(settings.botName);
  }

  const [instructionsDraft, setInstructionsDraft] = useState(settings.botCustomInstructions);
  const [syncedInstructions, setSyncedInstructions] = useState(settings.botCustomInstructions);
  if (syncedInstructions !== settings.botCustomInstructions) {
    setSyncedInstructions(settings.botCustomInstructions);
    setInstructionsDraft(settings.botCustomInstructions);
  }

  const isSaving = (key: string) => savingKeys.has(key);

  const patchSettings = async (patch: ServerSettingsPatch) => {
    if (!permitted) return;
    const keys = Object.keys(patch);
    if (keys.length === 0 || keys.some((key) => savingKeys.has(key))) return;
    setSavingKeys((current) => new Set([...current, ...keys]));
    await updateSettings({
      environmentId,
      input: { patch },
    }).finally(() => {
      setSavingKeys((current) => {
        const next = new Set(current);
        for (const key of keys) next.delete(key);
        return next;
      });
    });
  };

  const commitName = () => {
    const normalized = effectiveBotName(nameDraft);
    setNameDraft(normalized);
    if (normalized === settings.botName) return;
    void patchSettings({ botName: normalized });
  };

  const commitInstructions = () => {
    if (instructionsDraft === settings.botCustomInstructions) return;
    void patchSettings({ botCustomInstructions: instructionsDraft });
  };

  const botDisplayName = effectiveBotName(settings.botName);
  const instructionsDirty = instructionsDraft !== settings.botCustomInstructions;

  return (
    <SettingsSection
      id="bot"
      title={botDisplayName}
      icon={<BotPetIcon icon={settings.botIcon} />}
      description={gt`Customize the assistant's name, icon, model, supervision scope, and instructions.`}
    >
      <SettingsRow
        serverScoped
        title={gt`Enable ${{ name: botDisplayName }}`}
        settingKeys={["botEnabled"]}
        description={gt`Keep ${{ name: botDisplayName }} active on this environment to coordinate threads and deliveries.`}
        control={
          <Switch
            checked={settings.botEnabled}
            disabled={isSaving("botEnabled") || !permitted}
            aria-label={gt`Enable ${{ name: botDisplayName }}`}
            onCheckedChange={(checked) => void patchSettings({ botEnabled: Boolean(checked) })}
          />
        }
      />

      <SettingsRow
        serverScoped
        {...searchableSetting("bot-name")}
        title={gt`Name`}
        settingKeys={["botName"]}
        description={gt`Display name shown in navigation shortcuts, headers, and @ mentions (for example, @${{ name: botDisplayName }}).`}
        resetAction={
          settings.botName !== DEFAULT_BOT_NAME ? (
            <SettingResetButton
              ariaLabel={gt`Reset name to default`}
              onClick={() => {
                setNameDraft(DEFAULT_BOT_NAME);
                void patchSettings({ botName: DEFAULT_BOT_NAME });
              }}
            />
          ) : null
        }
        control={
          <div className="w-full sm:w-56">
            <Input
              id={`${formId}-bot-name`}
              size="sm"
              value={nameDraft}
              maxLength={80}
              placeholder={DEFAULT_BOT_NAME}
              aria-label={gt`Assistant name`}
              disabled={isSaving("botName") || !permitted}
              onChange={(event) => setNameDraft(event.target.value)}
              onBlur={commitName}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitName();
                } else if (event.key === "Escape") {
                  setNameDraft(settings.botName);
                }
              }}
            />
          </div>
        }
      />

      <SettingsRow
        serverScoped
        {...searchableSetting("bot-icon")}
        title={gt`Pet icon`}
        settingKeys={["botIcon"]}
        description={gt`Choose the icon displayed in the sidebar, top bar, and @ mention picker.`}
        control={
          <ToggleGroup
            variant="outline"
            size="sm"
            aria-label={gt`Pet icon`}
            value={[settings.botIcon]}
            onValueChange={(next) => {
              const selected = next[0];
              if (selected && isBotIconId(selected) && selected !== settings.botIcon) {
                void patchSettings({ botIcon: selected });
              }
            }}
          >
            {BOT_ICON_IDS.map((iconId) => {
              const label = m(BOT_ICON_LABELS[iconId]);
              return (
                <SharedTooltipTrigger
                  key={iconId}
                  label={label}
                  render={
                    <Toggle
                      value={iconId}
                      aria-label={label}
                      disabled={isSaving("botIcon") || !permitted}
                    />
                  }
                >
                  <BotPetIcon icon={iconId} />
                </SharedTooltipTrigger>
              );
            })}
          </ToggleGroup>
        }
      />

      <BotModelRow
        environmentId={environmentId}
        settingId="bot-model"
        settingKey="botModelSelection"
        title={gt`Model`}
        description={gt`Choose a dedicated model for ${{ name: botDisplayName }}, or let it follow your ready default provider automatically.`}
        autoLabel={gt`Automatic (ready default)`}
        customLabel={gt`Custom model`}
        resetCustomAriaLabel={gt`Reset model to automatic`}
        value={settings.botModelSelection}
        saving={isSaving("botModelSelection")}
        permitted={permitted}
        environmentSettings={environmentSettings}
        providers={providers}
        onChange={(next) => void patchSettings({ botModelSelection: next })}
      />

      <BotModelRow
        environmentId={environmentId}
        settingId="bot-supervision-model"
        settingKey="botLaneModelSelection"
        title={gt`Supervision model`}
        description={gt`Use a lightweight, fast model for background supervision and remediation, or reuse the same model as ${{ name: botDisplayName }}.`}
        autoLabel={gt`Same as ${{ name: botDisplayName }}`}
        customLabel={gt`Custom model`}
        resetCustomAriaLabel={gt`Reset supervision model to same as ${{ name: botDisplayName }}`}
        value={settings.botLaneModelSelection}
        saving={isSaving("botLaneModelSelection")}
        permitted={permitted}
        environmentSettings={environmentSettings}
        providers={providers}
        onChange={(next) => void patchSettings({ botLaneModelSelection: next })}
      />

      <SettingsRow
        serverScoped
        {...searchableSetting("bot-supervision-scope")}
        title={gt`Supervision`}
        settingKeys={["botGlobalSupervision"]}
        description={
          settings.botGlobalSupervision
            ? gt`Automatically supervise all active top-level threads on this environment unless paused per thread.`
            : gt`Supervise only threads where you @-mention ${{ name: botDisplayName }}, threads it starts, or threads manually resumed in the thread menu.`
        }
        control={
          <div className="w-full sm:w-64">
            <Select
              value={settings.botGlobalSupervision ? "all" : "mentions"}
              disabled={isSaving("botGlobalSupervision") || !permitted}
              onValueChange={(value) => {
                if (value !== "all" && value !== "mentions") return;
                const nextGlobal = value === "all";
                if (nextGlobal === settings.botGlobalSupervision) return;
                void patchSettings({ botGlobalSupervision: nextGlobal });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Supervision scope`}>
                <SelectValue>
                  {settings.botGlobalSupervision
                    ? gt`Supervise all active threads`
                    : gt`Only threads I @-mention`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="all">{gt`Supervise all active threads`}</SelectItem>
                <SelectItem value="mentions">{gt`Only threads I @-mention`}</SelectItem>
              </SelectPopup>
            </Select>
          </div>
        }
      />

      <SettingsRow
        serverScoped
        {...searchableSetting("bot-auto-remediate")}
        title={gt`Automatically fix issues before reporting`}
        settingKeys={["botAutoRemediate"]}
        description={gt`Wake coding threads to fix failing checks, merge conflicts, or clear review feedback before reporting back. Permission approvals still require you.`}
        control={
          <Switch
            checked={settings.botAutoRemediate}
            disabled={isSaving("botAutoRemediate") || !permitted}
            onCheckedChange={(checked) =>
              void patchSettings({ botAutoRemediate: Boolean(checked) })
            }
            aria-label={gt`Automatically fix issues before reporting`}
          />
        }
      />

      <SettingsRow
        serverScoped
        {...searchableSetting("bot-custom-instructions")}
        title={gt`Custom instructions`}
        settingKeys={["botCustomInstructions"]}
        description={gt`Additional persona, workflow, or repository guidelines synced to ${{ name: botDisplayName }}'s AGENTS.md.`}
      >
        <div className="mt-2 grid gap-2">
          <Textarea
            id={`${formId}-bot-instructions`}
            value={instructionsDraft}
            maxLength={16000}
            rows={4}
            placeholder={gt`Add custom instructions for ${{ name: botDisplayName }}…`}
            aria-label={gt`Custom instructions`}
            disabled={isSaving("botCustomInstructions") || !permitted}
            onChange={(event) => setInstructionsDraft(event.target.value)}
            onBlur={commitInstructions}
          />
          {instructionsDirty ? (
            <div className="flex items-center justify-end gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={isSaving("botCustomInstructions")}
                onClick={() => setInstructionsDraft(settings.botCustomInstructions)}
              >
                {gt`Discard`}
              </Button>
              <Button
                size="xs"
                disabled={isSaving("botCustomInstructions") || !permitted}
                onClick={commitInstructions}
              >
                {isSaving("botCustomInstructions") ? <Spinner /> : null}
                {gt`Save`}
              </Button>
            </div>
          ) : null}
        </div>
      </SettingsRow>

      <AdvancedSettings targetIds={ADVANCED_BOT_SETTING_IDS.map((id) => searchableSetting(id).id)}>
        <SettingsRow
          serverScoped
          {...searchableSetting("bot-entry-placement")}
          title={gt`Entry position`}
          settingKeys={["botEntryPlacement"]}
          description={gt`Where the shortcut to ${{ name: botDisplayName }} appears.`}
          resetAction={
            settings.botEntryPlacement !== DEFAULT_BOT_ENTRY_PLACEMENT ? (
              <SettingResetButton
                ariaLabel={gt`Reset entry position to default`}
                onClick={() =>
                  void patchSettings({ botEntryPlacement: DEFAULT_BOT_ENTRY_PLACEMENT })
                }
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-64">
              <Select
                value={settings.botEntryPlacement}
                disabled={isSaving("botEntryPlacement") || !permitted}
                onValueChange={(value) => {
                  if (!isBotEntryPlacement(value) || value === settings.botEntryPlacement) return;
                  void patchSettings({ botEntryPlacement: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Entry position`}>
                  <SelectValue>
                    {settings.botEntryPlacement === "composer_top"
                      ? gt`Above chat composer`
                      : gt`Bottom of left sidebar`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="sidebar_footer">{gt`Bottom of left sidebar`}</SelectItem>
                  <SelectItem value="composer_top">{gt`Above chat composer`}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-watchdog-semantic-inspection")}
          title={gt`Semantic stall inspection`}
          settingKeys={["botWatchdogSemanticInspection"]}
          description={gt`Let the watchdog occasionally ask a lightweight text model whether a long-running watched thread is semantically stuck. Only runs when no tools have advanced and a lightweight model is configured.`}
          control={
            <Switch
              checked={settings.botWatchdogSemanticInspection}
              disabled={isSaving("botWatchdogSemanticInspection") || !permitted}
              onCheckedChange={(checked) =>
                void patchSettings({ botWatchdogSemanticInspection: Boolean(checked) })
              }
              aria-label={gt`Semantic stall inspection`}
            />
          }
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-auto-triage-new-issues")}
          title={gt`Pre-triage newly assigned issues`}
          settingKeys={["botAutoTriageNewIssues"]}
          description={gt`When enabled, only the moment you turn it on is recorded as a watermark and existing issues are never replayed. After that, each newly opened or newly assigned requirement gets a read-only three-line pre-triage card in the Router inbox. It never edits code, posts tracker comments, or opens a pull request.`}
          control={
            <Switch
              checked={settings.botAutoTriageNewIssues}
              disabled={isSaving("botAutoTriageNewIssues") || !permitted}
              onCheckedChange={(checked) =>
                void patchSettings({ botAutoTriageNewIssues: Boolean(checked) })
              }
              aria-label={gt`Pre-triage newly assigned issues`}
            />
          }
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-activity-window")}
          title={gt`Subagent and side chat history`}
          settingKeys={["botActivityWindow"]}
          description={gt`How far back ${{ name: botDisplayName }}'s panel shows finished subagents and side chats. Running work always stays visible.`}
          resetAction={
            settings.botActivityWindow !== DEFAULT_BOT_ACTIVITY_WINDOW ? (
              <SettingResetButton
                ariaLabel={gt`Reset history range to default`}
                onClick={() =>
                  void patchSettings({ botActivityWindow: DEFAULT_BOT_ACTIVITY_WINDOW })
                }
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-64">
              <Select
                value={settings.botActivityWindow}
                disabled={isSaving("botActivityWindow") || !permitted}
                onValueChange={(value) => {
                  if (!isBotActivityWindow(value) || value === settings.botActivityWindow) return;
                  void patchSettings({ botActivityWindow: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Subagent and side chat history`}>
                  <SelectValue>
                    {settings.botActivityWindow === "1h"
                      ? gt`Last hour`
                      : settings.botActivityWindow === "6h"
                        ? gt`Last 6 hours`
                        : settings.botActivityWindow === "7d"
                          ? gt`Last 7 days`
                          : settings.botActivityWindow === "all"
                            ? gt`All history`
                            : gt`Last 24 hours`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="1h">{gt`Last hour`}</SelectItem>
                  <SelectItem value="6h">{gt`Last 6 hours`}</SelectItem>
                  <SelectItem value="24h">{gt`Last 24 hours`}</SelectItem>
                  <SelectItem value="7d">{gt`Last 7 days`}</SelectItem>
                  <SelectItem value="all">{gt`All history`}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <BotWechatSettingsRows
          environmentId={environmentId}
          botName={botDisplayName}
          botThreadId={settings.botThreadId}
          botWechatEnabled={settings.botWechatEnabled}
          disabled={isSaving("botWechatEnabled") || !permitted}
          enabledByPermission={permitted}
          onToggleWechatEnabled={(checked) => void patchSettings({ botWechatEnabled: checked })}
        />

        <BotDetailsItemsRow />
      </AdvancedSettings>
    </SettingsSection>
  );
}

function BotWechatSettingsRows({
  environmentId,
  botName,
  botThreadId,
  botWechatEnabled,
  disabled,
  enabledByPermission,
  onToggleWechatEnabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly botThreadId: ThreadId | null;
  readonly botWechatEnabled: boolean;
  readonly disabled: boolean;
  readonly enabledByPermission: boolean;
  readonly onToggleWechatEnabled: (checked: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const searchableSetting = useSearchableSetting();
  const canMutateWechat = useAtomValue(
    serverEnvironment.mutateWechat.permissionAtom(environmentId),
  );
  const canEnsureBot = useAtomValue(serverEnvironment.ensureBot.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    canMutateWechat && botWechatEnabled
      ? serverEnvironment.wechat({ environmentId, input: {} })
      : null,
  );
  const mutateWechat = useAtomCommand(serverEnvironment.mutateWechat, { reportFailure: false });
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const [binding, setBinding] = useState(false);

  const state = query.data;
  const isPaired = Boolean(state?.botId);
  const isBoundToBot =
    isPaired &&
    (state?.threadId === null || (botThreadId !== null && state?.threadId === botThreadId));

  const openWechatSettings = () => {
    void navigate({ to: "/settings/access", hash: "wechat" });
  };

  const bindToBot = async () => {
    if (binding || !canMutateWechat || !state?.botId) return;
    setBinding(true);
    let targetThreadId = botThreadId;
    if (targetThreadId === null) {
      if (!canEnsureBot) {
        setBinding(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not bind WeChat`,
            description: gt`Permission required to start the assistant.`,
          }),
        );
        return;
      }
      const ensured = await ensureBot({ environmentId, input: {} });
      if (ensured._tag !== "Success") {
        setBinding(false);
        if (!isAtomCommandInterrupted(ensured)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not bind WeChat`,
              description:
                thrownErrorMessage(squashAtomCommandFailure(ensured), m) ?? gt`An error occurred.`,
            }),
          );
        }
        return;
      }
      targetThreadId = ensured.value.threadId;
    }
    const result = await mutateWechat({
      environmentId,
      input: {
        type: "configure",
        threadId: targetThreadId,
        pushEnabled: state.pushEnabled,
        pushAllThreads: state.pushAllThreads,
      },
    });
    setBinding(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not bind WeChat`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const status = !canMutateWechat
    ? gt`Access management permission required to configure WeChat.`
    : query.error !== null
      ? gt`Could not check the WeChat connection.`
      : state === null
        ? gt`Checking WeChat connection…`
        : !isPaired
          ? gt`Connect WeChat to chat with ${{ name: botName }} and receive updates remotely.`
          : isBoundToBot
            ? gt`WeChat is bound to ${{ name: botName }}. Messages and summaries will be delivered there.`
            : gt`WeChat is connected. Bind it directly to ${{ name: botName }} to chat from WeChat.`;

  const firstRowProps = searchableSetting("bot-wechat");
  return (
    <>
      <SettingsRow
        serverScoped
        {...firstRowProps}
        title={gt`Enable WeChat connection`}
        settingKeys={["botWechatEnabled"]}
        description={gt`Let ${{ name: botName }} chat and send updates through WeChat. Connect it once, then manage the binding below.`}
        control={
          <Switch
            checked={botWechatEnabled}
            disabled={disabled || !enabledByPermission}
            onCheckedChange={(checked) => onToggleWechatEnabled(Boolean(checked))}
            aria-label={gt`Enable WeChat connection`}
          />
        }
      />
      {botWechatEnabled ? (
        <SettingsRow
          title={gt`WeChat`}
          description={status}
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {isPaired && !isBoundToBot ? (
                <Button
                  size="sm"
                  disabled={!canMutateWechat || binding}
                  onClick={() => void bindToBot()}
                >
                  {binding ? <Spinner /> : null}
                  {gt`Bind WeChat to ${{ name: botName }}`}
                </Button>
              ) : null}
              <Button size="sm" variant="outline" onClick={openWechatSettings}>
                {isPaired ? gt`Manage WeChat` : gt`Connect WeChat`}
              </Button>
            </div>
          }
        />
      ) : null}
    </>
  );
}
