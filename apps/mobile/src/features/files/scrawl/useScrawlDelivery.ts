import { useAtomValue } from "@effect/atom-react";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/state/thread-outbox";
import {
  runStopRequested,
  threadSteersDuringCompaction,
} from "@t3tools/client-runtime/state/thread-workflows";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  isProviderNativeSubagentThread,
  MessageId,
  type ModelSelection,
  OrchestrationV2DispatchCommandError,
  type ScopedThreadRef,
  type ThreadGuestShare,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  prepareTurnAttachments,
  releasePendingAttachmentUploads,
  uploadComposerAttachment,
} from "../../../lib/attachmentUpload";
import { useDeadlinePassed } from "../../../lib/clock";
import { isModelSelectionUnavailable } from "../../../lib/modelOptions";
import type { DraftComposerImageAttachment } from "../../../lib/composerImages";
import { uuidv4 } from "../../../lib/uuid";
import { appAtomRegistry } from "../../../state/atom-registry";
import { serverEnvironment } from "../../../state/server";
import {
  environmentSession,
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentSessionId,
} from "../../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../../state/threads";

export type ScrawlPayload = {
  readonly id: string;
  readonly text: string;
  readonly attachment?: DraftComposerImageAttachment | null;
};

export type ScrawlDeliveryResult =
  | "sent"
  | "cancelled"
  | "unavailable"
  | "audience-changed"
  | "queue-held"
  | "failed"
  | "unconfirmed";

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

function writableProjection(state: EnvironmentThreadState) {
  if (state.status !== "live" || Option.isNone(state.data)) return null;
  const { thread } = state.data.value;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    isProviderNativeSubagentThread(thread) ||
    threadHandoffClosesComposer(thread.handoff)
  )
    return null;
  return state.data.value;
}

async function deliverScrawl(
  ref: ScopedThreadRef,
  payload: ScrawlPayload,
  origin: {
    readonly sessionId: string | null;
    readonly guestShare: ThreadGuestShare | null;
    readonly modelSelection: ModelSelection;
  },
  signal: AbortSignal,
): Promise<ScrawlDeliveryResult> {
  const { environmentId, threadId } = ref;
  const target = () => {
    if (signal.aborted) return "cancelled";
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return "unavailable";
    const projection = writableProjection(
      appAtomRegistry.get(environmentThreadDetails.stateAtom(ref)),
    );
    if (!projection || projection.thread.id !== threadId) return "unavailable";
    if (projection.messages.some((message) => message.id === payload.id)) return "sent";
    const { guestShare, modelSelection, projectId } = projection.thread;
    const session = appAtomRegistry.get(environmentSession.sessionStateValueAtom(environmentId));
    if (
      (session?.sessionId ?? null) !== origin.sessionId ||
      !modelSelectionsEqual(modelSelection, origin.modelSelection) ||
      (guestShare &&
        Date.parse(guestShare.expiresAt) > Date.now() &&
        (guestShare.id !== origin.guestShare?.id ||
          guestShare.guestName !== origin.guestShare.guestName))
    )
      return "audience-changed";
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (!config || isModelSelectionUnavailable(config, modelSelection, projectId))
      return "unavailable";
    // A client message resumes a held queue, even when delivered with queue_after_active.
    if (projection.runs.some((run) => run.status === "queued" && run.queueHeld))
      return "queue-held";
    return projection;
  };
  const initial = target();
  if (typeof initial === "string") return initial;
  if (!payload.text.trim()) return "failed";
  const pending: string[] = [];
  let awaitingReceipt = false;
  try {
    const prepared = await Effect.runPromise(
      prepareTurnAttachments({
        environmentId,
        attachments: payload.attachment ? [payload.attachment] : [],
        supportsImageUploads: true,
        uploadAttachment: (attachment) =>
          Effect.suspend(() => {
            if (typeof target() === "string") return Effect.interrupt;
            // The temporary mosaic is released immediately after delivery.
            return uploadComposerAttachment(
              environmentId,
              attachment,
              undefined,
              "foreground",
            ).pipe(Effect.tap((id) => Effect.sync(() => pending.push(id))));
          }),
      }),
      { signal },
    );
    if (prepared.status !== "ready") return "cancelled";
    const projection = target();
    if (typeof projection === "string") return projection;
    const { thread } = projection;
    const workflow = appAtomRegistry.get(environmentThreadDetails.queueWorkflowAtom(ref));
    const activeRun = workflow?.activeRun;
    const steer =
      activeRun &&
      workflow.canPromoteToSteer &&
      !workflow.promoteSkipsCompaction &&
      !runStopRequested(projection, activeRun.id) &&
      (threadSteersDuringCompaction(projection) ||
        !projection.turnItems.some(
          (item) =>
            item.runId === activeRun.id && item.type === "compaction" && item.status === "running",
        ));
    awaitingReceipt = true;
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId,
        input: {
          commandId: CommandId.make(`scrawl:${uuidv4()}`),
          threadId,
          creationSource: "mobile",
          dispatchMode: steer ? "steer" : "queue",
          resendAfterSocketLoss: false,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          message: {
            role: "user",
            messageId: MessageId.make(payload.id),
            text: payload.text,
            attachments: prepared.attachments,
          },
        },
      },
      { signal, reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (isAtomCommandOutcomeUnknown(result) || shouldRetryThreadOutboxDelivery(error))
        return "unconfirmed";
      if (
        isDispatchError(error) &&
        error.cause instanceof Error &&
        error.cause.name === "OrchestratorDispatchError"
      )
        return "unconfirmed";
    }
    awaitingReceipt = false;
    return result._tag === "Success" ? "sent" : "failed";
  } catch {
    if (awaitingReceipt) return "unconfirmed";
    const thread = target();
    return typeof thread === "string" ? thread : "failed";
  } finally {
    // An unconfirmed dispatch could still be copying these files. Its pending uploads expire.
    if (!awaitingReceipt && pending.length) {
      void releasePendingAttachmentUploads(environmentId, pending).catch(() => {});
    }
  }
}

export function useScrawlDelivery(ref: ScopedThreadRef) {
  const permitted = useEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope);
  const sessionId = useEnvironmentSessionId(ref.environmentId);
  const thread = useAtomValue(
    environmentThreadDetails.stateAtom(ref),
    (state) => writableProjection(state)?.thread ?? null,
  );
  const modelAvailable = useAtomValue(
    serverEnvironment.configValueAtom(ref.environmentId),
    (config) =>
      !!config &&
      !!thread &&
      !isModelSelectionUnavailable(config, thread.modelSelection, thread.projectId),
  );
  const expired = useDeadlinePassed(
    thread?.guestShare ? Date.parse(thread.guestShare.expiresAt) : null,
  );
  const guestShare = expired ? null : (thread?.guestShare ?? null);
  const canSend = permitted && modelAvailable && thread?.id === ref.threadId;
  const send = (payload: ScrawlPayload, signal: AbortSignal): Promise<ScrawlDeliveryResult> =>
    canSend && thread
      ? deliverScrawl(
          ref,
          payload,
          { sessionId, guestShare, modelSelection: thread.modelSelection },
          signal,
        )
      : Promise.resolve<ScrawlDeliveryResult>("unavailable");
  return { canSend, send };
}
