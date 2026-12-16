/* oxlint-disable t3code/no-untranslated-copy -- the fork's Bots UI stays English until its words join the catalogs (FORK.md) */
import { useAtomValue } from "@effect/atom-react";
import {
  botDraftToRecordInput,
  type BotFormDraft,
  botMachineChoices,
  type BotPlacementForm,
  botPlacementForm,
  botPlacementFromForm,
  botPlacementNote,
  botProviderSupport,
  type BotProviderSupportOptions,
  botsCeilingSignature,
  draftFromBotRecord,
  emptyBotDraft,
  isStaleBotSave,
  MORNING_BRIEF_PROMPT,
  morningBriefDraft,
} from "@t3tools/client-runtime/bots";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSourceControlWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ThreadId,
  type BotDeliver,
  type ServerProvider,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useProjects } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useScheduledTaskEditor } from "../settings/scheduled-task-editor";
import {
  botFormState,
  machineRowDescription,
  morningBriefWallSummary,
  morningBriefWallWarning,
  roomScheduleEditorDraft,
} from "./botsScreenModel";

export type BotFormParams = {
  readonly environmentId: string;
  readonly project: string;
  /** The bot to edit; a new one without it. */
  readonly name?: string;
  /** Prefills the morning brief template (@brief + 07:30 schedule handoff on Save, fork/workflows/BOTS.md). */
  readonly brief?: boolean;
};

const RUNS_ON_LABELS: Record<BotPlacementForm["runsOn"], string> = {
  any: "Any",
  macos: "macOS",
  linux: "Linux",
};

const DELIVERIES: ReadonlyArray<{
  readonly value: BotDeliver;
  readonly label: string;
  readonly hint: string;
}> = [
  { value: "answer", label: "Answer in room", hint: "Read, investigate and reply in the room." },
  { value: "branch", label: "Push branch", hint: "Commit changes and push a branch for review." },
  { value: "pr", label: "Open pull request", hint: "Push a branch and open a pull request." },
];

const defaultModel = (provider: ServerProvider | undefined) =>
  provider?.models.find((model) => model.isDefault)?.slug ?? provider?.models[0]?.slug ?? "";

function Field(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly hint?: string;
  readonly multiline?: boolean;
  readonly editable?: boolean;
  readonly keyboardType?: "default" | "decimal-pad";
}) {
  return (
    <View className="gap-1">
      <Text className="font-t3-medium text-sm text-foreground">{props.label}</Text>
      <TextInput
        accessibilityLabel={props.label}
        {...(props.hint === undefined ? {} : { accessibilityHint: props.hint })}
        className={`rounded-xl border border-separator bg-grouped-card px-3 py-2 text-base text-foreground ${props.multiline ? "min-h-[120px]" : ""}`}
        autoCapitalize="none"
        autoCorrect={false}
        multiline={props.multiline}
        editable={props.editable ?? true}
        keyboardType={props.keyboardType ?? "default"}
        value={props.value}
        onChangeText={props.onChange}
      />
      {props.hint === undefined ? null : (
        <Text className="text-xs text-foreground-muted">{props.hint}</Text>
      )}
    </View>
  );
}

