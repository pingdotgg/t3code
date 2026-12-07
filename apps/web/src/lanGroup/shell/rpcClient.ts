import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { subscribe } from "@t3tools/client-runtime/rpc";
import {
  type AtomCommand,
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type LanGroupId,
  LanGroupRequestId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { type LanGroupClient, newLanGroupRequestId } from "../client/LanGroupClient";
import { createGroupItemForwarder, type RpcGroupSignal } from "./rpcGroupItems";

const RETRY_AFTER = Duration.seconds(2);

/** Each time this app loses its connection to its own server. */
const sessionLosses: Stream.Stream<
  RpcGroupSignal,
  never,
  EnvironmentSupervisor.EnvironmentSupervisor
> = Stream.unwrap(
  EnvironmentSupervisor.EnvironmentSupervisor.pipe(
    Effect.map((supervisor) => SubscriptionRef.changes(supervisor.session)),
  ),
).pipe(
  Stream.filter(Option.isNone),
  Stream.map((): RpcGroupSignal => ({ type: "session-lost" })),
);

const commands = {
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "lan-group:create",
    tag: WS_METHODS.lanGroupCreate,
  }),
  join: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "lan-group:join",
    tag: WS_METHODS.lanGroupJoin,
  }),
  leave: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "lan-group:leave",
    tag: WS_METHODS.lanGroupLeave,
  }),
  command: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "lan-group:command",
    tag: WS_METHODS.lanGroupCommand,
  }),
  updatePersonalAi: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "lan-group:personal-ai:update",
    tag: WS_METHODS.lanGroupPersonalAiUpdate,
  }),
  decidePersonalAi: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "lan-group:personal-ai:decide",
    tag: WS_METHODS.lanGroupPersonalAiDecide,
  }),
  answerPersonalAi: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "lan-group:personal-ai:answer",
    tag: WS_METHODS.lanGroupPersonalAiAnswer,
  }),
};

/** Runs one command on this app's primary environment; rejects with the server's error. */
async function run<I, A, E>(
  command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: I }, A, E>,
  input: I,
): Promise<A> {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) throw new Error(m(msg("This app is not connected to its server.")));
  const result = await runAtomCommand(
    appAtomRegistry,
    command,
    { environmentId, input },
    { reportFailure: false },
  );
  if (result._tag === "Success") return result.value;
  if (isAtomCommandInterrupted(result)) throw new Error(m(msg("The request was cancelled.")));
  const failure = squashAtomCommandFailure(result);
  throw failure instanceof Error ? failure : new Error(String(failure));
}

/**
 * Follows one stream on the primary environment while mounted. The stream resubscribes on a new
 * session and after an expected failure, so a group page catches up with a fresh snapshot.
 */
function follow<A, E>(
  open: () => Stream.Stream<A, E, EnvironmentSupervisor.EnvironmentSupervisor>,
  onValue: (value: A) => void,
  onFailure: (error: unknown) => void,
): () => void {
  const atom = connectionAtomRuntime.atom((get) => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null) return Effect.never;
    return followStreamInEnvironment(environmentId, Stream.suspend(open)).pipe(
      Stream.runForEach((value) => Effect.sync(() => onValue(value))),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          if (!Cause.hasInterruptsOnly(cause)) onFailure(Cause.squash(cause));
        }),
      ),
    );
  });
  return appAtomRegistry.mount(atom);
}

const reportingRetry = (onFailure: (error: unknown) => void) => ({
  onExpectedFailure: (cause: Cause.Cause<unknown>) =>
    Effect.sync(() => onFailure(Cause.squash(cause))),
  retryExpectedFailureAfter: RETRY_AFTER,
});

/** The desktop client: this app's own T3 server, which reaches the group host for it. */
export function createRpcLanGroupClient(): LanGroupClient {
  const ignore = () => undefined;
  return {
    kind: "rpc",
    subscribeList: (onValue, onError = ignore) =>
      follow(
        () => subscribe(WS_METHODS.lanGroupList, {}, reportingRetry(onError)),
        onValue,
        onError,
      ),
    subscribeGroup: (groupId: LanGroupId, onItem, onError = ignore) => {
      const forward = createGroupItemForwarder(onItem);
      const failed = (error: unknown) => {
        forward({ type: "failed" });
        onError(error);
      };
      return follow(
        () =>
          Stream.merge(
            sessionLosses,
            subscribe(WS_METHODS.lanGroupSubscribe, { groupId }, reportingRetry(failed)).pipe(
              Stream.map((item): RpcGroupSignal => ({ type: "item", item })),
            ),
          ),
        forward,
        failed,
      );
    },
    command: (groupId, command, requestId = newLanGroupRequestId()) =>
      run(commands.command, { groupId, requestId: LanGroupRequestId.make(requestId), command }),
    create: (input) => run(commands.create, input),
    join: (input) => run(commands.join, input),
    leave: async (groupId) => {
      await run(commands.leave, { groupId });
    },
    subscribePersonalAi: (onValue, onError = ignore) =>
      follow(
        () => subscribe(WS_METHODS.lanGroupPersonalAiSubscribe, {}, reportingRetry(onError)),
        onValue,
        onError,
      ),
    updatePersonalAi: (settings) => run(commands.updatePersonalAi, settings),
    decidePersonalAi: async (input) => {
      await run(commands.decidePersonalAi, input);
    },
    answerPersonalAi: async (input) => {
      await run(commands.answerPersonalAi, input);
    },
  };
}
