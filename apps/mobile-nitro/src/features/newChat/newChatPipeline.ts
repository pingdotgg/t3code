import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { draftWorkspaceStrategy } from "@t3tools/client-runtime/operations";
import {
  nextPipelineStartAttempt,
  type PipelineStartAttempt,
} from "@t3tools/client-runtime/pipeline-start";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  OrchestrationMessageContext,
  PipelineListResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { isImageReferencesOnly } from "@t3tools/shared/composerContextReferences";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import {
  type DraftAttachment,
  discardAttachmentFiles,
  uploadAttachmentsForSend,
} from "../../state/composerAttachments.ts";
import type { NewChatDraft } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { takeReviewComments } from "../../state/reviewComments.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { MenuItem } from "../../ui/MenuButton.tsx";
import { activeDraftPipelineId, draftPipelineSelectionAtom } from "./draftPipelineSelection.ts";
import type { useNewChatContext } from "./newChatContext.ts";

const NO_PIPELINES = Atom.make(AsyncResult.initial<PipelineListResult>()).pipe(
  Atom.withLabel("nitro:new-chat:no-pipelines"),
);
const NO_PERMISSION = Atom.make(false).pipe(
  Atom.withLabel("nitro:new-chat:no-pipeline-permission"),
);
const NO_PIPELINE_ID = "none";

export type NewChatPipelineStart =
  | { readonly failure: string }
  | {
      readonly failure: null;
      /** The run's parent thread, once its shell reached this client. */
      readonly parentThread: ScopedThreadRef;
    };

/**
 * apps/mobile's new-task pipeline choice: a draft may start a pipeline run instead of a thread.
 * Offered while the environment is connected, advertises `pipelines` and lets this session start
 * runs; a choice made earlier stays (and blocks a plain send) while the list is unavailable.
 */
