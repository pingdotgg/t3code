import type {
  ResumeThreadQueueInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  StartThreadTurnInput,
} from "../operations/index.ts";
import type { AtomCommandResult } from "./runtime.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";

type Command<Input, E> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, E>>;

/**
 * Sends a user's message to an existing thread. Plan mode is not offered to users, and a turn runs
 * with the thread's saved mode, so a thread still saved in plan mode leaves it first.
 */
export async function sendInDefaultMode<A, E>(input: {
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly interactionMode: ProviderInteractionMode;
  };
  readonly waitForSession: boolean;
  readonly setInteractionMode: Command<SetThreadInteractionModeInput, E>;
  readonly send: () => Promise<AtomCommandResult<A, E>>;
}): Promise<AtomCommandResult<A, E>> {
  const { thread, waitForSession } = input;
  if (thread.interactionMode !== DEFAULT_PROVIDER_INTERACTION_MODE) {
    const saved = await input.setInteractionMode({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        waitForSession,
      },
    });
    if (saved._tag === "Failure") return AsyncResult.failure(saved.cause);
  }
  return input.send();
}

/** Resolves to the first failed command's result, or the last successful one. */
export async function resumeThread<E>(input: {
  readonly thread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  };
  readonly resumableRunId: RunId | null;
  readonly queueHeld: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly modelSelection: ModelSelection | null;
  readonly messageId: MessageId;
  readonly createdAt: string;
  readonly setRuntimeMode: Command<SetThreadRuntimeModeInput, E>;
  readonly setInteractionMode: Command<SetThreadInteractionModeInput, E>;
  readonly startTurn: Command<StartThreadTurnInput, E>;
  readonly resumeQueue: Command<ResumeThreadQueueInput, E>;
}): Promise<AtomCommandResult<unknown, E>> {
  const { thread, runtimeMode, interactionMode, createdAt } = input;
  const environmentId = thread.environmentId;
  // The server holds the queue behind a stopped or usage-limited run until that run is continued.
  if (input.resumableRunId !== null) {
    // A turn on an existing thread runs with the thread's saved modes, not the turn's.
    if (runtimeMode !== thread.runtimeMode) {
      const saved = await input.setRuntimeMode({
        environmentId,
        input: { threadId: thread.id, runtimeMode, createdAt },
      });
      if (saved._tag === "Failure") return saved;
    }
    if (interactionMode !== thread.interactionMode) {
      const saved = await input.setInteractionMode({
        environmentId,
        input: { threadId: thread.id, interactionMode, createdAt },
      });
      if (saved._tag === "Failure") return saved;
    }
    const continued = await input.startTurn({
      environmentId,
      input: {
        creationSource: "mobile",
        threadId: thread.id,
        manualContinuationOfRunId: input.resumableRunId,
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
        message: {
          messageId: input.messageId,
          role: "user",
          text: "",
          attachments: [],
        },
        runtimeMode,
        interactionMode,
        dispatchMode: "start",
      },
    });
    if (continued._tag === "Failure" || !input.queueHeld) return continued;
  }
  return input.resumeQueue({ environmentId, input: { threadId: thread.id } });
}
