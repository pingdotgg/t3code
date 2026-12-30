import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { PI_PROVIDER } from "./adapter.ts";
import { type FakePiOptions, makeFakePi, makeFakePiAdapter, pi } from "./fakePi.testkit.ts";

const CONTRACT_INSTANCE_ID = ProviderInstanceId.make("pi-contract");
const CONTRACT_SESSION_FILE = "/fake/.pi/agent/sessions/--workspace--/contract.jsonl";

const makePiContractFake = Effect.fn("PiContract.makeFake")(function* (
  options: Omit<
    FakePiOptions,
    "autoCompletePrompt" | "killExitsProcess" | "initialSessionFile"
  > = {},
) {
  const fake = yield* makeFakePi({
    ...options,
    autoCompletePrompt: true,
    killExitsProcess: true,
    initialSessionFile: CONTRACT_SESSION_FILE,
  });
  const adapter = yield* makeFakePiAdapter(fake, { instanceId: CONTRACT_INSTANCE_ID });
  return { adapter, fake };
});

AdapterContract.suite("PiAdapter", {
  driver: PI_PROVIDER,
  defaultModel: "default",
  idle: () => makePiContractFake(),
  basicTurn: () => makePiContractFake(),
  multiTurn: () => makePiContractFake(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter } = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          emit(pi.agentStart).pipe(Effect.andThen(Deferred.succeed(started, undefined))),
        onAbort: (emit) => emit(pi.settled(true)),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let confirmed: unknown;
      let respondedId: unknown;
      const { adapter } = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          Effect.gen(function* () {
            yield* emit(pi.agentStart);
            yield* emit(pi.confirm("pi-confirm-1", "Approve command?", "Run echo hello"));
          }),
        onExtensionUiResponse: (record, emit) =>
          Effect.gen(function* () {
            respondedId = record["id"];
            confirmed = record["confirmed"];
            if (respondedId !== "pi-confirm-1") return;
            yield* emit(pi.assistantEnd("Approved in Pi"));
            yield* emit(pi.agentEnd());
            yield* emit(pi.settled());
          }),
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            if (respondedId !== "pi-confirm-1" || confirmed !== true) {
              throw new Error(
                `expected Pi extension_ui_response id="pi-confirm-1" confirmed=true, got id=${String(respondedId)} confirmed=${String(confirmed)}`,
              );
            }
          }),
      };
    }),
  turnFailure: () =>
    makePiContractFake({
      onPrompt: (_record, emit) =>
        Effect.gen(function* () {
          yield* emit(pi.agentStart);
          yield* emit(pi.assistantError("Model failed"));
          yield* emit(pi.settled());
        }),
    }),
  usageLimitFailure: {
    unsupported: "PiAdapter classifies provider errors as provider_error rather than usage_limit",
  },
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter, fake } = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          emit(pi.agentStart).pipe(Effect.andThen(Deferred.succeed(started, undefined))),
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: fake.closeStdout,
      };
    }),
  hungOpen: () =>
    Effect.gen(function* () {
      const hanging = yield* Deferred.make<void>();
      const { adapter } = yield* makePiContractFake({ hangGetState: hanging });
      return {
        adapter,
        phase: "ensureThread" as const,
        awaitHanging: Deferred.await(hanging),
        timeoutAdvance: "61 seconds",
      };
    }),
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter, fake } = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          Effect.gen(function* () {
            fake.setStreaming(true);
            yield* emit(pi.agentStart);
            yield* Deferred.succeed(started, undefined);
          }),
        onSteer: (record, emit) =>
          Effect.gen(function* () {
            fake.setStreaming(false);
            yield* emit({
              type: "message_start",
              message: {
                role: "user",
                content: [{ type: "text", text: String(record["message"] ?? "") }],
              },
            });
            yield* emit(pi.assistantStart);
            yield* emit(pi.textDelta("Steered in Pi"));
            yield* emit(pi.assistantEnd("Steered in Pi"));
            yield* emit(pi.agentEnd());
            yield* emit(pi.settled());
          }),
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
      };
    }),
});
