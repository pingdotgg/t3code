import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Struct from "effect/Struct";

import { collectAdapterEvents } from "./adapterEvents.ts";
import * as TestProviderHost from "./TestProviderHost.ts";

type RuntimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy;
type TurnInput = ProviderAdapter.ProviderAdapterV2TurnInput;
type OpenSessionInput = ProviderAdapter.ProviderAdapterV2OpenSessionInput;

export const testLayer = (options?: TestProviderHost.TestProviderHostOptions) =>
  Layer.mergeAll(
    IdAllocator.layer,
    McpProviderSessions.layer,
    TestProviderHost.layer(options),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

export const turnMessage = (
  text: string,
  overrides: Partial<TurnInput["message"]> = {},
): TurnInput["message"] => ({
  messageId: MessageId.make("message:adapter-harness:1"),
  text,
  attachments: [],
  createdBy: "user",
  creationSource: "web",
  ...overrides,
});

export interface OpenHarnessOptions extends Partial<
  Pick<
    OpenSessionInput,
    | "threadId"
    | "providerSessionId"
    | "modelSelection"
    | "initialTurnAllowsPromptSuggestions"
    | "promptSuggestions"
  >
> {
  readonly runtimePolicy?: Partial<RuntimePolicy>;
}

const MESSAGE_FIELDS = [
  "messageId",
  "attachments",
  "createdBy",
  "creationSource",
  "scheduledTaskId",
  "senderThreadId",
  "carriedSteerMessageIds",
] as const satisfies ReadonlyArray<keyof TurnInput["message"]>;

export interface StartTurnOptions
  extends
    Partial<Omit<TurnInput, "runtimePolicy" | "message" | "providerThread">>,
    Partial<Pick<TurnInput["message"], (typeof MESSAGE_FIELDS)[number]>> {
  readonly runtimePolicy?: Partial<RuntimePolicy>;
}

export type AdapterHarness = Effect.Success<ReturnType<typeof open>>;
export type ThreadHandle = Effect.Success<ReturnType<AdapterHarness["ensureThread"]>>;
export type TurnHandle = Effect.Success<ReturnType<ThreadHandle["startTurn"]>>;

/** Opens one adapter session in the current scope and drives it the way orchestration does. */
export const open = Effect.fn("AdapterHarness.open")(function* (
  adapter: ProviderAdapter.ProviderAdapterV2["Service"],
  options: OpenHarnessOptions = {},
) {
  const now = yield* DateTime.now;
  const defaultThreadId = options.threadId ?? ThreadId.make(`thread:harness:${adapter.driver}`);
  const providerSessionId =
    options.providerSessionId ?? ProviderSessionId.make(`session:harness:${adapter.driver}`);
  const defaultModelSelection: ModelSelection = options.modelSelection ?? {
    instanceId: adapter.instanceId ?? ProviderInstanceId.make(adapter.driver),
    model: "test-model",
  };
  const defaultRuntimePolicy: RuntimePolicy = {
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: process.cwd(),
    ...options.runtimePolicy,
  };
  const session = yield* adapter.openSession({
    threadId: defaultThreadId,
    providerSessionId,
    modelSelection: defaultModelSelection,
    runtimePolicy: defaultRuntimePolicy,
    initialTurnAllowsPromptSuggestions: options.initialTurnAllowsPromptSuggestions === true,
    ...(options.promptSuggestions === undefined
      ? {}
      : { promptSuggestions: options.promptSuggestions }),
  });
  const collected = yield* collectAdapterEvents(session);
  let threadCount = 0;

  const ensureThread = Effect.fn("AdapterHarness.ensureThread")(function* (
    threadOptions: {
      readonly threadId?: ThreadId;
      readonly title?: string;
      readonly modelSelection?: ModelSelection;
      readonly runtimePolicy?: Partial<RuntimePolicy>;
      readonly existingProviderThread?: OrchestrationV2ProviderThread;
    } = {},
  ) {
    threadCount += 1;
    const threadId =
      threadOptions.threadId ??
      (threadCount === 1 ? defaultThreadId : ThreadId.make(`${defaultThreadId}:${threadCount}`));
    const modelSelection = threadOptions.modelSelection ?? defaultModelSelection;
    const runtimePolicy = { ...defaultRuntimePolicy, ...threadOptions.runtimePolicy };
    const title = threadOptions.title ?? "Adapter harness thread";
    const { existingProviderThread } = threadOptions;
    let known: OrchestrationV2ProviderThread = yield* session.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
      providerSessionId,
      ...(threadOptions.title === undefined ? {} : { title }),
      ...(existingProviderThread === undefined ? {} : { existingProviderThread }),
    });
    let knownAt = collected.events().length;
    const currentProviderThread = () => {
      const events = collected.events();
      for (const event of events.slice(knownAt)) {
        if (event.type === "provider_thread.updated" && event.providerThread.id === known.id)
          known = event.providerThread;
      }
      knownAt = events.length;
      return known;
    };
    const appThread: TurnInput["appThread"] = {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId: ProjectId.make("project:adapter-harness"),
      title,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: runtimePolicy.runtimeMode,
      interactionMode: runtimePolicy.interactionMode,
      branch: null,
      worktreePath: runtimePolicy.cwd,
      activeProviderThreadId: known.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    let lastOrdinal = 0;
    let steerCount = 0;

    const startTurn = Effect.fn("AdapterHarness.startTurn")(function* (
      text: string,
      turnOptions: StartTurnOptions = {},
    ) {
      const ordinal = turnOptions.runOrdinal ?? lastOrdinal + 1;
      lastOrdinal = Math.max(lastOrdinal, ordinal);
      const input: TurnInput = {
        appThread,
        threadId,
        runId: RunId.make(`run:${threadId}:${ordinal}`),
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId: RunAttemptId.make(`attempt:${threadId}:${ordinal}`),
        rootNodeId: NodeId.make(`node:${threadId}:${ordinal}`),
        modelSelection,
        ...Struct.omit(turnOptions, MESSAGE_FIELDS),
        providerThread: currentProviderThread(),
        message: turnMessage(text, {
          messageId: MessageId.make(`message:${threadId}:${ordinal}`),
          ...Struct.pick(turnOptions, MESSAGE_FIELDS),
        }),
        runtimePolicy: { ...runtimePolicy, ...turnOptions.runtimePolicy },
      };
      yield* session.startTurn(input);

      const awaitStarted = () =>
        collected
          .awaitEventOf(
            "provider_turn.updated",
            (event) =>
              event.providerTurn.providerThreadId === input.providerThread.id &&
              event.providerTurn.runAttemptId === input.attemptId,
            `provider_turn.updated (attempt=${input.attemptId})`,
          )
          .pipe(Effect.map((event) => event.providerTurn));
      const providerTurnId = (explicit: ProviderTurnId | undefined) =>
        explicit === undefined
          ? awaitStarted().pipe(Effect.map((turn) => turn.id))
          : Effect.succeed(explicit);
      return {
        threadId,
        runId: input.runId,
        attemptId: input.attemptId,
        rootNodeId: input.rootNodeId,
        messageId: input.message.messageId,
        input,
        awaitStarted,
        awaitTerminal: () =>
          collected.awaitEventOf(
            "turn.terminal",
            (event) =>
              event.providerThreadId === input.providerThread.id &&
              event.runOrdinal === input.runOrdinal,
            `turn.terminal (thread=${threadId}, runOrdinal=${input.runOrdinal})`,
          ),
        interrupt: Effect.fn("AdapterHarness.interrupt")(function* (
          interruptOptions: {
            readonly providerTurnId?: ProviderTurnId;
            readonly requestRuntimeRestart?: boolean;
          } = {},
        ) {
          yield* session.interruptTurn({
            ...interruptOptions,
            providerThread: currentProviderThread(),
            providerTurnId: yield* providerTurnId(interruptOptions.providerTurnId),
          });
        }),
        steer: Effect.fn("AdapterHarness.steer")(function* (
          steerText: string,
          steerOptions: {
            readonly messageId?: MessageId;
            readonly providerTurnId?: ProviderTurnId;
            readonly appContext?: TurnInput["appContext"];
          } = {},
        ) {
          steerCount += 1;
          const messageId =
            steerOptions.messageId ?? MessageId.make(`message:${threadId}:steer:${steerCount}`);
          yield* session.steerTurn({
            threadId,
            runId: input.runId,
            providerThread: currentProviderThread(),
            providerTurnId: yield* providerTurnId(steerOptions.providerTurnId),
            message: turnMessage(steerText, { messageId }),
            ...Struct.pick(steerOptions, ["appContext"]),
          });
          return messageId;
        }),
      };
    });

    return {
      threadId,
      appThread,
      currentProviderThread,
      startTurn,
      turn: Effect.fn("AdapterHarness.turn")(function* (
        text: string,
        turnOptions?: StartTurnOptions,
      ) {
        const turn = yield* startTurn(text, turnOptions);
        return { turn, terminal: yield* turn.awaitTerminal() };
      }),
      fork: (
        forkOptions: {
          readonly providerTurnId?: ProviderTurnId;
        } = {},
      ) =>
        session.forkThread({
          sourceProviderThread: currentProviderThread(),
          sourceProviderTurns: collected
            .providerTurns()
            .filter((turn) => turn.providerThreadId === known.id),
          targetThreadId: ThreadId.make(`${threadId}:fork`),
          ...(forkOptions.providerTurnId === undefined
            ? {}
            : { providerTurnId: forkOptions.providerTurnId }),
        }),
    };
  });

  return { ...collected, adapter, session, defaultThreadId, ensureThread };
});
