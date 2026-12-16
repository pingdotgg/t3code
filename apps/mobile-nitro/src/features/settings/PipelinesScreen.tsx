import { useAtomValue } from "@effect/atom-react";
import {
  describePipelineSteps,
  draftStepCompaction,
  draftToUpsertInput,
  emptyPipelineDraft,
  moveStep,
  newStepDraft,
  pipelineDraftIssues,
  pipelineToDraft,
  starterToDraft,
  type PipelineDraft,
  type PipelineStepDraft,
} from "@t3tools/client-runtime/pipeline-editor";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  normalizeSkillName,
  PIPELINE_MAX_STEPS,
  PIPELINE_STEP_SKILLS_MAX,
  type EnvironmentId,
  type PipelineDefinition,
} from "@t3tools/contracts";
import { PIPELINE_STARTERS } from "@t3tools/shared/pipelineStarters";
import { resolveStepIds } from "@t3tools/shared/pipelineStepIds";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { openModelPickerForDraft, RUNTIME_MODE_CHOICES } from "../modelPicker/ModelPicker.tsx";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import { ActionRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { EllipsisMenu } from "./EllipsisMenu.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import {
  draftHasCustomModels,
  pipelineAvailableInstanceIds,
  pipelineStepDefaults,
  supportsPipelines,
  withDraftModel,
} from "./pipelineEditor.ts";
import { Caption, FormField, ValueRow } from "./ScheduledTasksScreen.tsx";

type Navigation = StackNavigationProp<SettingsRoutes>;

const BLANK_PIPELINE = "blank";

const pipelinesAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.pipelinesLive({ environmentId, input: {} });

function newId(): string {
  return randomUUID();
}

function alertFailure(title: string, result: AtomCommandResult<unknown, unknown>): void {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    void showAlert(title, String(squashAtomCommandFailure(result)));
  }
}

export function PipelinesScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  return (
    <SettingsPage>
      {targets.length === 0 ? (
        <Note>{m(msg("Connect an environment to view and create pipelines."))}</Note>
      ) : null}
      {targets.map((target) =>
        supportsPipelines(target.serverConfig) ? (
          <EnvironmentPipelines key={target.environmentId} target={target} />
        ) : (
          <GroupedSection key={target.environmentId} title={target.label}>
            <TextBlock
              lines={[m(msg("This server doesn't support pipelines yet. Update it to use them."))]}
            />
          </GroupedSection>
        ),
      )}
    </SettingsPage>
  );
}

function EnvironmentPipelines(props: { readonly target: SettingsTarget }) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<Navigation>();
  const environmentId = props.target.environmentId;
  const result = useAtomValue(pipelinesAtom(environmentId));
  const canOperate = useAtomValue(serverEnvironment.upsertPipeline.permissionAtom(environmentId));
  const data = AsyncResult.getOrElse(result, () => null);
  const pipelines = data?.pipelines ?? [];
  const status =
    result._tag === "Failure"
      ? Cause.hasInterruptsOnly(result.cause)
        ? m(msg("The connection dropped before the pipelines loaded."))
        : m(msg("Could not load pipelines."))
      : data === null
        ? m(msg("Loading pipelines…"))
        : pipelines.length === 0
          ? m(msg("No pipelines yet."))
          : null;

  const edit = (pipeline: PipelineDefinition) =>
    navigation.push("Pipeline", { environmentId, pipelineId: pipeline.id, starter: null });
  const confirmDelete = async (pipeline: PipelineDefinition) => {
    const choice = await showAlert(m(msg("Delete pipeline?")), pipeline.name, [
      { title: m(msg("Cancel")), style: "cancel" },
      {
        title: m(msg({ context: "verb, deletes a pipeline" })`Delete`),
        style: "destructive",
      },
    ]);
    if (choice !== 1) return;
    const outcome = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.deletePipeline,
      { environmentId, input: { id: pipeline.id } },
      { reportFailure: false },
    );
    alertFailure(m(msg("Could not delete pipeline")), outcome);
  };

  return (
    <GroupedSection title={props.target.label}>
      {status === null ? null : (
        <TextBlock
          key="status"
          lines={[status]}
          {...(result._tag === "Failure" ? { tone: "danger" as const } : {})}
        />
      )}
      {pipelines.map((pipeline) => (
        <View
          key={pipeline.id}
          layout={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 4,
            paddingLeft: 18,
            paddingRight: 10,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <Pressable onPress={() => edit(pipeline)} layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="label">
              {pipeline.name}
            </Text>
            <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
              {describePipelineSteps(pipeline.steps, m)}
            </Text>
          </Pressable>
          <EllipsisMenu
            accessibilityTitle={m(msg`Actions for ${{ name: pipeline.name }}`)}
            items={[
              { id: "edit", title: m(msg({ context: "verb, edits a pipeline" })`Edit`) },
              {
                id: "delete",
                title: m(msg({ context: "verb, deletes a pipeline" })`Delete`),
                destructive: true,
                disabled: !canOperate,
              },
            ]}
            onSelect={(id) => {
              if (id === "edit") edit(pipeline);
              else if (id === "delete") void confirmDelete(pipeline);
            }}
          />
        </View>
      ))}
      {canOperate ? (
        <View
          key="new"
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 14,
            minHeight: 48,
            paddingLeft: 18,
            paddingRight: 18,
          }}
        >
          <Icon name="plus" size={22} color={theme.icon} />
          <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
            {m(msg("New pipeline"))}
          </Text>
          <MenuOverlay
            accessibilityTitle={m(msg("New pipeline"))}
            items={[
              {
                id: BLANK_PIPELINE,
                title: m(msg("Blank pipeline")),
                group: "blank",
                on: false,
              },
              ...PIPELINE_STARTERS.map((starter) => ({
                id: starter.key,
                title: starter.name,
                subtitle: starter.description,
                group: "starters",
                on: false,
              })),
            ]}
            onSelect={(id) =>
              navigation.push("Pipeline", {
                environmentId,
                pipelineId: null,
                starter: id === BLANK_PIPELINE ? null : id,
              })
            }
          />
        </View>
      ) : null}
    </GroupedSection>
  );
}

