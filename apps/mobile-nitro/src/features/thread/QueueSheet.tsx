import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  collectComposerModelMentions,
  composerModelMentionsToPlainText,
} from "@t3tools/client-runtime/composer-model-mentions";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import { queuedSkillRestart } from "@t3tools/client-runtime/state/thread-execution";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { isPendingSteer, queuedRunMoves } from "@t3tools/client-runtime/state/thread-workflows";
import {
  resolveUserMessagePresentation,
  withoutVoiceReferences,
} from "@t3tools/client-runtime/user-message";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  EnvironmentId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerFileLinksToPlainText,
  restoreTrailingTokenSpace,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg, plural, part } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope, useScheduledTaskTitle } from "../../state/server.ts";
import {
  beginQueuedRunEdit,
  isQueuedRunEditSaving,
  removeQueuedRun,
  reorderQueuedRun,
  resumeQueue,
  sendQueuedRunNow,
  useQueuedRunEdit,
  useQueuedRunEditSaving,
} from "../../state/threadRun.ts";
import { showAlert } from "../../ui/uikit.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useMentionedModels } from "./mentionLinks.ts";
import { useMissingWorkspace } from "./useThreadWorkspace.ts";

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

type QueueAction = "steer" | "edit" | "moveUp" | "moveDown" | "remove";

const targetAtom = Atom.make<QueueTarget | null>(null).pipe(Atom.keepAlive);

function QueuedAutomationSender(props: {
  readonly environmentId: EnvironmentId;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
}) {
  const theme = useTheme();
  const m = useMessages();
  const taskTitle = useScheduledTaskTitle(props.environmentId, props.scheduledTaskId);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="calendar.badge.clock" size={11} color={theme.muted} />
      <Text
        fontSize={11}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ flexShrink: 1 }}
      >
        {taskTitle ?? m(msg("Automation"))}
      </Text>
    </View>
  );
}

/** apps/mobile's queue row text: references and citations as plain text, bootstrap prompts blank. */
function queuedDisplayText(text: string): string {
  return isAttachmentOnlyBootstrapPrompt(text)
    ? ""
    : assistantCitationsToPlainText(
        composerFileLinksToPlainText(
          replaceComposerContextReferences(text, (reference) => reference.label),
        ),
      ).trim();
}

function QueueContent() {
  const target = useAtomValue(targetAtom);
  return target === null ? null : <ThreadQueue target={target} />;
}

