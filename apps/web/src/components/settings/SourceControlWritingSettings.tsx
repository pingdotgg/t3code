import { Link, useNavigate } from "@tanstack/react-router";
import { BetaBadge } from "./SettingsFields";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderCheckoutInvestigationCapable } from "@t3tools/contracts/server";
import {
  type ServerSettings,
  type SourceControlWritingStyleMode,
  DEFAULT_UNIFIED_SETTINGS,
} from "@t3tools/contracts/settings";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import {
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
} from "@t3tools/shared/serverSettings";
import { msg, T, useGT, useMessages } from "gt-react";

import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { separateModelSeed, useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useSettingsScope } from "./SettingsScopeContext";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useTextGenerationTargets } from "../../textGenerators";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../modelSelection";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { InstructionsRow } from "./InstructionsRow";
import { SettingsScopePicker } from "./SettingsScopeSentence";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";

const MODE_OPTIONS: Record<SourceControlWritingStyleMode, { label: string; description: string }> =
  {
    repo_conventions: {
      label: msg("Repository style"),
      description: msg(
        "Commit messages and pull request titles and descriptions match each project's history.",
      ),
    },
    conventional_commits: {
      label: msg("Conventional Commits"),
      description: msg(
        "Conventional Commit prefixes, with short pull request titles and descriptions.",
      ),
    },
    custom: {
      label: msg("Custom instructions"),
      description: msg(
        "Your instructions shape commit messages and pull request titles and descriptions.",
      ),
    },
  };

/** The model that writes commit and pull request text, and the agents it can come from. */
function useWriterModel() {
  const settings = useScopedSettings();
  const { environment, target } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const textGenerationProviders = serverProviders.filter(
    (provider) => provider.supportsTextGeneration !== false,
  );
  // Text generators may write source control text, but never review guides.
  const writerTargets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: textGenerationProviders,
    projectId: target?.projectId ?? null,
    selections: [settings.sourceControlWriterModelSelection, settings.textGenerationModelSelection],
  });
  const writerEntries = writerTargets.entries;
  const projectEnabledInstanceIds = new Set(
    writerEntries
      .filter((entry) => entry.enabled && entry.isAvailable)
      .map((entry) => entry.instanceId),
  );
  const projectEffectiveTextGenerationProviders = writerTargets.providers.filter((provider) =>
    projectEnabledInstanceIds.has(provider.instanceId),
  );
  const defaultModelSelection = resolveAppModelSelectionState(
    settings,
    projectEffectiveTextGenerationProviders,
  );
  const activeSelection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection: resolveSourceControlWriterModelSelection(
        settings,
        projectEffectiveTextGenerationProviders,
        target?.projectId ?? null,
      ),
    },
    projectEffectiveTextGenerationProviders,
  );
  return {
    environmentId,
    textGenerationProviders,
    writerEntries,
    projectEffectiveTextGenerationProviders,
    defaultModelSelection,
    activeSelection,
  };
}

