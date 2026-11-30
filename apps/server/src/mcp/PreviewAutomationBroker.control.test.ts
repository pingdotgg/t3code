import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";

const scope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("env-1"),
  requestNamespace: "sess-1",
  client: undefined,
  issuedAt: 1,
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "sess-1",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  capabilities: new Set(["preview"]),
};

describe("PreviewAutomationBroker Take-the-Wheel control", () => {
  it.effect(
    "refuses agent preview actions while human holds control and requires fresh snapshot after release",
    () =>
      Effect.gen(function* () {
        const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;

        const taken = yield* broker.takeControl({
          environmentId: scope.environmentId,
          threadId: scope.thread.threadId,
        });
        expect(taken.holder).toBe("human");

        const refusedWhileDriving = yield* Effect.exit(
          broker.invoke({
            scope,
            operation: "click",
            input: { action: "click" },
          }),
        );
        expect(Exit.isFailure(refusedWhileDriving)).toBe(true);
        if (Exit.isFailure(refusedWhileDriving)) {
          expect(String(refusedWhileDriving.cause)).toContain("A human controls this browser tab");
        }

        const released = yield* broker.releaseControl({
          environmentId: scope.environmentId,
          threadId: scope.thread.threadId,
          humanNote: "Signed in to staging",
        });
        expect(released.holder).toBe("agent");
        expect(released.requiresFreshSnapshot).toBe(true);
        expect(released.humanNote).toBe("Signed in to staging");

        // Mutating action before fresh snapshot is still refused.
        const refusedBeforeSnapshot = yield* Effect.exit(
          broker.invoke({
            scope,
            operation: "click",
            input: { action: "click" },
          }),
        );
        expect(Exit.isFailure(refusedBeforeSnapshot)).toBe(true);

        // A failed snapshot must NOT clear requiresFreshSnapshot (prevents stale-DOM bypass).
        const failedSnapshot = yield* Effect.exit(
          broker.invoke({
            scope,
            operation: "snapshot",
            input: {},
          }),
        );
        expect(Exit.isFailure(failedSnapshot)).toBe(true);
        if (Exit.isFailure(failedSnapshot)) {
          expect(String(failedSnapshot.cause)).not.toContain("A human controls this browser tab");
        }
        const stateAfterFailedSnapshot = yield* broker.getControlState({
          environmentId: scope.environmentId,
          threadId: scope.thread.threadId,
        });
        expect(stateAfterFailedSnapshot.requiresFreshSnapshot).toBe(true);
        const stillRefusedClick = yield* Effect.exit(
          broker.invoke({
            scope,
            operation: "click",
            input: { action: "click" },
          }),
        );
        expect(Exit.isFailure(stillRefusedClick)).toBe(true);
        if (Exit.isFailure(stillRefusedClick)) {
          expect(String(stillRefusedClick.cause)).toContain("A human controls this browser tab");
        }

        // Release note is bounded to 1000 characters.
        const longReleased = yield* broker.releaseControl({
          environmentId: scope.environmentId,
          threadId: scope.thread.threadId,
          humanNote: "x".repeat(2500),
        });
        expect(longReleased.humanNote?.length).toBe(1000);
      }).pipe(Effect.provide(PreviewAutomationBroker.layer.pipe(Layer.provide(NodeCrypto.layer)))),
  );
});