export function useNewChatPipeline(
  draft: NewChatDraft,
  context: ReturnType<typeof useNewChatContext>,
) {
  const m = useMessages();
  const { environmentId, config, project } = context;
  const connected = context.target?.connected === true;
  const canStart = useAtomValue(
    environmentId === null
      ? NO_PERMISSION
      : serverEnvironment.startPipelineRun.permissionAtom(environmentId),
  );
  const supported =
    connected &&
    canStart &&
    config?.environment.capabilities.pipelines === true &&
    project !== null;
  const pipelines =
    AsyncResult.getOrElse(
      useAtomValue(
        supported && environmentId !== null
          ? serverEnvironment.pipelinesLive({ environmentId, input: {} })
          : NO_PIPELINES,
      ),
      () => null,
    )?.pipelines ?? [];
  const selectionAtom = draftPipelineSelectionAtom(draft.threadId);
  const pipelineId = activeDraftPipelineId(useAtomValue(selectionAtom), environmentId);
  const selected = pipelines.find((pipeline) => pipeline.id === pipelineId) ?? null;
  const attachmentsSupported = config?.environment.capabilities.pipelineAttachments === true;
  const attemptRef = useRef<PipelineStartAttempt | null>(null);

  const select = (id: string | null) =>
    appAtomRegistry.set(
      selectionAtom,
      id === null || environmentId === null ? null : { environmentId, pipelineId: id },
    );

  const label = selected?.name ?? (pipelineId === null ? null : m(msg("Selected pipeline")));
  const menu =
    pipelines.length === 0 && pipelineId === null
      ? null
      : {
          label: label ?? m(msg("Pipeline")),
          items: [
            {
              id: NO_PIPELINE_ID,
              title: m(msg("No pipeline")),
              group: "pipeline",
              on: pipelineId === null,
            },
            ...pipelines.map((pipeline): MenuItem => ({
              id: pipeline.id,
              title: pipeline.name,
              group: "pipeline",
              on: selected?.id === pipeline.id,
            })),
          ],
          onSelect: (id: string) => select(id === NO_PIPELINE_ID ? null : id),
        };

  /** Starts the run on the server: no outbox and no model, as apps/mobile's handleStart. */
  const start = async (
    text: string,
    attachments: ReadonlyArray<DraftAttachment>,
    mentions: OrchestrationMessageContext | undefined,
  ): Promise<NewChatPipelineStart> => {
    // A chosen pipeline never degrades to a normal thread.
    if (selected === null || environmentId === null || project === null) {
      return {
        failure: connected
          ? mNow(
              msg(
                "This pipeline is not available on the connected machine. Choose another pipeline or No pipeline.",
              ),
            )
          : mNow(msg("Reconnect to the machine to start a pipeline, or choose No pipeline.")),
      };
    }
    const chips = takeReviewComments({ environmentId, threadId: draft.threadId }, text);
    const fail = (failure: string) => {
      chips.restore();
      return { failure };
    };
    const records = [...(mentions?.records ?? []), ...(chips.context?.records ?? [])];
    const hasExtras = attachments.length > 0 || records.length > 0;
    if (hasExtras && !attachmentsSupported) {
      return fail(
        mNow(
          msg(
            "This server takes text only for pipelines. Update T3 Code there to attach files, or remove attachments and context.",
          ),
        ),
      );
    }
    const worktree = context.workspaceMode === "worktree";
    if (worktree && draft.pullRequestReference) {
      return fail(mNow(msg("Choose a branch instead of a pull request to start a pipeline.")));
    }
    const branch = worktree ? context.baseBranch : context.currentBranch;
    if (worktree && context.isGitRepo && branch === null) {
      return fail(mNow(msg("Choose branch")));
    }
    // Image references alone are not a prompt; the attachments carry the request.
    const input = isImageReferencesOnly(chips.text) ? "" : chips.text.trim();
    const repositories = context.repositorySelection.strategyRepositories;
    const attempt = (attemptRef.current = nextPipelineStartAttempt(
      attemptRef.current,
      {
        pipelineId: selected.id,
        projectId: project.id,
        input,
        workspace: [context.workspaceMode, branch, context.startFromOrigin, repositories ?? null],
        attachments: attachments.map((attachment) => attachment.id),
        context: records,
      },
      randomUUID,
    ));
    const uploaded = await uploadAttachmentsForSend(environmentId, attachments);
    if (uploaded._tag === "Failed") return fail(uploaded.message);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.startPipelineRun,
      {
        environmentId,
        input: {
          commandId: attempt.commandId,
          pipelineId: selected.id,
          projectId: project.id,
          input,
          ...(uploaded.references.length > 0 ? { attachments: uploaded.references } : {}),
          ...(records.length > 0 ? { context: { version: 1 as const, records } } : {}),
          workspaceStrategy: draftWorkspaceStrategy(
            { branch, worktreePath: null },
            worktree && (branch !== null || !context.isGitRepo)
              ? {
                  projectCwd: project.workspaceRoot,
                  // The launch needs a base ref; the server ignores it for a plain project folder.
                  baseBranch: branch ?? "HEAD",
                  branch: buildTemporaryWorktreeBranchName(() =>
                    attempt.commandId.replaceAll("-", ""),
                  ),
                  ...(context.startFromOrigin ? { startFromOrigin: true } : {}),
                  ...(repositories === undefined ? {} : { repositories }),
                }
              : undefined,
          ),
          creationSource: "mobile",
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      return fail(
        isAtomCommandInterrupted(result)
          ? mNow(msg("The pipeline run could not be started."))
          : (errorDisplayMessage(error, mNow) ??
              (error instanceof Error
                ? error.message
                : mNow(msg("The pipeline run could not be started.")))),
      );
    }
    attemptRef.current = null;
    discardAttachmentFiles(attachments);
    select(null);
    return {
      failure: null,
      parentThread: { environmentId, threadId: result.value.run.parentThreadId },
    };
  };

  return {
    pipelineId,
    /** The selected pipeline may start with an empty message. */
    promptOptional: selected?.promptOptional === true,
    attachmentsSupported,
    menu,
    start,
  };
}
