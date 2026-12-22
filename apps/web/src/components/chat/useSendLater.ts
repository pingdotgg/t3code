import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { sendLaterBlock, sendLaterTask } from "@t3tools/client-runtime/send-later";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isIndefiniteSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId, ScheduledTaskId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { type MouseEvent, useRef } from "react";

import { composerDraftHasNonPromptContent, useComposerDraftStore } from "../../composerDraftStore";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { readLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import type { Thread } from "../../types";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * The Send button's context menu: posts the draft in its thread at a chosen time, as a one-time
 * scheduled task. Undefined where the draft cannot be sent later; `thread` is null for a thread
 * that has not started.
 */
export function useSendLater(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Thread | null;
  readonly draftTarget: ScopedThreadRef | null;
}): ((event: MouseEvent<HTMLElement>) => void) | undefined {
  const { environmentId, thread, draftTarget } = input;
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
  const deleteTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "send later undo",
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

  /** The prompt to schedule, or null after telling the user why this draft cannot wait. */
  const readSendablePrompt = (target: ScopedThreadRef) => {
    const draft = readDraft(target);
    const prompt = draft?.prompt ?? "";
    const block = sendLaterBlock({ prompt, hasContext: composerDraftHasNonPromptContent(draft) });
    if (block === null) return prompt;
    if (block !== "empty") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`Can't send this later`,
          description:
            block === "context"
              ? gt`Only text can be sent later. Remove the attachments and context first.`
              : gt`This command runs right away. Send it now instead.`,
        }),
      );
    }
    return null;
  };

  const undo = async (target: ScopedThreadRef, id: ScheduledTaskId, prompt: string) => {
    const result = await deleteTask({ environmentId, input: { id } });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not cancel the message`, squashAtomCommandFailure(result));
      }
      return;
    }
    if (!readDraft(target)?.prompt) useComposerDraftStore.getState().setPrompt(target, prompt);
  };

  const schedule = async (thread: Thread, target: ScopedThreadRef, runAt: string) => {
    if (savingRef.current) return;
    const prompt = readSendablePrompt(target);
    if (prompt === null) return;
    savingRef.current = true;
    const result = await upsertTask({
      environmentId,
      input: sendLaterTask({ prompt, runAt, thread, creationSource: "web" }),
    });
    savingRef.current = false;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportFailure(gt`Could not schedule the message`, squashAtomCommandFailure(result));
      }
      return;
    }
    // Text typed while the save was in flight stays.
    if (readDraft(target)?.prompt === prompt) {
      useComposerDraftStore.getState().setPrompt(target, "");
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
            void undo(target, id, prompt);
          },
        },
      }),
    );
  };

  const openMenu = useStableCallback(async (event: MouseEvent<HTMLElement>) => {
    const api = readLocalApi();
    if (!api || !thread || !draftTarget) return;
    event.preventDefault();
    if (readSendablePrompt(draftTarget) === null) return;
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