export function SourceControlWritingSettingsSection() {
  const subsection = useSettingsSubsection();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { targets } = useSettingsScope();
  const styleFieldMixed = (field: keyof ServerSettings["sourceControlWritingStyle"]) => {
    const first = targets[0];
    return (
      first !== undefined &&
      targets.some(
        (candidate) =>
          candidate.settings.sourceControlWritingStyle[field] !==
          first.settings.sourceControlWritingStyle[field],
      )
    );
  };
  const modeMixed = styleFieldMixed("mode");
  const instructionsMixed = styleFieldMixed("customInstructions");
  const templatesMixed = styleFieldMixed("followChangeRequestTemplates");
  const style = settings.sourceControlWritingStyle;
  const defaults = DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle;

  return (
    <SettingsSection
      {...subsection("source-control-text-generation")}
      description={
        <T>
          The model that writes them is set in{" "}
          <Link
            to="/settings/threads"
            hash={setting("source-control-writer-model").id}
            className="underline underline-offset-2 hover:text-foreground"
          >
            Thread defaults
          </Link>
          .
        </T>
      }
    >
      <SettingsRow
        serverScoped
        settingKeys={["sourceControlWritingStyle"]}
        settingField={["mode", "customInstructions"]}
        mixed={modeMixed || instructionsMixed}
        {...setting("source-control-writing-style")}
        description={
          modeMixed || style.mode === "custom"
            ? undefined
            : messages(MODE_OPTIONS[style.mode].description)
        }
        resetAction={
          modeMixed ||
          instructionsMixed ||
          style.mode !== defaults.mode ||
          style.customInstructions !== defaults.customInstructions ? (
            <SettingResetButton
              ariaLabel={gt`Reset commit and pull request writing to default`}
              onClick={() =>
                updateSettings({
                  sourceControlWritingStyle: {
                    mode: defaults.mode,
                    customInstructions: defaults.customInstructions,
                  },
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={modeMixed ? null : style.mode}
            onValueChange={(value) =>
              updateSettings({
                sourceControlWritingStyle: { mode: value as SourceControlWritingStyleMode },
              })
            }
          >
            <SelectTrigger size="sm" aria-label={gt`Commit and pull request writing`}>
              <SelectValue>
                {(value: SourceControlWritingStyleMode | null) =>
                  value === null ? gt`Mixed` : messages(MODE_OPTIONS[value].label)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {(Object.keys(MODE_OPTIONS) as SourceControlWritingStyleMode[]).map((mode) => (
                <SelectItem key={mode} hideIndicator value={mode}>
                  {messages(MODE_OPTIONS[mode].label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {!modeMixed && style.mode === "custom" ? (
        <InstructionsRow
          key={targets.map((entry) => `${entry.environmentId}:${entry.projectId}`).join(",")}
          title={gt`Instructions`}
          settingKeys={["sourceControlWritingStyle"]}
          settingField={["mode", "customInstructions"]}
          description={gt`For commit messages and pull request titles and descriptions.`}
          value={style.customInstructions}
          mixed={instructionsMixed}
          placeholder={gt`Keep commit subjects under 60 characters. Keep pull request descriptions short and plain.`}
          resetLabel={gt`Reset commit and pull request instructions to default`}
          toPatch={(customInstructions) => ({ sourceControlWritingStyle: { customInstructions } })}
        />
      ) : null}

      <SettingsRow
        serverScoped
        settingKeys={["sourceControlWritingStyle"]}
        settingField="followChangeRequestTemplates"
        mixed={templatesMixed}
        {...setting("follow-change-request-templates")}
        description={gt`Use the repository's pull request template when it has one.`}
        resetAction={
          templatesMixed ||
          style.followChangeRequestTemplates !== defaults.followChangeRequestTemplates ? (
            <SettingResetButton
              ariaLabel={gt`Reset pull request templates to default`}
              onClick={() =>
                updateSettings({
                  sourceControlWritingStyle: {
                    followChangeRequestTemplates: defaults.followChangeRequestTemplates,
                  },
                })
              }
            />
          ) : null
        }
        control={
          <Switch
            mixed={templatesMixed}
            checked={templatesMixed ? false : style.followChangeRequestTemplates}
            onCheckedChange={(checked) =>
              updateSettings({
                sourceControlWritingStyle: {
                  followChangeRequestTemplates: Boolean(checked),
                },
              })
            }
            aria-label={gt`Follow pull request templates`}
          />
        }
      />
    </SettingsSection>
  );
}

export function SourceControlWriterModelRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { connectedEnvironments, configPending, targets, target } = useSettingsScope();
  const hasServerTargets = connectedEnvironments.length > 0;
  const mixedWriterModel = useScopedSettingsMixed(["sourceControlWriterModelSelection"]);
  const {
    environmentId,
    writerEntries,
    projectEffectiveTextGenerationProviders,
    defaultModelSelection,
    activeSelection,
  } = useWriterModel();
  const usesDedicatedModel = settings.sourceControlWriterModelSelection !== null;
  const canEnableDedicatedModel = writerEntries.some(
    (entry) =>
      entry.instanceId === defaultModelSelection.instanceId && entry.enabled && entry.isAvailable,
  );
  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    projectEffectiveTextGenerationProviders,
    activeSelection.instanceId,
    activeSelection.model,
  );
  const writerModelDisabledReason = useScopedModelDisabledReason(
    "sourceControlWriterModelSelection",
    settings,
    writerEntries,
  );
  const writerInstanceEntry = writerEntries.find(
    (entry) => entry.instanceId === activeSelection.instanceId,
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["sourceControlWriterModelSelection"]}
      {...setting("source-control-writer-model")}
      description={gt`Also names branches and bookmarks. Off uses the text generation model.`}
      control={
        !hasServerTargets ? (
          <span className="text-sm text-muted-foreground">
            {configPending ? (
              <T>Loading…</T>
            ) : (
              <T>Connect an environment to choose its source control writer model.</T>
            )}
          </span>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {(usesDedicatedModel || mixedWriterModel) && !canEnableDedicatedModel ? (
              <span className="text-sm text-muted-foreground">
                <T>No text generation providers available.</T>
              </span>
            ) : null}
            {(usesDedicatedModel || mixedWriterModel) && canEnableDedicatedModel ? (
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={activeSelection.instanceId}
                model={activeSelection.model}
                lockedProvider={null}
                instanceEntries={writerEntries}
                modelOptionsByInstance={modelOptionsByInstance}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt`Source control writer model`}
                {...(mixedWriterModel ? { triggerLabel: gt`Mixed` } : {})}
                {...(environmentId
                  ? {
                      onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
                        void navigate({
                          to: "/settings/providers",
                          search: { environmentId, instanceId },
                        });
                      },
                    }
                  : {})}
                getModelDisabledReason={writerModelDisabledReason}
                onInstanceModelChange={(instanceId, model) => {
                  const reason = writerModelDisabledReason(instanceId, model);
                  if (reason) {
                    toastManager.add({
                      type: "error",
                      title: gt`Source control writer model not saved`,
                      description: reason,
                    });
                    return;
                  }
                  updateSettings({
                    sourceControlWriterModelSelection: pickModelSelection(
                      mixedWriterModel ? null : activeSelection,
                      instanceId,
                      model,
                    ),
                  });
                }}
              />
            ) : null}
            {usesDedicatedModel &&
            canEnableDedicatedModel &&
            !mixedWriterModel &&
            writerInstanceEntry ? (
              <TraitsPicker
                provider={writerInstanceEntry.driverKind}
                models={writerInstanceEntry.models}
                model={activeSelection.model}
                modelOptions={activeSelection.options ?? []}
                allowPromptInjectedEffort={false}
                includePlanAgent={selectsPlanAgent(activeSelection.options)}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  updateSettings({
                    sourceControlWriterModelSelection: createModelSelection(
                      activeSelection.instanceId,
                      activeSelection.model,
                      options,
                    ),
                  })
                }
              />
            ) : null}
            <Switch
              mixed={mixedWriterModel}
              checked={mixedWriterModel ? false : usesDedicatedModel}
              disabled={(mixedWriterModel || !usesDedicatedModel) && !canEnableDedicatedModel}
              onCheckedChange={(checked) => {
                if (!checked) {
                  updateSettings({ sourceControlWriterModelSelection: null });
                  return;
                }
                const seed = separateModelSeed({
                  key: "sourceControlWriterModelSelection",
                  targets,
                  source: target,
                  settings,
                  providers: projectEffectiveTextGenerationProviders,
                  entries: writerEntries,
                  preferred: defaultModelSelection,
                });
                const reason = writerModelDisabledReason(seed.instanceId, seed.model);
                if (reason) {
                  toastManager.add({
                    type: "error",
                    title: gt`Writer model not saved`,
                    description: reason,
                  });
                  return;
                }
                updateSettings({ sourceControlWriterModelSelection: seed });
              }}
              aria-label={gt`Use a separate source control writer model`}
            />
          </div>
        )
      }
    />
  );
}

/** Guides save per environment and project, so the section brings its own picker. */
export function ReviewGuideSettings() {
  const subsection = useSettingsSubsection();
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments, targets, target } = useSettingsScope();
  const hasServerTargets = connectedEnvironments.length > 0;
  const mixedReviewGuidesEnabled = useScopedSettingsMixed(["reviewGuidesEnabled"]);
  const mixedReviewGuideModel = useScopedSettingsMixed(["reviewGuideModelSelection"]);
  const mixedReviewGuideInstructions = useScopedSettingsMixed(["reviewGuideInstructions"]);
  const { environmentId, textGenerationProviders, activeSelection } = useWriterModel();
  const reviewGuideProviders = textGenerationProviders.filter(
    isProviderCheckoutInvestigationCapable,
  );
  const instanceEntries = providerInstanceEntriesFor(
    reviewGuideProviders,
    settings,
    target?.projectId ?? null,
  );
  const usesReviewGuideModel = settings.reviewGuideModelSelection !== null;
  // Resolve against agents this project can use, so the fallback never lands on one it turned off.
  const projectAgentProviders = reviewGuideProviders.filter((provider) =>
    instanceEntries.some(
      (entry) => entry.instanceId === provider.instanceId && entry.enabled && entry.isAvailable,
    ),
  );
  const reviewGuideSelection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection: resolveReviewGuideModelSelection(
        settings,
        projectAgentProviders,
        target?.projectId ?? null,
      ),
    },
    projectAgentProviders,
  );
  const reviewGuideModelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    projectAgentProviders,
    reviewGuideSelection.instanceId,
    reviewGuideSelection.model,
  );
  const reviewGuideModelDisabledReason = useScopedModelDisabledReason(
    "reviewGuideModelSelection",
    settings,
    instanceEntries,
  );
  const canEnableReviewGuideModel = instanceEntries.some(
    (entry) =>
      entry.instanceId === reviewGuideSelection.instanceId && entry.enabled && entry.isAvailable,
  );
  const reviewGuideInstanceEntry = instanceEntries.find(
    (entry) => entry.instanceId === reviewGuideSelection.instanceId,
  );

  return (
    <SettingsSection
      {...subsection("review-guides-section")}
      headerAction={
        <SettingsScopePicker
          sharedByProjects={!settings.reviewGuidesEnabled && !mixedReviewGuidesEnabled}
        />
      }
    >
      <SettingsRow
        serverScoped
        settingKeys={["reviewGuidesEnabled"]}
        mixed={mixedReviewGuidesEnabled}
        {...setting("review-guides")}
        badge={<BetaBadge />}
        description={gt`A Guide tab where an agent explains the changes and what needs your decision.`}
        control={
          <Switch
            mixed={mixedReviewGuidesEnabled}
            checked={mixedReviewGuidesEnabled ? false : settings.reviewGuidesEnabled}
            onCheckedChange={(checked) => updateSettings({ reviewGuidesEnabled: Boolean(checked) })}
            aria-label={gt`Review guides`}
          />
        }
      />

      {settings.reviewGuidesEnabled || mixedReviewGuidesEnabled ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["reviewGuideModelSelection"]}
            {...setting("review-guide-model")}
            description={gt`Off uses the commit and pull request model, or Codex or Claude if that one is a text generator.`}
            control={
              !hasServerTargets ? (
                <span className="text-sm text-muted-foreground">
                  <T>Connect an environment to choose its review guide model.</T>
                </span>
              ) : (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {(usesReviewGuideModel || mixedReviewGuideModel) && canEnableReviewGuideModel ? (
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={reviewGuideSelection.instanceId}
                      model={reviewGuideSelection.model}
                      lockedProvider={null}
                      instanceEntries={instanceEntries}
                      modelOptionsByInstance={reviewGuideModelOptionsByInstance}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      triggerAriaLabel={gt`Review guide model`}
                      {...(mixedReviewGuideModel ? { triggerLabel: gt`Mixed` } : {})}
                      getModelDisabledReason={reviewGuideModelDisabledReason}
                      onInstanceModelChange={(instanceId, model) => {
                        const reason = reviewGuideModelDisabledReason(instanceId, model);
                        if (reason) {
                          toastManager.add({
                            type: "error",
                            title: gt`Review guide model not saved`,
                            description: reason,
                          });
                          return;
                        }
                        updateSettings({
                          reviewGuideModelSelection: pickModelSelection(
                            mixedReviewGuideModel ? null : reviewGuideSelection,
                            instanceId,
                            model,
                          ),
                        });
                      }}
                    />
                  ) : null}
                  {usesReviewGuideModel &&
                  canEnableReviewGuideModel &&
                  !mixedReviewGuideModel &&
                  reviewGuideInstanceEntry ? (
                    <TraitsPicker
                      provider={reviewGuideInstanceEntry.driverKind}
                      models={reviewGuideInstanceEntry.models}
                      model={reviewGuideSelection.model}
                      modelOptions={reviewGuideSelection.options ?? []}
                      allowPromptInjectedEffort={false}
                      includePlanAgent={selectsPlanAgent(reviewGuideSelection.options)}
                      triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                      onModelOptionsChange={(options) =>
                        updateSettings({
                          reviewGuideModelSelection: createModelSelection(
                            reviewGuideSelection.instanceId,
                            reviewGuideSelection.model,
                            options,
                          ),
                        })
                      }
                    />
                  ) : null}
                  <Switch
                    mixed={mixedReviewGuideModel}
                    checked={mixedReviewGuideModel ? false : usesReviewGuideModel}
                    disabled={!usesReviewGuideModel && !canEnableReviewGuideModel}
                    onCheckedChange={(checked) => {
                      if (!checked) {
                        updateSettings({ reviewGuideModelSelection: null });
                        return;
                      }
                      const seedCandidates = [
                        activeSelection,
                        reviewGuideSelection,
                        ...projectAgentProviders.map((provider) =>
                          resolveAppModelSelectionState(settings, [provider]),
                        ),
                      ];
                      const isUsableSeed = (candidate: typeof activeSelection) =>
                        projectAgentProviders.some(
                          (provider) => provider.instanceId === candidate.instanceId,
                        ) &&
                        reviewGuideModelDisabledReason(candidate.instanceId, candidate.model) ===
                          null;
                      const seed = seedCandidates.find(isUsableSeed) ?? reviewGuideSelection;
                      const reason = reviewGuideModelDisabledReason(seed.instanceId, seed.model);
                      if (reason) {
                        toastManager.add({
                          type: "error",
                          title: gt`Review guide model not saved`,
                          description: reason,
                        });
                        return;
                      }
                      updateSettings({
                        reviewGuideModelSelection: createModelSelection(
                          seed.instanceId,
                          seed.model,
                          seed.options,
                        ),
                      });
                    }}
                    aria-label={gt`Use a separate review guide model`}
                  />
                </div>
              )
            }
          />

          <InstructionsRow
            key={targets.map((entry) => `${entry.environmentId}:${entry.projectId}`).join(",")}
            {...setting("review-guide-instructions")}
            settingKeys={["reviewGuideInstructions"]}
            description={gt`What to show first, dwell on, or skip.`}
            value={settings.reviewGuideInstructions}
            mixed={mixedReviewGuideInstructions}
            placeholder={gt`Show service interfaces before implementations. Skip test files unless they change behavior. Keep summaries to two sentences.`}
            resetLabel={gt`Reset review guide instructions to default`}
            toPatch={(reviewGuideInstructions) => ({ reviewGuideInstructions })}
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