/** Adds or edits one bot of a project: the same record and checks as web's Bots form (`botDraftToRecordInput`). */
export function BotFormSheet({ route }: StaticScreenProps<BotFormParams>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const { project, name, brief } = route.params;
  const isBrief = brief === true && name === undefined;
  const navigation = useNavigation();
  const scheduledTaskEditor = useScheduledTaskEditor();
  const projectEntry =
    useProjects().find(
      (entry) => entry.environmentId === environmentId && entry.workspaceRoot === project,
    ) ?? null;
  const list = useEnvironmentQuery(
    serverEnvironment.botsList({ environmentId, input: { project } }),
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  // bots.list's ceilingInstanceIds come from the server's provider config, so a change there makes the list stale.
  const ceilingSignature = botsCeilingSignature(config);
  const seenCeilingSignature = useRef(ceilingSignature);
  const refreshList = list.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetches bots.list when the server's provider config, which it derives ceilingInstanceIds from, changes
  useEffect(() => {
    if (seenCeilingSignature.current === ceilingSignature) return;
    seenCeilingSignature.current = ceilingSignature;
    refreshList();
  }, [ceilingSignature, refreshList]);
  const providers = config?.providers ?? [];
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const setBot = useAtomCommand(serverEnvironment.setBot, { reportFailure: false });
  const deleteBot = useAtomCommand(serverEnvironment.deleteBot, { reportFailure: false });
  const canOperate = useAtomValue(serverEnvironment.setBot.permissionAtom(environmentId));
  const environmentPresentation = useEnvironmentPresentation(environmentId).presentation;
  const connected = environmentPresentation?.connection.phase === "connected";
  const formState = botFormState({
    name,
    data: list.data,
    error: list.error,
    canOperate,
    connected,
  });
  const existing = formState.kind === "form" ? formState.existing : null;
  const canSave = formState.kind === "form" && formState.canSave;
  const canDelete = formState.kind === "form" && formState.canDelete;
  const ceilingInstanceIds = list.data?.ceilingInstanceIds;
  const supportOptions: BotProviderSupportOptions | undefined =
    ceilingInstanceIds === undefined ? undefined : { ceilingInstanceIds };
  const supported = providers.filter(
    (provider) => provider.enabled && botProviderSupport(provider, supportOptions).supported,
  );
  const firstProvider =
    supported.find((provider) => botProviderSupport(provider, supportOptions).holdsCeiling) ??
    supported[0];
  const [draft, setDraftState] = useState<BotFormDraft | null>(null);
  // The list's revision of the bot when its edit began: a save after someone else's is refused, and offers a reload.
  const listedRevision = formState.kind === "form" ? formState.revision : undefined;
  const [openedRevision, setOpenedRevision] = useState<string | undefined>(undefined);
  const [stale, setStale] = useState(false);
  const initialAgent = {
    instanceId: firstProvider === undefined ? "" : String(firstProvider.instanceId),
    model: defaultModel(firstProvider),
    holdsCeiling:
      firstProvider === undefined
        ? true
        : botProviderSupport(firstProvider, supportOptions).holdsCeiling,
  };
  const projectServers =
    projectEntry === null
      ? {}
      : resolveProjectSettings(
          config?.settings ?? DEFAULT_SERVER_SETTINGS,
          projectEntry.id,
          projectEntry,
        ).settings.mcpServers;
  const briefTemplate = isBrief
    ? morningBriefDraft({ ...initialAgent, servers: projectServers })
    : null;
  // A bot being edited fills in once the list has it; a new one starts from the brief template or the first capable agent.
  const current: BotFormDraft =
    draft ??
    (existing !== null
      ? draftFromBotRecord(existing)
      : (briefTemplate?.draft ?? emptyBotDraft(initialAgent)));
  // Derive the brief wall notice from `current.tools` so live settings changes cannot drift the copy from what Save submits.
  const currentBriefMcp = current.tools?.mcp ?? [];
  const briefWallWarning =
    briefTemplate !== null
      ? morningBriefWallWarning(currentBriefMcp, briefTemplate.wallNote)
      : null;
  const briefWallSummary = briefTemplate !== null ? morningBriefWallSummary(currentBriefMcp) : null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const update = (patch: Partial<BotFormDraft>) => {
    setError(null);
    if (draft === null) setOpenedRevision(listedRevision);
    setDraftState({ ...current, ...patch });
  };
  // Where its runs go (fork/workflows/BOTS.md, "Placement"): the best machine, this server, or a linked machine.
  const machines = useEnvironmentQuery(
    serverEnvironment.yourMachines({ environmentId, input: {} }),
  );
  const placement = botPlacementForm(current.placement);
  const machineChoices = botMachineChoices(
    machines.data?.machines ?? [],
    current.placement?.machine,
  );
  const machineChoice = machineChoices.find((choice) => choice.value === placement.machine);
  const placementNote = botPlacementNote(placement, current.deliver, current.tools !== undefined);
  const setPlacement = (patch: Partial<BotPlacementForm>) =>
    update({ placement: botPlacementFromForm({ ...placement, ...patch }) });
  const reload = () => {
    setDraftState(null);
    setOpenedRevision(undefined);
    setStale(false);
    setError(null);
    list.refresh();
  };
  const selectedProvider = providers.find(
    (provider) => String(provider.instanceId) === current.instanceId,
  );
  const support =
    selectedProvider === undefined ? null : botProviderSupport(selectedProvider, supportOptions);
  const close = () => {
    if (navigation.canGoBack()) navigation.goBack();
  };

  const save = () => {
    if (saving || !canSave) return;
    const built = botDraftToRecordInput(current, project, selectedProvider, supportOptions);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    if (!canWriteSourceControl && built.record.deliver !== "answer") {
      setError(
        "Source-control write permission is required to save bots that push branches or open pull requests.",
      );
      return;
    }
    setSaving(true);
    const expectedRevision = draft === null ? listedRevision : openedRevision;
    void setBot({
      environmentId,
      input: {
        name: built.name,
        record: built.record,
        ...(name === undefined || expectedRevision === undefined ? {} : { expectedRevision }),
      },
    }).then((result) => {
      setSaving(false);
      if (AsyncResult.isFailure(result)) {
        const failure = squashAtomCommandFailure(result);
        setStale(isStaleBotSave(failure));
        setError(failure instanceof Error ? failure.message : String(failure));
        return;
      }
      list.refresh();
      if (isBrief) {
        const room = list.data?.room ?? null;
        const briefPrompt =
          built.name === "brief"
            ? MORNING_BRIEF_PROMPT
            : MORNING_BRIEF_PROMPT.replace(/^@brief\b/u, `@${built.name}`);
        if (room !== null && projectEntry !== null) {
          scheduledTaskEditor.startEditor({
            environmentId,
            environmentLabel: environmentPresentation?.entry.target.label ?? "",
            draft: roomScheduleEditorDraft(scheduledTaskEditor.draftForEnvironment(environmentId), {
              threadId: ThreadId.make(room.threadId),
              projectId: projectEntry.id,
              prompt: briefPrompt,
              dailyAt: "07:30",
            }),
          });
          navigation.dispatch(StackActions.replace("SettingsScheduledTaskNew"));
          return;
        }
        close();
        Dialog.alert(
          "Morning brief saved",
          `@${built.name} is saved. Open the room, then use Schedule a message to send it its morning message at 07:30.`,
        );
        return;
      }
      close();
    });
  };

  const remove = () => {
    if (name === undefined) return;
    Dialog.confirm({
      title: `Delete @${name}?`,
      message: "Its memory goes with it. Today's spend stays counted.",
      confirmText: "Delete",
      destructive: true,
      onConfirm: () => {
        void deleteBot({ environmentId, input: { project, name } }).then((result) => {
          if (AsyncResult.isFailure(result)) {
            const failure = squashAtomCommandFailure(result);
            setError(failure instanceof Error ? failure.message : String(failure));
            return;
          }
          list.refresh();
          close();
        });
      },
    });
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={
          name !== undefined ? `Edit @${name}` : isBrief ? "Set up the morning brief" : "Add bot"
        }
        onClose={close}
        closeAccessibilityLabel="Cancel"
        actions={[
          {
            accessibilityLabel: "Save bot",
            icon: "checkmark",
            loading: saving,
            disabled: !canSave,
            onPress: save,
          },
        ]}
      />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        // RN's keyboard handler clamps its scrollTo to contentInset, not the header's adjusted inset, which slid the
        // form under the sheet's header (and its error with it) when a field took focus on iPad.
        scrollToOverflowEnabled
      >
        {formState.kind === "loading" ? (
          <EmptyState variant="plain" title={`Loading @${name ?? "bot"}…`} detail="One moment." />
        ) : formState.kind === "unavailable" ? (
          <EmptyState
            variant="plain"
            title={`Could not load @${name ?? "bot"}`}
            detail={formState.message}
            actionLabel="Try again"
            onAction={() => list.refresh()}
          />
        ) : null}
        {formState.kind === "form" && !canSave ? (
          <Text className="text-sm text-foreground-muted">
            {connected
              ? "This session can read bots but not change them."
              : "Not connected to this server. Saving comes back when it reconnects."}
          </Text>
        ) : null}
        {error === null ? null : (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
        {stale && name !== undefined ? (
          <ListSection>
            <ListActionRow label={`Reload @${name}`} onPress={reload} />
          </ListSection>
        ) : null}
        {formState.kind !== "form" ? null : (
          <>
            {briefTemplate === null ? null : (
              <View className="gap-1.5 rounded-xl border border-separator bg-grouped-card px-3.5 py-3">
                <Text className="text-sm text-foreground">
                  @brief reads what changed overnight and answers in the room. Nothing is saved
                  until you press Save; then its 07:30 schedule opens for you to save too.
                </Text>
                {briefWallWarning !== null ? (
                  <Text className="text-sm text-danger-foreground">{briefWallWarning}</Text>
                ) : briefWallSummary !== null ? (
                  <Text className="text-sm text-foreground-muted">{briefWallSummary}</Text>
                ) : null}
              </View>
            )}
            {name === undefined ? (
              <Field
                label="Name"
                hint="Lowercase letters, digits or dashes; the room mentions it as @name."
                value={current.name}
                onChange={(value) => update({ name: value })}
              />
            ) : null}
            <ListSection title="Agent">
              {supported.map((provider) => (
                <ListChoiceRow
                  key={String(provider.instanceId)}
                  label={provider.displayName ?? String(provider.instanceId)}
                  description={botProviderSupport(provider, supportOptions).note ?? undefined}
                  selected={current.instanceId === String(provider.instanceId)}
                  onPress={() =>
                    update({
                      instanceId: String(provider.instanceId),
                      model: defaultModel(provider),
                      taskUsdMode: botProviderSupport(provider, supportOptions).holdsCeiling
                        ? "capped"
                        : "none",
                    })
                  }
                />
              ))}
            </ListSection>
            <ListSection>
              <Menu
                title="Model"
                actions={(selectedProvider?.models ?? []).map((model) => ({
                  id: model.slug,
                  title: model.name,
                  state: current.model === model.slug ? ("on" as const) : ("off" as const),
                }))}
                onPressAction={({ nativeEvent }) => update({ model: nativeEvent.event })}
              >
                <ListRow
                  label="Model"
                  detail={
                    selectedProvider?.models.find((model) => model.slug === current.model)?.name ??
                    current.model
                  }
                  onPress={() => {}}
                />
              </Menu>
            </ListSection>
            <Field
              label="Instructions"
              hint="The bot's brief: what it looks after and how it answers."
              multiline
              value={current.instructions}
              onChange={(value) => update({ instructions: value })}
            />
            <ListSection title="Delivers">
              {DELIVERIES.map((option) => (
                <ListChoiceRow
                  key={option.value}
                  label={option.label}
                  description={option.hint}
                  selected={current.deliver === option.value}
                  disabled={option.value !== "answer" && !canWriteSourceControl}
                  onPress={() => update({ deliver: option.value })}
                />
              ))}
            </ListSection>
            <ListSection title="Runs on" footer={placementNote ?? undefined}>
              {machineChoices.map((choice) => (
                <ListChoiceRow
                  key={choice.value}
                  label={choice.label}
                  description={machineRowDescription(choice)}
                  selected={placement.machine === choice.value}
                  onPress={() => setPlacement({ machine: choice.value, pushFromPin: false })}
                />
              ))}
            </ListSection>
            <ListSection title="Platform">
              {(["any", "macos", "linux"] as const).map((value) => (
                <ListChoiceRow
                  key={value}
                  label={RUNS_ON_LABELS[value]}
                  selected={placement.runsOn === value}
                  onPress={() => setPlacement({ runsOn: value })}
                />
              ))}
            </ListSection>
            {current.deliver === "pr" && machineChoice?.linked === true ? (
              <ListSection>
                <ListToggleRow
                  label={`Open pull requests from ${machineChoice.label}`}
                  description="Its branch is pushed and its pull request opened there, with that machine's accounts."
                  value={placement.pushFromPin}
                  onValueChange={(value) => setPlacement({ pushFromPin: value })}
                />
              </ListSection>
            ) : null}
            <Field
              label="Base branch"
              value={current.base}
              onChange={(value) => update({ base: value })}
            />
            <Field
              label="Per-task cap (USD)"
              hint={
                support !== null && !support.holdsCeiling
                  ? 'Fixed to "none" for this agent.'
                  : 'Leave empty for "none", to run uncapped.'
              }
              keyboardType="decimal-pad"
              editable={support === null || support.holdsCeiling}
              value={
                support !== null && !support.holdsCeiling
                  ? "none"
                  : current.taskUsdMode === "none"
                    ? ""
                    : current.taskUsd
              }
              onChange={(value) =>
                update(
                  value.trim() === ""
                    ? { taskUsdMode: "none" }
                    : { taskUsdMode: "capped", taskUsd: value },
                )
              }
            />
            <Field
              label="Daily cap (USD)"
              keyboardType="decimal-pad"
              value={current.dayUsd}
              onChange={(value) => update({ dayUsd: value })}
            />
            <ListSection title="Room">
              <ListToggleRow
                label="Listen to room"
                description="Reply to @all as well as @name."
                value={current.listen}
                onValueChange={(value) => update({ listen: value })}
              />
              <ListToggleRow
                label="Push reports to phone"
                description="Notify when this bot posts an answer (on servers set up for push)."
                value={current.notify}
                onValueChange={(value) => update({ notify: value })}
              />
            </ListSection>
            {name === undefined ? null : (
              <ListSection>
                <ListActionRow
                  label={`Delete @${name}`}
                  tone="danger"
                  disabled={!canDelete}
                  onPress={remove}
                />
              </ListSection>
            )}
          </>
        )}
      </ScreenScrollView>
    </View>
  );
}