export function PipelineScreen() {
  const m = useMessages();
  const { environmentId, pipelineId, starter } = useRoute().params as SettingsRoutes["Pipeline"];
  const result = useAtomValue(pipelinesAtom(environmentId));
  const data = AsyncResult.getOrElse(result, () => null);
  if (pipelineId === null) {
    return (
      <PipelineEditor
        key={`${environmentId}:new:${starter ?? BLANK_PIPELINE}`}
        initialEnvironmentId={environmentId}
        pipeline={null}
        starterKey={starter}
      />
    );
  }
  if (data === null) {
    return (
      <SettingsPage>
        <Note>
          {result._tag === "Failure"
            ? m(msg("Could not load pipelines."))
            : m(msg("Loading pipelines…"))}
        </Note>
      </SettingsPage>
    );
  }
  const pipeline = data.pipelines.find((entry) => entry.id === pipelineId) ?? null;
  if (pipeline === null) {
    return (
      <SettingsPage>
        <Note tone="danger">{m(msg("This pipeline no longer exists."))}</Note>
      </SettingsPage>
    );
  }
  // Keyed by id: a live update of the pipeline must not wipe the draft.
  return (
    <PipelineEditor
      key={`${environmentId}:${pipeline.id}`}
      initialEnvironmentId={environmentId}
      pipeline={pipeline}
      starterKey={null}
    />
  );
}

function initialDraft(
  environmentId: EnvironmentId,
  pipeline: PipelineDefinition | null,
  starterKey: string | null,
): PipelineDraft {
  if (pipeline !== null) return pipelineToDraft(pipeline, newId);
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const starter = PIPELINE_STARTERS.find((entry) => entry.key === starterKey);
  return starter
    ? starterToDraft(
        starter,
        newId,
        pipelineStepDefaults(config),
        pipelineAvailableInstanceIds(config),
      )
    : emptyPipelineDraft(pipelineStepDefaults(config), newId);
}

