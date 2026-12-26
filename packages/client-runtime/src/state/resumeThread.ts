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
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";

type Command<Input, E> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, E>>;

/**
 * Runs sends on a thread one at a time, saving a send's permission pick first when it differs from
 * the thread's mode: a turn on an existing thread runs with the saved mode. An acknowledged save
 * stands for the thread's mode until the client's snapshot reaches its sequence.
 */
export function createThreadRuntimeModeSync() {
  const tails = new Map<string, Promise<unknown>>();
  const saved = new Map<string, { readonly runtimeMode: RuntimeMode; readonly sequence: number }>();
  return <A, E>(input: {
    readonly thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId };
    /** The composer's pick; without one the send keeps the thread's mode. */
    readonly runtimeMode: RuntimeMode | undefined;
    /** The thread's mode and the snapshot sequence it was read at. */
    readonly current: () => { readonly runtimeMode: RuntimeMode; readonly sequence: number };
    readonly setRuntimeMode: (
      runtimeMode: RuntimeMode,
    ) => Promise<AtomCommandResult<{ readonly sequence: number }, E>>;
    readonly run: (runtimeMode: RuntimeMode, sequence: number) => Promise<AtomCommandResult<A, E>>;
  }): Promise<AtomCommandResult<A, E>> => {
    const key = `${input.thread.environmentId}:${input.thread.id}`;
    const step = async (): Promise<AtomCommandResult<A, E>> => {
      const current = input.current();
      const pending = saved.get(key);
      let threadMode = current.runtimeMode;
      let sequence = current.sequence;
      if (pending !== undefined && current.sequence < pending.sequence) {
        threadMode = pending.runtimeMode;
        sequence = pending.sequence;
      } else {
        saved.delete(key);
      }
      if (input.runtimeMode === undefined || input.runtimeMode === threadMode) {
        return input.run(threadMode, sequence);
      }
      const result = await input.setRuntimeMode(input.runtimeMode);
      if (result._tag === "Failure") return AsyncResult.failure(result.cause);
      saved.set(key, { runtimeMode: input.runtimeMode, sequence: result.value.sequence });
      return input.run(input.runtimeMode, result.value.sequence);
    };
    const sent = (tails.get(key) ?? Promise.resolve()).then(step);
    const tail = sent.then(
      () => {},
      () => {},
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return sent;
  };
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
