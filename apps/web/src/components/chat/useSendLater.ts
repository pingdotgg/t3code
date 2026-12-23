import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { sendLaterBlock, sendLaterTask } from "@t3tools/client-runtime/send-later";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isIndefiniteSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type {
  EnvironmentId,
  RuntimeMode,
  ScheduledTaskId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { type MouseEvent, useRef } from "react";

import {
  composerDraftHasNonPromptContent,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import type { Thread } from "../../types";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { getComposerPromptLengthValidationMessage } from "./composerSubmission";
import { armFreshSession, disarmFreshSession, readFreshSessionArm } from "./freshSessionArms";
import { notifyIfDraftWorkPending } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingComposerImages";

/**
 * The Send button's context menu: posts the draft in its thread at a chosen time, as a one-time
 * scheduled task. Undefined where the draft cannot be sent later; `thread` is null for a thread
 * that has not started.
 */
export function useSendLater(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Thread | null;
  readonly draftTarget: ScopedThreadRef | null;
  /** The mode the composer shows. */
  readonly runtimeMode: RuntimeMode;
}): ((event: MouseEvent<HTMLElement>) => void) | undefined {
  const { environmentId, thread, draftTarget, runtimeMode } = input;
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const supported =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .oneTimeSchedules === true;
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsertTask = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "send later",
    reportFailure: false,
  });
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "send later undo",
    reportFailure: false,
  });
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "send later undo",
    reportFailure: false,
  });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    label: "send later runtime mode",
    reportFailure: false,
  });
  const savingRef = useRef(false);

  const reportFailure = (title: string, error: unknown) => {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  const readDraft = (target: ScopedThreadRef) =>
    useComposerDraftStore.getState().getComposerDraft(target);

  /** Puts a prompt back above anything typed since. */
  const restorePrompt = (target: ScopedThreadRef, prompt: string) => {
    const typed = readDraft(target)?.prompt ?? "";
    useComposerDraftStore.getState().setPrompt(target, typed ? `${prompt}\n\n${typed}` : prompt);
  };

  /** The prompt to schedule, or null after telling the user why this draft cannot wait. */
  const readSendablePrompt = (thread: Thread, target: ScopedThreadRef) => {
    if (notifyIfDraftWorkPending(composerTargetKey(target), m)) return null;
    const draft = readDraft(target);
    const prompt = draft?.prompt ?? "";
    const pick =
      draft?.modelSelectionExplicit && draft.activeProvider
        ? draft.modelSelectionByProvider[draft.activeProvider]
        : undefined;
    const block = sendLaterBlock({
      prompt,
      hasContext:
        composerDraftHasNonPromptContent(draft) ||
        countPreparingComposerImages(composerTargetKey(target)) > 0,
      modelPending:
        pick !== undefined &&
        (pick.instanceId !== thread.modelSelection.instanceId ||
          pick.model !== thread.modelSelection.model),
    });
    const lengthError = block === null ? getComposerPromptLengthValidationMessage(prompt, m) : null;
    if (block === null && lengthError === null) return prompt;
    if (block !== "empty") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Can't send this later`,
          description:
            lengthError ??
            (block === "context"
              ? gt`Only text can be sent later. Remove the attachments and context first.`
              : block === "model"
                ? gt`The model you picked is used once you send a message now. Send one first, or switch the model back.`
                : gt`This command runs right away. Send it now instead.`),
        }),
      );
    }
    return null;
  };

  const undo = async (
    target: ScopedThreadRef,
    id: ScheduledTaskId,
    prompt: string,
    freshSession: boolean,
  ) => {
    // Pausing stops the send and tells whether it already happened; deleting does neither.
    const paused = await setTaskEnabled({ environmentId, input: { id, enabled: false } });
    if (paused._tag === "Success" && paused.value.task.lastRunAt !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Could not cancel the message`,
          description:
            paused.value.task.lastRunStatus === "failed"
              ? gt`It already ran and failed. Its text is still under Automations in the thread details.`
              : paused.value.task.lastRunStatus === "running"
                ? gt`It is already being sent to the thread.`
                : gt`It was already sent to the thread.`,
        }),
      );
      return;
    }
    if (paused._tag === "Failure") {
      if (!isAtomCommandInterrupted(paused)) {
        reportFailure(gt`Could not cancel the message`, squashAtomCommandFailure(paused));
      }
      return;
    }
    // A paused task never sends, so the text goes back even when the task cannot be deleted.
    restorePrompt(target, prompt);
    if (freshSession) armFreshSession(scopedThreadKey(target));
    const deleted = await deleteTask({ environmentId, input: { id } });
    if (deleted._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Message canceled`,
          description: gt`Its automation could not be deleted, so it stays paused under Automations in the thread details.`,
        }),
      );
    }
  };

  const schedule = async (thread: Thread, target: ScopedThreadRef, runAt: string) => {
    if (savingRef.current) return;
    const prompt = readSendablePrompt(thread, target);
    if (prompt === null) return;
    savingRef.current = true;
    // Both taken first, so a message sent while the task is being saved cannot use them too.
    const freshSession = readFreshSessionArm(scopedThreadKey(target)) !== undefined;
    disarmFreshSession(scopedThreadKey(target));
    useComposerDraftStore.getState().setPrompt(target, "");
    // The task runs with the thread's mode, which a normal send would update to the one shown.
    const modeResult =
      runtimeMode === thread.runtimeMode
        ? null
        : await setThreadRuntimeMode({
            environmentId,
            input: { threadId: thread.id, runtimeMode },
          });
    const result =
      modeResult?._tag === "Failure"
        ? modeResult
        : await upsertTask({
            environmentId,
            input: sendLaterTask({
              prompt,
              runAt,
              thread: { ...thread, runtimeMode },
              freshSession,
              creationSource: "web",
            }),
          });
    savingRef.current = false;
    if (result._tag === "Failure") {
      restorePrompt(target, prompt);
      if (freshSession) armFreshSession(scopedThreadKey(target));
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not schedule the message`, squashAtomCommandFailure(result));
      }
      return;
    }
    const { id } = result.value.task;
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Message scheduled`,
        description: gt`Sends ${{ time: formatDateTimeTimestamp(runAt, timestampFormat) }}. Change it under Automations in the thread details.`,
        actionProps: {
          children: gt`Undo`,
          onClick: () => {
            toastManager.close(toastId);
            void undo(target, id, prompt, freshSession);
          },
        },
      }),
    );
  };

  const openMenu = useStableCallback(async (event: MouseEvent<HTMLElement>) => {
    const api = readLocalApi();
    if (!api || !thread || !draftTarget) return;
    event.preventDefault();
    if (readSendablePrompt(thread, draftTarget) === null) return;
    const presets = resolveSnoozePresets(new Date(), timestampFormat, environmentId, m).filter(
      (preset) => !isIndefiniteSnooze(preset.snoozedUntil),
    );
    const position = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          { id: "title", label: gt`Send later`, header: true },
          ...presets.map((preset) => ({
            id: `preset:${preset.id}`,
            label: preset.label,
            detail: preset.whenLabel,
          })),
          { id: "custom", label: gt`Custom…`, separatorBefore: presets.length > 0 },
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Failure" || !clicked.value) return;
    const choice =
      clicked.value === "custom"
        ? await requestCustomSnooze("send")
        : pickSnoozePreset(
            presets,
            clicked.value.slice("preset:".length),
            timestampFormat,
            environmentId,
            m,
            "send",
          );
    if (choice) await schedule(thread, draftTarget, choice.snoozedUntil);
  });

  return supported && canOperate && thread && draftTarget ? openMenu : undefined;
}