function PipelineEditor(props: {
  readonly initialEnvironmentId: EnvironmentId;
  readonly pipeline: PipelineDefinition | null;
  readonly starterKey: string | null;
}) {
  const m = useMessages();
  const navigation = useNavigation<Navigation>();
  const targets = useAtomValue(settingsTargetsAtom);
  const [editor, setEditor] = useState(() => ({
    environmentId: props.initialEnvironmentId,
    draft: initialDraft(props.initialEnvironmentId, props.pipeline, props.starterKey),
  }));
  const [saving, setSaving] = useState(false);
  const submissionPending = useRef(false);
  const { environmentId, draft } = editor;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useAtomValue(serverEnvironment.upsertPipeline.permissionAtom(environmentId));
  const pipelineTargets = targets.filter((target) => supportsPipelines(target.serverConfig));
  const environmentUnavailable = !pipelineTargets.some(
    (target) => target.environmentId === environmentId,
  );
  const environmentLabel =
    pipelineTargets.find((target) => target.environmentId === environmentId)?.label ??
    environmentId;
  const canMoveDraft = draft.editingId === null && !saving && pipelineTargets.length > 1;
  const disabled = !canOperate || saving;
  const issues = pipelineDraftIssues(
    draft,
    config ? pipelineAvailableInstanceIds(config) : undefined,
    m,
  ).messages;
  const stepIds = resolveStepIds(draft.steps);

  const setDraft = (update: (current: PipelineDraft) => PipelineDraft) =>
    setEditor((current) => ({ ...current, draft: update(current.draft) }));
  const updateStep = (key: string, patch: Partial<PipelineStepDraft>) =>
    setDraft((current) => ({
      ...current,
      steps: current.steps.map((step) => (step.key === key ? { ...step, ...patch } : step)),
    }));

  const changeEnvironment = async (target: SettingsTarget) => {
    if (target.environmentId === environmentId) return;
    const defaultFor = (id: EnvironmentId) =>
      pipelineStepDefaults(appAtomRegistry.get(serverEnvironment.configValueAtom(id)))
        .modelSelection;
    if (
      draftHasCustomModels(draft, defaultFor(environmentId)) &&
      !(await confirmAlert({
        title: m(msg`Save on ${{ name: target.label }}?`),
        message: m(msg("Step models belong to the machine, so they reset to its default.")),
        confirmTitle: m(msg("Reset models")),
        destructive: true,
      }))
    ) {
      return;
    }
    setEditor((current) => ({
      environmentId: target.environmentId,
      draft: withDraftModel(current.draft, defaultFor(target.environmentId)),
    }));
  };

  const save = async () => {
    dismissKeyboard();
    if (!canOperate || submissionPending.current || saving || environmentUnavailable) return;
    const input = issues.length === 0 ? draftToUpsertInput(draft) : null;
    if (!input) {
      void showAlert(
        m(msg("Incomplete pipeline")),
        issues[0] ?? m(msg("Fix the highlighted problems first.")),
      );
      return;
    }
    submissionPending.current = true;
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.upsertPipeline,
      { environmentId, input },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      alertFailure(m(msg("Could not save pipeline")), result);
      return;
    }
    navigation.goBack();
  };

  return (
    <SettingsPage>
      {canOperate ? null : (
        <Note>{m(msg("This connection can view pipelines but can't change them."))}</Note>
      )}
      {environmentUnavailable ? (
        <Note tone="danger">
          {m(
            msg(
              "This environment is disconnected or does not support pipelines. Reconnect before saving.",
            ),
          )}
        </Note>
      ) : null}
      <GroupedSection>
        <ValueRow
          label={m(msg("Saved on"))}
          value={environmentLabel}
          chevron="down"
          disabled={!canMoveDraft}
          menu={
            canMoveDraft ? (
              <MenuOverlay
                items={pipelineTargets.map((target) => ({
                  id: target.environmentId,
                  title: target.label,
                  group: "env",
                  on: target.environmentId === environmentId,
                }))}
                onSelect={(id) => {
                  const target = pipelineTargets.find((entry) => entry.environmentId === id);
                  if (target) void changeEnvironment(target);
                }}
              />
            ) : undefined
          }
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Pipeline"))}>
        <FormField
          label={m(msg({ context: "pipeline name field" })`Name`)}
          placeholder={m(msg("Plan, build, review"))}
          defaultValue={draft.name}
          disabled={disabled}
          onChange={(name) => setDraft((current) => ({ ...current, name }))}
        />
        <ToggleRow
          key="prompt-optional"
          title={m(msg("Start without a prompt"))}
          value={draft.promptOptional}
          disabled={disabled}
          onChange={(promptOptional) => setDraft((current) => ({ ...current, promptOptional }))}
        />
        {draft.promptOptional ? (
          <FormField
            key="default-prompt"
            label={m(msg("Default prompt (optional)"))}
            placeholder={m(msg`Used as ${{ input: "{{input}}" }} when you start without a prompt`)}
            defaultValue={draft.defaultPrompt}
            disabled={disabled}
            multiline
            onChange={(defaultPrompt) => setDraft((current) => ({ ...current, defaultPrompt }))}
          />
        ) : null}
      </GroupedSection>
      {draft.steps.map((step, index) => (
        <StepSection
          key={step.key}
          environmentId={environmentId}
          step={step}
          stepId={stepIds[index] ?? ""}
          index={index}
          count={draft.steps.length}
          compactAfterHandoff={draftStepCompaction(draft, index)}
          modelLabel={stepModelLabel(config, step, m)}
          disabled={disabled}
          onChange={(patch) => updateStep(step.key, patch)}
          onMove={(delta) =>
            setDraft((current) => {
              const from = current.steps.findIndex((entry) => entry.key === step.key);
              return { ...current, steps: moveStep(current.steps, from, delta) };
            })
          }
          onRemove={() =>
            setDraft((current) => ({
              ...current,
              steps: current.steps.filter((entry) => entry.key !== step.key),
            }))
          }
        />
      ))}
      <GroupedSection
        footer={m(
          msg`All steps run in the same workspace, one after another. Each prompt template can use ${{ input: "{{input}}" }} (the text you start the pipeline with), ${{ previousOutput: "{{previous.output}}" }} and ${{ stepOutput: "{{steps.<id>.output}}" }}.`,
        )}
      >
        <ActionRow
          icon="plus"
          title={
            draft.steps.length >= PIPELINE_MAX_STEPS
              ? m(msg`Up to ${{ count: PIPELINE_MAX_STEPS }} steps`)
              : m(msg("Add step"))
          }
          disabled={disabled || draft.steps.length >= PIPELINE_MAX_STEPS}
          onPress={() => {
            dismissKeyboard();
            setDraft((current) => ({
              ...current,
              steps: [
                ...current.steps,
                newStepDraft(current.steps, pipelineStepDefaults(config), newId),
              ],
            }));
          }}
        />
      </GroupedSection>
      {issues.slice(0, 4).map((issue) => (
        <Note key={issue} tone="danger">
          {issue}
        </Note>
      ))}
      <GroupedSection>
        <ActionRow
          icon="checkmark.circle"
          title={draft.editingId === null ? m(msg("Create pipeline")) : m(msg("Save changes"))}
          busyTitle={m(msg("Saving…"))}
          busy={saving}
          disabled={disabled || environmentUnavailable || issues.length > 0}
          onPress={() => void save()}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

function stepModelLabel(
  config: Parameters<typeof buildModelOptions>[0],
  step: PipelineStepDraft,
  m: MessageResolver,
): string {
  const options = buildModelOptions(config, step.modelSelection, null);
  if (step.modelSelection === null) {
    return options.length > 0 ? m(msg("Choose model")) : m(msg("No models available"));
  }
  return findModelOption(config, options, step.modelSelection)?.label ?? step.modelSelection.model;
}

function StepSection(props: {
  readonly environmentId: EnvironmentId;
  readonly step: PipelineStepDraft;
  /** The id the step is saved under. */
  readonly stepId: string;
  readonly index: number;
  readonly count: number;
  readonly compactAfterHandoff: boolean;
  readonly modelLabel: string;
  readonly disabled: boolean;
  readonly onChange: (patch: Partial<PipelineStepDraft>) => void;
  readonly onMove: (delta: -1 | 1) => void;
  readonly onRemove: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { step, index } = props;
  const runtimeChoice = RUNTIME_MODE_CHOICES.find((choice) => choice.mode === step.runtimeMode);
  const number = index + 1;
  return (
    <GroupedSection title={m(msg`Step ${{ number }}`)}>
      <FormField
        key="name"
        label={m(msg("Step name"))}
        defaultValue={step.name}
        disabled={props.disabled}
        onChange={(name) => props.onChange({ name })}
      />
      <ValueRow
        key="model"
        label={m(msg({ context: "AI model picker label" })`Model`)}
        value={props.modelLabel}
        chevron="right"
        disabled={props.disabled}
        onPress={() => {
          dismissKeyboard();
          openModelPickerForDraft({
            environmentId: props.environmentId,
            projectId: null,
            selection: step.modelSelection,
            runtimeMode: step.runtimeMode,
            onSelectModel: (modelSelection) => props.onChange({ modelSelection }),
            onUpdateRuntimeMode: (runtimeMode) => props.onChange({ runtimeMode }),
          });
        }}
      />
      <ValueRow
        key="permissions"
        label={m(msg({ context: "agent runtime access level" })`Permissions`)}
        value={runtimeChoice ? m(runtimeChoice.label) : step.runtimeMode}
        chevron="down"
        disabled={props.disabled}
        menu={
          <MenuOverlay
            items={RUNTIME_MODE_CHOICES.map((choice) => ({
              id: choice.mode,
              title: m(choice.label),
              group: "runtime",
              on: choice.mode === step.runtimeMode,
            }))}
            onSelect={(id) => {
              const choice = RUNTIME_MODE_CHOICES.find((entry) => entry.mode === id);
              if (choice) props.onChange({ runtimeMode: choice.mode });
            }}
          />
        }
      />
      <SkillsField
        key="skills"
        skills={step.skills}
        disabled={props.disabled}
        onChange={(skills) => props.onChange({ skills })}
      />
      <View key="prompt">
        <FormField
          label={m(msg("Prompt template"))}
          placeholder={index === 0 ? "{{input}}" : "{{previous.output}}"}
          defaultValue={step.promptTemplate}
          disabled={props.disabled}
          multiline
          onChange={(promptTemplate) => props.onChange({ promptTemplate })}
        />
        <Caption>
          {index === 0
            ? m(
                msg`Variables: ${{ input: "{{input}}" }}, ${{ stepOutput: "{{steps.<id>.output}}" }}. This step's id is ${{ id: props.stepId }}.`,
              )
            : m(
                msg`Variables: ${{ input: "{{input}}" }}, ${{ previousOutput: "{{previous.output}}" }}, ${{ stepOutput: "{{steps.<id>.output}}" }}. This step's id is ${{ id: props.stepId }}.`,
              )}
        </Caption>
      </View>
      <ToggleRow
        key="pause"
        title={m(msg("Pause before this step"))}
        value={step.pauseBefore}
        disabled={props.disabled}
        onChange={(pauseBefore) => props.onChange({ pauseBefore })}
      />
      <ToggleRow
        key="compact"
        title={m(msg("Compact after handoff"))}
        value={props.compactAfterHandoff}
        disabled={props.disabled}
        onChange={(compactAfterHandoff) => props.onChange({ compactAfterHandoff })}
      />
      <View
        key="actions"
        layout={{
          flexDirection: "row",
          justifyContent: "flex-end",
          gap: 8,
          paddingLeft: 18,
          paddingRight: 10,
          paddingTop: 4,
          paddingBottom: 4,
        }}
      >
        <StepAction
          icon="chevron.up"
          color={theme.icon}
          disabled={props.disabled || index === 0}
          onPress={() => props.onMove(-1)}
        />
        <StepAction
          icon="chevron.down"
          color={theme.icon}
          disabled={props.disabled || index === props.count - 1}
          onPress={() => props.onMove(1)}
        />
        <StepAction
          icon="trash"
          color={theme.danger}
          disabled={props.disabled || props.count <= 1}
          onPress={props.onRemove}
        />
      </View>
    </GroupedSection>
  );
}

function StepAction(props: {
  readonly icon: string;
  readonly color: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const glyph = (
    <View layout={{ width: 40, height: 40, justifyContent: "center", alignItems: "center" }}>
      <Icon name={props.icon} size={16} color={props.disabled ? theme.tertiary : props.color} />
    </View>
  );
  return props.disabled ? glyph : <Pressable onPress={props.onPress}>{glyph}</Pressable>;
}

/** The step's skills as removable chips, then a field that adds one more. */
function SkillsField(props: {
  readonly skills: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (skills: ReadonlyArray<string>) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [input, setInput] = useState("");
  // Bumped to clear the uncontrolled input after a skill is added.
  const [inputRevision, setInputRevision] = useState(0);
  const skillName = normalizeSkillName(input);
  const canAdd = !props.disabled && skillName !== null;
  const addSkill = () => {
    if (skillName === null) return;
    if (!props.skills.includes(skillName) && props.skills.length < PIPELINE_STEP_SKILLS_MAX) {
      props.onChange([...props.skills, skillName]);
    }
    setInput("");
    setInputRevision((revision) => revision + 1);
  };
  return (
    <View layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={14} color={theme.secondary}>
        {m(msg("Skills"))}
      </Text>
      {props.skills.length > 0 ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {props.skills.map((skill) => (
            <Pressable
              key={skill}
              onPress={() => {
                if (!props.disabled) props.onChange(props.skills.filter((s) => s !== skill));
              }}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingLeft: 12,
                paddingRight: 12,
                paddingTop: 6,
                paddingBottom: 6,
              }}
              style={{ background: theme.screen, cornerRadius: 14 }}
            >
              <Text fontSize={14} color={theme.foreground}>
                {skill}
              </Text>
              <Icon name="xmark" size={10} color={theme.secondary} />
            </Pressable>
          ))}
        </View>
      ) : null}
      {props.skills.length < PIPELINE_STEP_SKILLS_MAX ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <TextInput
            key={inputRevision}
            defaultValue=""
            placeholder={m(msg("Add a skill name"))}
            onTextChanged={(change) => setInput(change.text)}
            onBeforeTextChange={(edit) => (props.disabled ? edit.text : edit.proposedText)}
            layout={{ flex: 1, minHeight: 32 }}
          />
          {canAdd ? (
            <Pressable onPress={addSkill}>
              <Text fontSize={15} color={theme.primary}>
                {m(msg("Add skill"))}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