/** apps/mobile's ThreadQueueSheet: the thread's queued messages, to send now, edit or remove. */
function ThreadQueue(props: { readonly target: QueueTarget }) {
  const theme = useTheme();
  const m = useMessages();
  const { target } = props;
  const workflow = useAtomValue(environmentThreadDetails.queueWorkflowAtom(target));
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(target));
  const workspaceMissing = useMissingWorkspace(shell) !== null;
  const editing = useQueuedRunEdit(target);
  const savingEdit = useQueuedRunEditSaving(target);
  const [busyRunId, setBusyRunId] = useState<RunId | null>(null);
  const [resuming, setResuming] = useState(false);
  const [failure, setFailure] = useState<{ reason: string; move?: boolean } | null>(null);
  const queuedRuns = workflow?.queuedRuns ?? [];
  const mentionedModels = useMentionedModels(
    target.environmentId,
    queuedRuns.map(({ text, message }) => message?.text ?? text).join("\n"),
  );
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const movesFor = (index: number) => (canOperate ? queuedRunMoves(queuedRuns, index, m) : []);
  const openQuestionCount = pendingRequests?.userInputs.length ?? 0;
  const editBlockedReason = queuedRunEditBlockedReason(
    {
      openQuestionCount,
      otherEditOpen: editing !== null && queuedRuns.some(({ run }) => run.id !== editing.runId),
    },
    m,
  );
  const offersSend = workflow?.canPromoteToSteer === true || workflow?.canSendNow === true;

  const hadQueuedRuns = useRef(queuedRuns.length > 0);
  // Closes the native sheet once the server-side queue empties after it had runs.
  useEffect(() => {
    if (queuedRuns.length > 0) hadQueuedRuns.current = true;
    else if (hadQueuedRuns.current) uikit().dismissSheet();
  }, [queuedRuns.length]);

  const act = async (runId: RunId, action: QueueAction) => {
    if (!canOperate || resuming || busyRunId !== null) return;
    const index = queuedRuns.findIndex(({ run }) => run.id === runId);
    const row = queuedRuns[index];
    if (row === undefined) return;
    if (action === "edit") {
      // The row already being edited still leads back to the composer.
      const blocked = editing?.runId === runId ? openQuestionCount > 0 : editBlockedReason !== null;
      if (blocked || savingEdit || isQueuedRunEditSaving(target)) return;
      if (editing?.runId === runId) {
        uikit().dismissSheet();
        return;
      }
      if (row.message === undefined || row.context?.guest !== undefined) return;
      const takeover = row.run.pendingSteer?.editing;
      const originalRevision = row.run.pendingSteer?.revision;
      let revision = originalRevision;
      if (revision !== undefined) {
        setBusyRunId(runId);
        const result = await runAtomCommand(appAtomRegistry, threadEnvironment.holdQueuedSteer, {
          environmentId: target.environmentId,
          input: {
            threadId: target.threadId,
            runId,
            revision,
            ...(takeover ? { takeover: true } : {}),
          },
        });
        setBusyRunId(null);
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            void showAlert(
              mNow(msg("Could not edit message")),
              atomCommandFailureMessage(result, mNow),
            );
          }
          return;
        }
        if (takeover) revision = result.value.revision;
      }
      const entry = appAtomRegistry
        .get(environmentThreadDetails.queueWorkflowAtom(target))
        ?.queuedRuns.find(({ run }) => run.id === runId);
      const currentRevision = entry?.run.pendingSteer?.revision;
      const requests = appAtomRegistry.get(environmentThreadDetails.pendingRequestsAtom(target));
      if (
        entry?.message === undefined ||
        entry.context?.guest !== undefined ||
        (currentRevision !== originalRevision && currentRevision !== revision) ||
        (requests?.userInputs.length ?? 0) > 0 ||
        appAtomRegistry.get(targetAtom) !== target
      ) {
        if (revision !== undefined) {
          await runAtomCommand(appAtomRegistry, threadEnvironment.holdQueuedSteer, {
            environmentId: target.environmentId,
            input: { threadId: target.threadId, runId, revision, release: true },
          });
        }
        return;
      }
      const expectedSteerRevision = revision;
      const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target));
      const followsThreadSelection = entry.message.followsThreadSelection === true;
      const originalText = restoreTrailingTokenSpace(
        withoutVoiceReferences(
          stripAttachmentOnlyBootstrapPrompt(entry.message.text),
          entry.context,
          entry.attachments,
        ),
        (text) => [
          ...collectComposerInlineTokens(text, { findMath: markdownMathRanges }),
          ...collectComposerModelMentions(text).filter((mention) =>
            /\s/u.test(text[mention.end] ?? ""),
          ),
        ],
      );
      beginQueuedRunEdit(target, {
        runId,
        ...(expectedSteerRevision === undefined ? {} : { expectedSteerRevision }),
        messageId: entry.message.id,
        originalText,
        existingAttachments: entry.attachments,
        context: entry.context,
        followsThreadSelection,
        modelSelection: followsThreadSelection
          ? (thread?.projection.thread.modelSelection ?? entry.run.modelSelection)
          : entry.run.modelSelection,
      });
      uikit().dismissSheet();
      return;
    }
    const beforeRunId = movesFor(index).find(({ id }) => id === action)?.beforeRunId;
    if (action !== "steer" && action !== "remove" && beforeRunId === undefined) return;
    if (action === "steer" && workspaceMissing) return;
    setBusyRunId(runId);
    setFailure(null);
    const result =
      beforeRunId !== undefined
        ? await reorderQueuedRun(target, runId, beforeRunId)
        : action === "remove"
          ? await removeQueuedRun(target, runId, row.run.pendingSteer?.revision)
          : await sendQueuedRunNow(target, runId);
    setBusyRunId(null);
    if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      if (action === "remove") {
        void showAlert(
          mNow(msg("Could not update thread")),
          atomCommandFailureMessage(result, mNow),
        );
        return;
      }
      const restart = queuedSkillRestart(
        squashAtomCommandFailure(result),
        workflow?.activeRun,
        mNow,
      );
      if (restart) {
        const choice = await showAlert(restart.title, restart.message, [
          { title: restart.cancelText, style: "cancel" },
          { title: restart.confirmText },
        ]);
        if (choice !== 1) return;
        setBusyRunId(runId);
        const retry = await runAtomCommand(appAtomRegistry, threadEnvironment.promoteQueuedRun, {
          environmentId: target.environmentId,
          input: { threadId: target.threadId, queuedRunId: runId, ...restart.input },
        });
        setBusyRunId(null);
        if (retry._tag === "Failure")
          setFailure({ reason: atomCommandFailureMessage(retry, mNow) });
        return;
      }
      const reason = atomCommandFailureMessage(result, mNow);
      setFailure({ reason, move: beforeRunId !== undefined });
    }
  };

  return (
    <ScrollPage paddingHorizontal={20} paddingTop={8} paddingBottom={24} background={theme.sheet}>
      {workflow?.isHeld && queuedRuns.length > 0 ? (
        <View key="held" layout={{ gap: 8, paddingTop: 12, paddingBottom: 12 }}>
          <Text fontSize={14} color={theme.muted}>
            {m(msg("Queue paused"))}
          </Text>
          <Button
            label={m(msg("Resume queue"))}
            disabled={workspaceMissing || resuming || busyRunId !== null}
            onPress={() => {
              if (workspaceMissing) return;
              setResuming(true);
              void resumeQueue(target).then((result) => {
                setResuming(false);
                if (result._tag === "Failure") {
                  const reason = atomCommandFailureMessage(result, mNow);
                  setFailure({ reason });
                }
              });
            }}
          />
        </View>
      ) : null}
      {failure === null ? null : (
        <Text key="failure" fontSize={14} color={theme.danger} layout={{ paddingTop: 12 }}>
          {failure.move
            ? failure.reason
            : m(msg`Could not send queued message. ${{ reason: failure.reason }}`)}
        </Text>
      )}
      {editBlockedReason !== null && queuedRuns.length > 0 ? (
        <Text
          key="blocked"
          fontSize={14}
          color={theme.muted}
          layout={{ paddingTop: 12, paddingBottom: 12 }}
        >
          {editBlockedReason}
        </Text>
      ) : null}
      {queuedRuns.length === 0 ? (
        <Text
          key="empty"
          fontSize={14}
          color={theme.muted}
          textAlign="center"
          layout={{ paddingTop: 24 }}
        >
          {m(msg("No messages waiting in this queue."))}
        </Text>
      ) : null}
      {queuedRuns.map((entry, index) => {
        const { run, text, attachments, context, message, stopBlocksPromotion, startsOwnTurn } =
          entry;
        const isEditing = editing?.runId === run.id;
        const busy = !canOperate || resuming || busyRunId !== null;
        const pendingSteer =
          !stopBlocksPromotion && isPendingSteer(run, workflow?.activeRun ?? null);
        const canSteer =
          !workspaceMissing &&
          !stopBlocksPromotion &&
          (workflow?.canPromoteToSteer ?? false) &&
          (!startsOwnTurn || workflow?.promoteSkipsCompaction === true);
        const canSend =
          !busy && !workspaceMissing && (canSteer || (workflow?.canSendNow ?? false)) && !isEditing;
        const canEdit =
          !busy &&
          !savingEdit &&
          !isEditing &&
          message !== undefined &&
          context?.guest === undefined &&
          editBlockedReason === null;
        const presentation = message ? resolveUserMessagePresentation(message) : null;
        const attribution = presentation?.attribution ?? null;
        const displayText = composerModelMentionsToPlainText(
          queuedDisplayText(
            withoutVoiceReferences(presentation?.text ?? text, context, attachments),
          ),
          (source) => mentionedModels.find((model) => model.source === source)?.label,
        );
        const title =
          displayText ||
          (attachments.length > 0 ? m(msg("Attachments")) : m(msg("Queued message")));
        return (
          <View key={run.id}>
            <View layout={{ flexDirection: "row", alignItems: "center" }}>
              <Pressable
                onPress={() => void act(run.id, "edit")}
                layout={{
                  flex: 1,
                  minHeight: 56,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  {pendingSteer || (run.pendingSteer?.editing && run.queueHeld && !isEditing) ? (
                    <Text fontSize={11} color={theme.primaryText} numberOfLines={1}>
                      {m(msg({ context: "badge, message sent into the running turn" })`Steer`)}
                      {!pendingSteer
                        ? ` · ${m(msg("Paused"))}`
                        : canEdit
                          ? ` · ${m(msg("Tap to edit"))}`
                          : ""}
                    </Text>
                  ) : attribution === "automation" ? (
                    <QueuedAutomationSender
                      environmentId={target.environmentId}
                      scheduledTaskId={presentation?.scheduledTaskId}
                    />
                  ) : attribution === "t3code" ? (
                    <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                      {m(msg("Sent by T3 Code"))}
                    </Text>
                  ) : null}
                  <Text
                    fontSize={14}
                    color={isEditing ? theme.muted : theme.foreground}
                    numberOfLines={1}
                    iosRenderer="label"
                  >
                    {context?.guest === undefined ? title : `${context.guest.name}  ${title}`}
                  </Text>
                </View>
                {isEditing ? (
                  <Text fontSize={11} color={theme.primaryText}>
                    {m(
                      msg({ context: "status badge on the queued message being edited" })`Editing`,
                    ).toUpperCase()}
                  </Text>
                ) : null}
                <MenuOverlay
                  accessibilityTitle={m(msg`Actions for queued message ${{ number: index + 1 }}`)}
                  items={[
                    ...(offersSend
                      ? [
                          {
                            id: "steer",
                            title: m(msg("Send now")),
                            systemImage: "arrow.up",
                            disabled: !canSend,
                            group: "",
                            on: false,
                          },
                        ]
                      : []),
                    ...movesFor(index).map(({ id, title, beforeRunId }) => ({
                      id,
                      title,
                      systemImage: id === "moveUp" ? "chevron.up" : "chevron.down",
                      disabled: busy || beforeRunId === undefined,
                      group: "",
                      on: false,
                    })),
                    {
                      id: "edit",
                      title: m(msg({ context: "verb, menu action" })`Edit`),
                      systemImage: "pencil",
                      disabled: !canEdit,
                      group: "",
                      on: false,
                    },
                    {
                      id: "remove",
                      title: m(msg({ context: "verb, menu action" })`Remove`),
                      destructive: true,
                      disabled: busy,
                      group: "",
                      on: false,
                    },
                  ]}
                  onSelect={(id) => void act(run.id, id as QueueAction)}
                  onPress={() => void act(run.id, "edit")}
                />
              </Pressable>
              {pendingSteer && canOperate ? (
                <Pressable
                  accessibilityTitle={m(msg("Remove queued message"))}
                  disabled={busy}
                  onPress={() => void act(run.id, "remove")}
                  layout={{
                    width: 44,
                    alignSelf: "stretch",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Icon name="trash" size={16} color={theme.muted} />
                </Pressable>
              ) : null}
              {offersSend ? (
                <Pressable
                  onPress={() => {
                    if (canSend) void act(run.id, "steer");
                  }}
                  layout={{ paddingLeft: 16, alignSelf: "stretch", justifyContent: "center" }}
                >
                  <View
                    layout={{
                      minHeight: 36,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingLeft: 16,
                      paddingRight: 16,
                    }}
                    style={{
                      background: theme.primary,
                      cornerRadius: 18,
                      opacity: canSend ? 1 : 0.4,
                    }}
                  >
                    <Icon name="arrow.up" size={13} color={theme.primaryForeground} />
                    <Text fontSize={14} fontWeight="medium" color={theme.primaryForeground}>
                      {m(msg("Send now"))}
                    </Text>
                  </View>
                </Pressable>
              ) : null}
            </View>
            <View layout={{ height: 1 }} style={{ background: theme.border }} />
          </View>
        );
      })}
    </ScrollPage>
  );
}

let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());
let sheet: ViewController | undefined;

/** Opens the native "Queued" sheet for a thread. Its React root is created once and reused. */
export function openQueueSheet(target: QueueTarget): void {
  appAtomRegistry.set(targetAtom, target);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <QueueContent />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg({ context: "title of the queued messages sheet" })`Queued`),
    "",
    true,
    () => {},
    () => appAtomRegistry.set(targetAtom, null),
  );
}

/** apps/mobile's queue pill above the composer: "N queued", opening the queue sheet. */
export function QueuedPill(props: { readonly target: QueueTarget; readonly count: number }) {
  const theme = useTheme();
  const m = useMessages();
  if (props.count === 0) return null;
  return (
    <View layout={{ alignItems: "center" }}>
      <Pressable onPress={() => openQueueSheet(props.target)}>
        <GlassSurface
          cornerRadius={22}
          interactive
          layout={{
            height: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
        >
          <Icon name="list.number" size={13} color={theme.foreground} />
          <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
            {m(
              msg`${plural({ count: props.count }, { other: part`${{ count: props.count }} queued` })}`,
            )}
          </Text>
        </GlassSurface>
      </Pressable>
    </View>
  );
}
