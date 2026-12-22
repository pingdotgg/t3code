import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isWebhookSignatureIncomplete,
  webhookSignatureDraft,
  webhookSignatureInput,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import type {
  BotRoutineSummary,
  BotWithLiveState,
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ScheduledTaskUpsertSchedule,
  ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { Chip } from "../../../components/ui/Chip";
import * as Dialog from "../../../components/ui/Dialog";
import { ErrorBanner } from "../../../components/ui/ErrorBanner";
import { ListSection } from "../../../components/ui/ListSection";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { cn } from "../../../lib/cn";
import { botEnvironment } from "../../../state/bots";
import { useProjects } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { formatBotRoutineSchedule, isValidBotRoutineTime } from "../botsModel";

type RoutineScheduleKind = "interval" | "fixed_time" | "once" | "webhook";

export function BotRoutinesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotWithLiveState;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const routinesQuery = useEnvironmentQuery(
    botEnvironment.routinesList({
      environmentId: props.environmentId,
      input: { botId: props.bot.id },
    }),
  );
  const playbooksQuery = useEnvironmentQuery(
    botEnvironment.playbooksList({
      environmentId: props.environmentId,
      input: { botId: props.bot.id },
    }),
  );
  const routines = routinesQuery.data?.routines ?? [];
  const playbooks = playbooksQuery.data?.playbooks ?? [];

  const allProjects = useProjects();
  const availableProjects = allProjects.filter(
    (project) =>
      project.environmentId === props.environmentId &&
      (props.bot.assignedProjectIds.length === 0 ||
        props.bot.assignedProjectIds.includes(project.id)),
  );

  const canUpsert = useAtomValue(botEnvironment.routinesUpsert.permissionAtom(props.environmentId));
  const canDelete = useAtomValue(botEnvironment.routinesDelete.permissionAtom(props.environmentId));
  const canRunTest = useAtomValue(
    botEnvironment.routinesRunTest.permissionAtom(props.environmentId),
  );

  const upsertRoutine = useAtomCommand(botEnvironment.routinesUpsert);
  const deleteRoutine = useAtomCommand(botEnvironment.routinesDelete);
  const runTestRoutine = useAtomCommand(botEnvironment.routinesRunTest);

  const isArchived = props.bot.archivedAt !== null;
  const [editingTaskId, setEditingTaskId] = useState<ScheduledTaskId | null>(null);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [projectId, setProjectId] = useState<ProjectId | null>(
    () => availableProjects[0]?.id ?? null,
  );
  const [playbookSlug, setPlaybookSlug] = useState<string | null>(null);
  const [scheduleKind, setScheduleKind] = useState<RoutineScheduleKind>("interval");
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const [fixedTime, setFixedTime] = useState("09:00");
  const [fixedWeekdays, setFixedWeekdays] = useState<ReadonlyArray<number> | undefined>(undefined);
  const [onceIso, setOnceIso] = useState("");
  const [webhookSignature, setWebhookSignature] = useState(() => webhookSignatureDraft(null));
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<ScheduledTaskId | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const activeProjectId =
    projectId && availableProjects.some((p) => p.id === projectId)
      ? projectId
      : (availableProjects[0]?.id ?? null);

  const editingTask = routines.find((r) => r.scheduledTaskId === editingTaskId)?.task;

  const resetForm = () => {
    setEditingTaskId(null);
    setTitle("");
    setPrompt("");
    setPlaybookSlug(null);
    setScheduleKind("interval");
    setIntervalMinutes("60");
    setFixedTime("09:00");
    setFixedWeekdays(undefined);
    setOnceIso("");
    setWebhookSignature(webhookSignatureDraft(null));
    setEnabled(true);
    setErrorMessage(null);
  };

  const beginEdit = (routine: BotRoutineSummary) => {
    setEditingTaskId(routine.scheduledTaskId);
    setTitle(routine.task.title);
    setPrompt(routine.task.prompt);
    setProjectId(routine.task.projectId);
    setPlaybookSlug(routine.playbookSlug);
    setEnabled(routine.task.enabled);
    const { schedule } = routine.task;
    setScheduleKind(schedule.type);
    if (schedule.type === "interval") {
      setIntervalMinutes(String(Math.max(1, Math.round(schedule.everyMs / 60_000))));
      setFixedWeekdays(undefined);
    } else if (schedule.type === "fixed_time") {
      setFixedTime(schedule.timeOfDay);
      setFixedWeekdays(schedule.weekdays ? [...schedule.weekdays] : undefined);
    } else if (schedule.type === "once") {
      setOnceIso(schedule.runAt);
      setFixedWeekdays(undefined);
    } else {
      setFixedWeekdays(undefined);
    }
    setWebhookSignature(
      webhookSignatureDraft(schedule.type === "webhook" ? schedule.signature : null),
    );
    setErrorMessage(null);
  };

  const buildSchedule = (): ScheduledTaskUpsertSchedule | null => {
    if (scheduleKind === "webhook") {
      return {
        type: "webhook",
        signature: webhookSignatureInput(webhookSignature, editingTask?.schedule),
      };
    }
    if (scheduleKind === "interval") {
      const parsed = Number.parseInt(intervalMinutes.trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 1) return null;
      return { type: "interval", everyMs: parsed * 60_000 };
    }
    if (scheduleKind === "fixed_time") {
      const value = fixedTime.trim();
      if (!isValidBotRoutineTime(value)) return null;
      return {
        type: "fixed_time",
        timeOfDay: value,
        ...(fixedWeekdays && fixedWeekdays.length > 0 ? { weekdays: [...fixedWeekdays] } : {}),
      };
    }
    const targetIso =
      onceIso.trim().length > 0 ? onceIso.trim() : new Date(Date.now() + 3_600_000).toISOString();
    const parsedDate = new Date(targetIso);
    if (Number.isNaN(parsedDate.getTime())) return null;
    return { type: "once", runAt: parsedDate.toISOString() };
  };

  const handleSave = async () => {
    const schedule = buildSchedule();
    if (isArchived || !canUpsert || saving || !activeProjectId || !schedule) {
      if (!schedule) setErrorMessage(gt`Enter a valid schedule value.`);
      return;
    }
    if (title.trim().length === 0 || prompt.trim().length === 0) return;
    if (isWebhookSignatureIncomplete(schedule, editingTask)) {
      setErrorMessage(gt`Enter the signature header and secret.`);
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    const result = await upsertRoutine({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        ...(editingTaskId ? { scheduledTaskId: editingTaskId } : {}),
        title: title.trim(),
        prompt: prompt.trim(),
        projectId: activeProjectId,
        schedule,
        enabled,
        playbookSlug,
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(failure instanceof Error ? failure.message : gt`Failed to save routine.`);
      }
      return;
    }
    resetForm();
  };

  const handleToggleEnabled = async (routine: BotRoutineSummary, nextEnabled: boolean) => {
    if (!canUpsert || saving) return;
    setErrorMessage(null);
    const { schedule } = routine.task;
    const upsertSchedule: ScheduledTaskUpsertSchedule =
      schedule.type === "webhook"
        ? { type: "webhook", signature: schedule.signature }
        : schedule.type === "interval"
          ? { type: "interval", everyMs: schedule.everyMs }
          : schedule.type === "fixed_time"
            ? {
                type: "fixed_time",
                timeOfDay: schedule.timeOfDay,
                ...(schedule.weekdays ? { weekdays: schedule.weekdays } : {}),
              }
            : { type: "once", runAt: schedule.runAt };
    const result = await upsertRoutine({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        scheduledTaskId: routine.scheduledTaskId,
        title: routine.task.title,
        prompt: routine.task.prompt,
        projectId: routine.task.projectId,
        schedule: upsertSchedule,
        enabled: nextEnabled,
        playbookSlug: routine.playbookSlug,
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setErrorMessage(failure instanceof Error ? failure.message : gt`Failed to update routine.`);
    }
  };

  const handleRunTest = async (routine: BotRoutineSummary) => {
    if (!canRunTest || testingId !== null) return;
    setTestingId(routine.scheduledTaskId);
    setErrorMessage(null);
    const result = await runTestRoutine({
      environmentId: props.environmentId,
      input: { botId: props.bot.id, scheduledTaskId: routine.scheduledTaskId },
    });
    setTestingId(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setErrorMessage(
          failure instanceof Error ? failure.message : gt`Failed to trigger routine test.`,
        );
      }
      return;
    }
    if (result.value.threadId) {
      props.onOpenThread(result.value.threadId);
    }
  };

  const handleDelete = (routine: BotRoutineSummary) => {
    if (!canDelete || saving) return;
    Dialog.alert(
      gt`Delete routine ${{ title: routine.task.title }}?`,
      gt`This scheduled routine will stop running.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Delete`,
          style: "destructive",
          onPress: async () => {
            setSaving(true);
            setErrorMessage(null);
            const result = await deleteRoutine({
              environmentId: props.environmentId,
              input: { botId: props.bot.id, scheduledTaskId: routine.scheduledTaskId },
            });
            setSaving(false);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setErrorMessage(
                failure instanceof Error ? failure.message : gt`Failed to delete routine.`,
              );
              return;
            }
            if (editingTaskId === routine.scheduledTaskId) resetForm();
          },
        },
      ],
    );
  };

  return (
    <View className="gap-4">
      {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
      {routinesQuery.error ? <ErrorBanner message={routinesQuery.error} /> : null}

      <ListSection title={gt`Routines`}>
        {routinesQuery.isPending && routines.length === 0 ? (
          <View className="items-center py-6">
            <AppActivityIndicator />
          </View>
        ) : routines.length === 0 ? (
          <View className="p-4">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`No routines scheduled yet.`}
            </Text>
          </View>
        ) : (
          routines.map((routine, index) => (
            <View
              key={routine.scheduledTaskId}
              className={cn("gap-2.5 px-4 py-3", index > 0 && "border-t border-border")}
            >
              <View className="flex-row items-center justify-between gap-3">
                <Pressable
                  onPress={() => beginEdit(routine)}
                  className="min-w-0 flex-1 gap-0.5 active:opacity-70"
                >
                  <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
                    {routine.task.title}
                  </Text>
                  <Text textRole="caption" className="text-foreground-muted">
                    {formatBotRoutineSchedule(routine, messages)}
                    {routine.playbookSlug ? ` · ${routine.playbookSlug}` : ""}
                  </Text>
                </Pressable>
                <ThemedSwitch
                  value={routine.task.enabled}
                  disabled={isArchived || !canUpsert}
                  onValueChange={(next) => void handleToggleEnabled(routine, next)}
                />
              </View>
              <View className="flex-row items-center gap-2">
                <Button
                  label={gt`Run test`}
                  icon="play"
                  tone="secondary"
                  size="compact"
                  loading={testingId === routine.scheduledTaskId}
                  disabled={isArchived || !canRunTest || testingId !== null}
                  onPress={() => void handleRunTest(routine)}
                />
                <Button
                  label={gt`Edit`}
                  tone="secondary"
                  size="compact"
                  onPress={() => beginEdit(routine)}
                />
                {canDelete ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Delete ${{ title: routine.task.title }}`}
                    hitSlop={8}
                    className="ml-auto p-1.5"
                    onPress={() => handleDelete(routine)}
                  >
                    <SymbolView name="trash" size={16} tintColorClassName="accent-danger" />
                  </Pressable>
                ) : null}
              </View>
            </View>
          ))
        )}
      </ListSection>

      <ListSection title={editingTaskId ? gt`Edit routine` : gt`New routine`}>
        <View className="gap-3 p-4">
          <TextInput
            value={title}
            onChangeText={setTitle}
            placeholder={gt`Routine title`}
            className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
            placeholderTextColor="#888888"
          />
          <TextInput
            value={prompt}
            onChangeText={setPrompt}
            placeholder={gt`What should this routine do on each run?`}
            multiline
            numberOfLines={3}
            className="min-h-[76px] rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
            placeholderTextColor="#888888"
            textAlignVertical="top"
          />

          <SegmentedControl
            options={[
              { value: "interval", label: gt`Interval` },
              { value: "fixed_time", label: gt`Daily` },
              { value: "once", label: gt`Once` },
              { value: "webhook", label: gt`Webhook` },
            ]}
            selected={scheduleKind}
            onSelect={setScheduleKind}
            size="compact"
          />

          {scheduleKind === "interval" ? (
            <TextInput
              value={intervalMinutes}
              onChangeText={setIntervalMinutes}
              keyboardType="number-pad"
              placeholder={gt`Interval in minutes (e.g. 60)`}
              className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
              placeholderTextColor="#888888"
            />
          ) : scheduleKind === "fixed_time" ? (
            <TextInput
              value={fixedTime}
              onChangeText={setFixedTime}
              placeholder="09:00"
              className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
              placeholderTextColor="#888888"
            />
          ) : scheduleKind === "once" ? (
            <TextInput
              value={onceIso}
              onChangeText={setOnceIso}
              placeholder={gt`ISO timestamp (defaults to +1h)`}
              autoCapitalize="none"
              autoCorrect={false}
              className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
              placeholderTextColor="#888888"
            />
          ) : (
            <>
              <TextInput
                accessibilityLabel={gt`Signature header`}
                value={webhookSignature.signature.header}
                onChangeText={(header) =>
                  setWebhookSignature((current) => ({
                    ...current,
                    signature: { ...current.signature, header },
                  }))
                }
                placeholder={gt`Signature header`}
                autoCapitalize="none"
                autoCorrect={false}
                className="rounded-xl border border-border bg-screen px-3.5 py-2.5 text-base text-foreground"
                placeholderTextColor="#888888"
              />
              <SecretTextInput
                accessibilityLabel={gt`Signing secret`}
                value={webhookSignature.signatureSecret}
                placeholder={
                  editingTask?.schedule.type === "webhook" && editingTask.webhook?.hasSecret
                    ? gt`Unchanged`
                    : gt`Signing secret`
                }
                editable={!saving}
                onChangeText={(signatureSecret) =>
                  setWebhookSignature((current) => ({ ...current, signatureSecret }))
                }
                onSubmitEditing={() => {}}
              />
            </>
          )}

          {availableProjects.length > 0 ? (
            <View className="gap-1.5">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {gt`Project`}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {availableProjects.map((project) => (
                  <Chip
                    key={project.id}
                    size="small"
                    label={project.title}
                    selected={activeProjectId === project.id}
                    onPress={() => setProjectId(project.id)}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {playbooks.length > 0 ? (
            <View className="gap-1.5">
              <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
                {gt`Playbook (optional)`}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                <Chip
                  size="small"
                  label={gt`None`}
                  selected={playbookSlug === null}
                  onPress={() => setPlaybookSlug(null)}
                />
                {playbooks.map((playbook) => (
                  <Chip
                    key={playbook.slug}
                    size="small"
                    label={playbook.title}
                    selected={playbookSlug === playbook.slug}
                    onPress={() => setPlaybookSlug(playbook.slug)}
                  />
                ))}
              </View>
            </View>
          ) : null}

          <View className="flex-row items-center justify-between">
            <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
              {gt`Enabled`}
            </Text>
            <ThemedSwitch value={enabled} onValueChange={setEnabled} />
          </View>

          <View className="flex-row gap-2">
            <Button
              label={editingTaskId ? gt`Save routine` : gt`Create routine`}
              tone="primary"
              size="compact"
              loading={saving}
              disabled={
                isArchived ||
                !canUpsert ||
                saving ||
                !activeProjectId ||
                title.trim().length === 0 ||
                prompt.trim().length === 0
              }
              onPress={() => void handleSave()}
            />
            {editingTaskId ? (
              <Button label={gt`Cancel`} tone="secondary" size="compact" onPress={resetForm} />
            ) : null}
          </View>
        </View>
      </ListSection>
    </View>
  );
}
