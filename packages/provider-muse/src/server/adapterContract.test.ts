import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { makeMuseAdapter } from "./adapter.ts";
import {
  ENABLED_MUSE_SETTINGS,
  MUSE_DRIVER,
  MUSE_PLATFORM_LAYER,
  makeFakeMuse,
  type FakeMuseOptions,
} from "./fakeMuseHost.ts";

const makeTestMuseAdapter = Effect.fn("MuseContract.makeAdapter")(function* (
  options: FakeMuseOptions = {},
) {
  const fake = yield* makeFakeMuse({
    idPrefix: "muse-contract",
    grantedCapabilities: ["sessions", "turns", "approvals"],
    autoReply: options.onTurnStart === undefined,
    ...options,
  });
  const adapter = yield* makeMuseAdapter({
    instanceId: ProviderInstanceId.make("muse-contract"),
    settings: ENABLED_MUSE_SETTINGS,
    environment: {},
    createHost: async () => fake.host,
  });
  return { adapter, fake };
});

AdapterContract.suite("MuseAdapter", {
  driver: MUSE_DRIVER,
  defaultModel: "default",
  layer: MUSE_PLATFORM_LAYER,
  idle: () => makeTestMuseAdapter(),
  basicTurn: () => makeTestMuseAdapter(),
  multiTurn: () => makeTestMuseAdapter(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestMuseAdapter({
        onTurnStart: () => {
          Deferred.doneUnsafe(started, Exit.void);
        },
        onTurnInterrupt: ({ turnId, fake }) => {
          fake.emitSync("turn/completed", { turnId, terminal: "cancelled" });
        },
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let recordedChoice: unknown;
      let approvalTurnId = "muse-turn-1";
      const { adapter } = yield* makeTestMuseAdapter({
        onTurnStart: ({ turnId, fake }) => {
          approvalTurnId = turnId;
          fake.emitSync("approval/requested", {
            approvalId: "muse-approval-1",
            sessionId: fake.sessionId(),
            turnId,
            toolName: "bash",
            rawArgs: '{"command":"echo hello"}',
            currentRequirementId: { approvalId: "muse-approval-1", sourceIndex: 0 },
            availableChoices: [
              { choiceId: "allow-once", label: "Allow", decision: "approved", scope: "once" },
              { choiceId: "deny-once", label: "Deny", decision: "denied", scope: "once" },
            ],
            subject: { kind: "command", command: "echo hello" },
          });
        },
        onApprovalDecide: ({ params, fake }) => {
          recordedChoice = params["choiceId"];
          fake.emitSync("approval/resolved", {
            approvalId: "muse-approval-1",
            decision: "approved",
          });
          fake.emitTextTurn(approvalTurnId, "Approved in Muse");
        },
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            if (recordedChoice !== "allow-once") {
              throw new Error(`expected Muse choiceId "allow-once", got ${String(recordedChoice)}`);
            }
          }),
      };
    }),
  turnFailure: () =>
    makeTestMuseAdapter({
      onTurnStart: ({ turnId, fake }) => {
        fake.emitSync("turn/completed", {
          turnId,
          terminal: "failed",
          error: { message: "Muse upstream failure" },
        });
      },
    }),
  usageLimitFailure: () =>
    makeTestMuseAdapter({
      onTurnStart: ({ turnId, fake }) => {
        fake.emitSync("turn/completed", {
          turnId,
          terminal: "failed",
          error: {
            message: "HTTP 429 quota exceeded",
            quota: { resetsAtMs: 1_800_000_000_000 },
          },
        });
      },
    }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter, fake } = yield* makeTestMuseAdapter({
        onTurnStart: () => {
          Deferred.doneUnsafe(started, Exit.void);
        },
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: fake.disconnect({ code: 1, signal: null }),
      };
    }),
  hungOpen: {
    unsupported: "Muse startup timeout is enforced inside createMuseSdkHost's Promise handshake",
  },
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestMuseAdapter({
        onTurnStart: () => {
          Deferred.doneUnsafe(started, Exit.void);
        },
        onTurnSteer: ({ turnId, text, fake }) => {
          fake.emitTextTurn(turnId, `Steered in Muse: ${text}`);
        },
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
});
