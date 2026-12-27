import { CommandId, type EnvironmentId, type MessageId } from "@t3tools/contracts/baseSchemas";
import {
  type HostPressure,
  hostPressureCulprit,
  hostPressureRanking,
  worstHostPressureLevel,
} from "@t3tools/contracts/resourceTelemetry";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import type { ServerConfig } from "@t3tools/contracts/server";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";
import { scopedThreadKey, scopeThreadRef } from "./environment/index.ts";
import { offersLinkedEnvironments } from "./linkRequest.ts";
import type { InterruptThreadTurnInput, StartThreadTurnInput } from "./operations/index.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { threadCanBeAskedToMove } from "./state/peerLinks.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isDispatchError,
  squashAtomCommandFailure,
} from "./state/runtime.ts";

/**
 * The message that asks a working thread's agent to pause and move off its strained machine, or
 * null when it cannot help: no linked machine that takes moves has room, or the thread cannot act on
 * it now. It is sent to the agent, so it stays English.
 */
export function hostPressureMoveRequest(input: {
  readonly thread: EnvironmentThreadShell | null;
  readonly configs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "environment" | "managedPolicy">>;
  /** The strained machine's links, once known. */
  readonly links: ReadonlyArray<PeerLinkSummary> | undefined;
  readonly pressureOf: (environmentId: EnvironmentId) => HostPressure | undefined;
  readonly connectionPhase: (
    environmentId: EnvironmentId,
  ) => EnvironmentConnectionPhase | undefined;
}): string | null {
  const { thread, configs, pressureOf } = input;
  if (thread === null || !threadCanBeAskedToMove(thread)) return null;
  const { environmentId } = thread;
  const strained = configs.get(environmentId);
  const pressure = pressureOf(environmentId);
  const agent = hostPressureCulprit(pressure, thread.id);
  if (strained === undefined || pressure === undefined || agent === null) return null;

  const machines = [...configs].filter(([id, config]) => {
    const there = pressureOf(id);
    return (
      id !== environmentId &&
      input.connectionPhase(id) === "connected" &&
      offersLinkedEnvironments(config) &&
      input.links?.some(
        (link) =>
          link.environmentId === id && link.status === "reachable" && link.access !== "read-only",
      ) === true &&
      // A calm machine reports no pressure; one without the capability never does.
      config.environment.capabilities.hostPressure === true &&
      (there === undefined || worstHostPressureLevel(there) === "none")
    );
  });
  const [first] = machines;
  if (first === undefined) return null;

  const byMemory = hostPressureRanking(pressure) === "memory";
  const problem = byMemory ? "low on memory" : "overloaded CPU";
  const usage =
    byMemory || agent.cpuCores === null
      ? formatBytes(agent.memoryBytes)
      : `${agent.cpuCores} CPU ${agent.cpuCores === 1 ? "core" : "cores"}`;
  const names = machines.map(([, config]) => config.environment.label).join(", ");
  const move =
    machines.length === 1
      ? `Start a move to ${first[1].environment.label} (${first[0]}) with what is left to do, including anything that was cut off, so work continues there, then end your turn.`
      : `Start a move (machines with room: ${names}) so I can pick one in the card, include what is left to do and anything that was cut off so work continues there, then end your turn.`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- sent to the agent
  return `I stopped your turn because ${strained.environment.label} is struggling (${problem}) and this thread is using ${usage}. Do not restart work here, and stop any processes or background subagents you started that are still running. ${move}`;
}

type Command<Input, E> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, E>>;

/** What a failed ask leaves for the next try. */
export interface AskToMoveRetry {
  /** The thread was stopped, so a retry must not stop work resumed since. */
  readonly stopped: boolean;
  /**
   * The id to repeat, so the server answers from its receipt what it already did. Null once it
   * refused the command, since the receipt would refuse every repeat.
   */
  readonly messageId: MessageId | null;
}

export type AskToMoveOutcome =
  | { readonly kind: "asked" }
  | { readonly kind: "already-asking" }
  | {
      readonly kind: "failed";
      readonly title: string;
      readonly error: unknown;
      readonly retry: AskToMoveRetry;
    };

const asking = new Set<string>();

/**
 * Stops the thread first, since a message alone waits for the command that may be the strain. The
 * send releases follow-ups an earlier Stop held, which clients cannot see. A second press meanwhile
 * is dropped, since a second request would replace the move card.
 */
export async function askThreadToMove<E>(input: AskToMoveInput<E>): Promise<AskToMoveOutcome> {
  const key = scopedThreadKey(scopeThreadRef(input.thread.environmentId, input.thread.id));
  if (asking.has(key)) return { kind: "already-asking" };
  asking.add(key);
  try {
    return await stopThenAsk(input);
  } finally {
    asking.delete(key);
  }
}

interface AskToMoveInput<E> {
  readonly thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "runtimeMode" | "interactionMode"
  >;
  readonly request: string;
  readonly retry: AskToMoveRetry | undefined;
  readonly messageId: MessageId;
  readonly creationSource: NonNullable<StartThreadTurnInput["creationSource"]>;
  readonly interruptTurn: Command<InterruptThreadTurnInput, E>;
  readonly startTurn: Command<StartThreadTurnInput, E>;
}

async function stopThenAsk<E>(input: AskToMoveInput<E>): Promise<AskToMoveOutcome> {
  const { environmentId, id: threadId, runtimeMode, interactionMode } = input.thread;
  const messageId = input.retry?.messageId ?? input.messageId;
  const failed = (
    result: Extract<AtomCommandResult<unknown, E>, { _tag: "Failure" }>,
    title: string,
    stopped: boolean,
  ): AskToMoveOutcome => {
    const error = squashAtomCommandFailure(result);
    return {
      kind: "failed",
      title,
      // A dropped connection interrupts the command, which has no text worth showing.
      error: isAtomCommandInterrupted(result) ? undefined : error,
      retry: { stopped, messageId: isDispatchError(error) ? null : messageId },
    };
  };
  if (input.retry?.stopped !== true) {
    const stop = await input.interruptTurn({
      environmentId,
      input: { threadId, commandId: CommandId.make(`ask-to-move-stop:${messageId}`) },
    });
    if (stop._tag === "Failure") {
      return failed(stop, msg("Could not ask the agent to move"), false);
    }
  }
  const sent = await input.startTurn({
    environmentId,
    input: {
      commandId: CommandId.make(`ask-to-move:${messageId}`),
      creationSource: input.creationSource,
      threadId,
      message: { messageId, role: "user", text: input.request, attachments: [] },
      runtimeMode,
      interactionMode,
      // Steering a retry could cut into work resumed since.
      dispatchMode: "queue",
    },
  });
  return sent._tag === "Failure"
    ? failed(sent, msg("The thread was stopped, but asking its agent to move failed"), true)
    : { kind: "asked" };
}
