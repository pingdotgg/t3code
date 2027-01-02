import type {
  ResumeThreadQueueInput,
  SetThreadInteractionModeInput,
  SetThreadRuntimeModeInput,
  StartThreadTurnInput,
} from "../operations/index.ts";
import type { AtomCommandResult } from "./runtime.ts";
import {
  shellCommandHistoryInvalidated,
  type EnvironmentShellState,
  type ShellCommandDispatch,
} from "./environmentShells.ts";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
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
  const saved = new Map<
    string,
    {
      readonly runtimeMode: RuntimeMode;
      readonly sequence: number;
      readonly observedSequence: number;
      readonly dispatched: ShellCommandDispatch;
    }
  >();
  return <A, E>(input: {
    readonly thread: { readonly environmentId: EnvironmentId; readonly id: ThreadId };
    /** The composer's pick; without one the send keeps the thread's mode. */
    readonly runtimeMode: RuntimeMode | undefined;
    /** The thread's mode and the snapshot sequence it was read at. */
    readonly current: () => {
      readonly runtimeMode: RuntimeMode;
      readonly sequence: number;
      readonly commandHistory?: EnvironmentShellState["commandHistory"];
    };
    readonly setRuntimeMode: (
      runtimeMode: RuntimeMode,
    ) => Promise<
      AtomCommandResult<
        { readonly sequence: number; readonly dispatched?: ShellCommandDispatch | undefined },
        E
      >
    >;
    readonly run: (
      runtimeMode: RuntimeMode,
      sequence: number,
      dispatched?: ShellCommandDispatch,
    ) => Promise<AtomCommandResult<A, E>>;
  }): Promise<AtomCommandResult<A, E | EnvironmentRpcUnavailableError>> => {
    const key = `${input.thread.environmentId}:${input.thread.id}`;
    const step = async (): Promise<AtomCommandResult<A, E | EnvironmentRpcUnavailableError>> => {
      const current = input.current();
      const pending = saved.get(key);
      let threadMode = current.runtimeMode;
      let sequence = current.sequence;
      let dispatched: ShellCommandDispatch | undefined;
      if (
        pending !== undefined &&
        current.sequence < pending.sequence &&
        !shellCommandHistoryInvalidated(pending.dispatched, current.commandHistory) &&
        (current.commandHistory !== undefined || current.sequence >= pending.observedSequence)
      ) {
        threadMode = pending.runtimeMode;
        sequence = pending.sequence;
        dispatched = pending.dispatched;
        saved.set(key, { ...pending, observedSequence: current.sequence });
      } else {
        saved.delete(key);
      }
      if (input.runtimeMode === undefined || input.runtimeMode === threadMode) {
        return input.run(threadMode, sequence, dispatched);
      }
      const result = await input.setRuntimeMode(input.runtimeMode);
      if (result._tag === "Failure") return AsyncResult.failure(result.cause);
      const latest = input.current();
      const { sequence: acknowledgedSequence, dispatched: receipt } = result.value;
      if (
        receipt === undefined ||
        shellCommandHistoryInvalidated(receipt, latest.commandHistory) ||
        (latest.commandHistory === undefined && latest.sequence < current.sequence) ||
        (latest.sequence >= acknowledgedSequence && latest.runtimeMode !== input.runtimeMode)
      ) {
        saved.delete(key);
        return AsyncResult.failure(
          Cause.fail(
            new EnvironmentRpcUnavailableError({
              environmentId: input.thread.environmentId,
              ...translatableMessage(msg("The connection dropped before this finished.")),
            }),
          ),
        );
      }
      if (latest.sequence < acknowledgedSequence) {
        saved.set(key, {
          runtimeMode: input.runtimeMode,
          sequence: acknowledgedSequence,
          observedSequence: latest.sequence,
          dispatched: receipt,
        });
      } else {
        saved.delete(key);
      }
      return input.run(input.runtimeMode, acknowledgedSequence, receipt);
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

export type ComposerRuntimeModePick = {
  readonly runtimeMode?: RuntimeMode;
  readonly runtimeModePickId?: string | undefined;
};

export function ownsComposerRuntimeModePick(
  current: ComposerRuntimeModePick,
  saved: ComposerRuntimeModePick & { readonly runtimeMode: RuntimeMode },
): boolean {
  return (
    current.runtimeMode === saved.runtimeMode &&
    current.runtimeModePickId === saved.runtimeModePickId
  );
}

export function runtimeModePickReleaseOutcome(input: {
  readonly current: ComposerRuntimeModePick;
  readonly saved: ComposerRuntimeModePick & { readonly runtimeMode: RuntimeMode };
  readonly shellLive: boolean;
  readonly snapshotSequence: number | undefined;
  readonly pendingThread: boolean;
  readonly threadRuntimeMode: RuntimeMode | undefined;
  readonly acknowledgedSequence: number | undefined;
  readonly createdThread?: boolean;
  readonly dispatched?: ShellCommandDispatch | undefined;
  readonly commandHistory?: EnvironmentShellState["commandHistory"];
}) {
  if (!ownsComposerRuntimeModePick(input.current, input.saved)) return "superseded";
  if (
    !input.createdThread &&
    shellCommandHistoryInvalidated(input.dispatched, input.commandHistory)
  )
    return "invalidated";
  if (
    !input.shellLive ||
    input.snapshotSequence === undefined ||
    (!input.createdThread &&
      input.acknowledgedSequence !== undefined &&
      input.snapshotSequence < input.acknowledgedSequence) ||
    input.pendingThread ||
    input.threadRuntimeMode === undefined
  ) {
    return "pending";
  }
  return "saved";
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
