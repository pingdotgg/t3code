import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { makeCopilotAdapter } from "./adapter.ts";
import {
  FakeCopilotRuntime,
  makeFakeCopilotAdapter,
  type FakeCopilotSession,
} from "./fakeCopilotSdk.ts";
import { COPILOT_PROVIDER, CopilotSdk, type CopilotMessageOptions } from "./sdk.ts";

const fixture = (onSend?: (session: FakeCopilotSession, message: CopilotMessageOptions) => void) =>
  Effect.gen(function* () {
    const runtime = new FakeCopilotRuntime();
    if (onSend !== undefined) runtime.onSend = onSend;
    return { runtime, adapter: yield* makeFakeCopilotAdapter(runtime) };
  });

const failWith = (data: Record<string, unknown>) => () =>
  fixture((session, message) => {
    session.readPrompt(message);
    session.emit("session.error", data);
    session.idle();
  });

AdapterContract.suite("CopilotAdapter", {
  driver: COPILOT_PROVIDER,
  defaultModel: "auto",
  layer: ProviderContinuationRequests.layer,
  idle: () => fixture(),
  basicTurn: () => fixture(),
  multiTurn: () => fixture(),
  interruptTurn: () => fixture((session, message) => session.readPrompt(message)),
  runtimeRequest: () =>
    fixture((session, message) => {
      session.readPrompt(message);
      session.emit("tool.execution_start", {
        toolCallId: "call-1",
        toolName: "bash",
        arguments: { command: "touch a" },
      });
      const promptRequest = {
        kind: "commands" as const,
        toolCallId: "call-1",
        fullCommandText: "touch a",
        intention: "Create a file",
        commandIdentifiers: ["touch"],
        canOfferSessionApproval: true,
      };
      const invocation = { sessionId: session.sessionId, requestId: "permission-1", promptRequest };
      void Promise.resolve(
        session.options.permissions?.onRequest?.(
          { ...promptRequest, kind: "shell" } as never,
          invocation as never,
        ),
      ).then((result) => {
        session.emit("tool.execution_complete", {
          toolCallId: "call-1",
          success: result?.kind === "approve-once",
          result: { content: "" },
        });
        session.say("Done");
        session.idle();
      });
    }),
  turnFailure: failWith({ errorType: "query", message: "The model refused the request." }),
  usageLimitFailure: failWith({ errorType: "quota", message: "You have no requests left." }),
  transportCrashMidTurn: () =>
    fixture((session, message) => session.readPrompt(message)).pipe(
      Effect.map(({ runtime, adapter }) => ({
        adapter,
        triggerCrash: Effect.sync(() => {
          runtime.dead = true;
        }).pipe(Effect.andThen(TestClock.adjust("5 seconds"))),
      })),
    ),
  hungOpen: () =>
    Effect.gen(function* () {
      const hanging = yield* Deferred.make<void>();
      const adapter = yield* makeCopilotAdapter({
        instanceId: ProviderInstanceId.make("copilot-test"),
        binaryPath: "copilot",
        environment: {},
      }).pipe(
        Effect.provideService(CopilotSdk, {
          open: () => Deferred.succeed(hanging, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      );
      return { adapter, awaitHanging: Deferred.await(hanging), timeoutAdvance: "31 seconds" };
    }),
  steerTurn: () =>
    fixture((session, message) => {
      if (!session.history.some((event) => event.type === "user.message"))
        return session.readPrompt(message);
      session.emit("user.message", {
        content: message.prompt,
        clientTurnId: message.clientTurnId,
        delivery: "steering",
      });
      session.say("Steered");
      session.idle();
    }),
  forkThread: () => fixture(),
  rollbackThread: () => fixture(),
});
