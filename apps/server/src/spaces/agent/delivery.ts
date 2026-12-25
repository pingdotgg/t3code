import type { CommandId, MessageId, ProjectId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import type { OrchestrationMessageContext } from "@t2code/contracts/composerContext";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveCommentLaunch } from "../comments/launchDefaults.ts";

export const deliveryFailure = (reason: C.SpaceCommentError["reason"], id?: C.SpaceCommentId) =>
  new C.SpaceCommentError(id === undefined ? { reason } : { reason, id });

interface AgentDelivery {
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
  readonly createdBy: "user";
  readonly creationSource: "web" | "mobile";
}

const reason = (error: { readonly _tag: string }) =>
  error._tag === "ThreadManagementThreadArchivedError"
    ? deliveryFailure("thread_archived")
    : error._tag === "ThreadManagementThreadNotFoundError"
      ? deliveryFailure("thread_not_found")
      : deliveryFailure("dispatch_failed");

/** Sends a message to a session, or starts a session with it; shared by comment dispatch and Ask agent. */
export const makeAgentDelivery = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagement.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
  const launchContext = yield* Effect.context<
    | Project.ProjectService
    | ServerSettings.ServerSettingsService
    | ProviderRegistry.ProviderRegistry
  >();

  const sendExisting = Effect.fn("AgentDelivery.sendExisting")(function* (
    threadId: ThreadId,
    delivery: AgentDelivery,
  ) {
    const shell = yield* threadManagement.getThreadShell(threadId).pipe(Effect.mapError(reason));
    if (shell === null || shell.deletedAt !== null)
      return yield* deliveryFailure("thread_not_found");
    if (shell.archivedAt !== null) return yield* deliveryFailure("thread_archived");
    const result = yield* threadManagement
      .sendToThread({
        projectId: shell.projectId,
        commandId: delivery.commandId,
        threadId,
        messageId: delivery.messageId,
        text: delivery.text,
        attachments: [],
        ...(delivery.context === undefined ? {} : { context: delivery.context }),
        mode: "queue",
        createdBy: delivery.createdBy,
        creationSource: delivery.creationSource,
      })
      .pipe(Effect.mapError(reason));
    return { projectId: shell.projectId, threadId, run: result.run };
  });

  const startNew = Effect.fn("AgentDelivery.startNew")(function* (
    projectId: ProjectId,
    threadId: ThreadId,
    delivery: AgentDelivery & { readonly title: string },
    chosen?: ModelSelection,
  ) {
    const defaults = yield* resolveCommentLaunch(projectId, chosen).pipe(
      Effect.provideContext(launchContext),
    );
    const launched = yield* threadLaunch
      .launch({
        commandId: delivery.commandId,
        threadId,
        projectId,
        title: delivery.title,
        ...defaults,
        workspaceStrategy: { type: "root" },
        initialMessage: {
          messageId: delivery.messageId,
          text: delivery.text,
          attachments: [],
          ...(delivery.context === undefined ? {} : { context: delivery.context }),
        },
        createdBy: delivery.createdBy,
        creationSource: delivery.creationSource,
      })
      .pipe(Effect.mapError(reason));
    const run = launched.projection.runs.find(
      (candidate) => candidate.userMessageId === delivery.messageId,
    );
    if (run === undefined) return yield* deliveryFailure("dispatch_failed");
    return { projectId, threadId, run };
  });

  return { sendExisting, startNew };
});
