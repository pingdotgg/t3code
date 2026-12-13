import type { ProcessExit } from "@muse-code/sdk";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { MuseSettings } from "../settings.ts";
import { makeMuseAdapterV2 } from "./adapter.ts";
import type { MuseSdkHost } from "./sdk.ts";

const MUSE_DRIVER = ProviderDriverKind.make("muse");
const ENABLED_MUSE_SETTINGS = Schema.decodeSync(MuseSettings)({ enabled: true });

interface MuseContractController {
  readonly sessionId: string;
  readonly emit: (method: string, params: Record<string, unknown>) => void;
  readonly emitTextTurn: (turnId: string, text: string) => void;
  readonly crash: (exit: ProcessExit) => void;
}

interface MuseContractFakeOptions {
  readonly onTurnStart?: (ctx: {
    readonly turnId: string;
    readonly prompt: string;
    readonly controller: MuseContractController;
  }) => void;
  readonly onTurnInterrupt?: (ctx: {
    readonly turnId: string;
    readonly controller: MuseContractController;
  }) => void;
  readonly onTurnSteer?: (ctx: {
    readonly turnId: string;
    readonly text: string;
    readonly controller: MuseContractController;
  }) => void;
  readonly onApprovalDecide?: (ctx: {
    readonly params: Record<string, unknown>;
    readonly controller: MuseContractController;
  }) => void;
}

const musePlatformLayer = Layer.succeed(HostProcess.Platform, "linux");

const makeTestMuseAdapter = (options: MuseContractFakeOptions = {}) =>
  Effect.gen(function* () {
    let sessionId = "muse-session-contract-1";
    let commandCounter = 0;
    let turnCounter = 0;
    let itemCounter = 0;
    let activeTurnId: string | undefined;

    const notificationListeners = new Set<
      (notification: {
        readonly jsonrpc: "2.0";
        readonly method: string;
        readonly params?: Record<string, unknown>;
      }) => void
    >();
    let resolveClosed: (() => void) | undefined;
    let resolveExited: ((exit: ProcessExit) => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const exited = new Promise<ProcessExit>((resolve) => {
      resolveExited = resolve;
    });

    const controller: MuseContractController = {
      get sessionId() {
        return sessionId;
      },
      emit: (method, params) => {
        for (const listener of notificationListeners) {
          listener({ jsonrpc: "2.0", method, params: { sessionId, ...params } });
        }
      },
      emitTextTurn: (turnId, text) => {
        const itemId = `muse-item-${++itemCounter}`;
        controller.emit("item/started", {
          item: {
            itemId,
            kind: "agentMessage",
            revision: 1,
            status: "running",
            turnId,
            text: "",
          },
        });
        controller.emit("item/delta", { itemId, delta: text });
        controller.emit("item/completed", {
          item: {
            itemId,
            kind: "agentMessage",
            revision: 2,
            status: "completed",
            turnId,
            text,
          },
        });
        controller.emit("turn/completed", { turnId, terminal: "completed" });
      },
      crash: (exit) => {
        resolveClosed?.();
        resolveExited?.(exit);
      },
    };

    const scheduleMicrotask = (fn: () => void) => {
      queueMicrotask(fn);
    };

    const handleRpc = async (
      method: string,
      params: Record<string, unknown> = {},
      commandId?: string,
    ) => {
      switch (method) {
        case "session/start":
          if (typeof commandId === "string" && commandId.length > 0) {
            sessionId = commandId;
          } else if (typeof params["sessionId"] === "string" && params["sessionId"].length > 0) {
            sessionId = params["sessionId"];
          }
          return { session: { sessionId, modelId: null, activeTurnId: null } };
        case "session/resume":
          return {
            session: {
              sessionId: String(params["sessionId"] ?? sessionId),
              modelId: null,
              activeTurnId: null,
            },
          };
        case "session/setApprovalMode":
        case "session/setModel":
        case "session/close":
          return {};
        case "turn/start": {
          const turnId = commandId ?? `muse-turn-${++turnCounter}`;
          activeTurnId = turnId;
          const prompt = String(params["displayText"] ?? params["text"] ?? "");
          scheduleMicrotask(() => {
            if (options.onTurnStart !== undefined) {
              options.onTurnStart({ turnId, prompt, controller });
            } else {
              controller.emitTextTurn(turnId, `Reply to: ${prompt}`);
            }
          });
          return { turnId };
        }
        case "turn/interrupt": {
          const turnId = String(params["turnId"] ?? activeTurnId ?? "muse-turn-1");
          scheduleMicrotask(() => {
            if (options.onTurnInterrupt !== undefined) {
              options.onTurnInterrupt({ turnId, controller });
            } else {
              controller.emit("turn/completed", { turnId, terminal: "cancelled" });
            }
          });
          return {};
        }
        case "turn/steer": {
          const turnId = activeTurnId ?? "muse-turn-1";
          const text = String(params["text"] ?? "");
          scheduleMicrotask(() => {
            options.onTurnSteer?.({ turnId, text, controller });
          });
          return { turnId };
        }
        case "approval/decide": {
          scheduleMicrotask(() => {
            options.onApprovalDecide?.({ params, controller });
          });
          return {};
        }
        default:
          return {};
      }
    };

    const host: MuseSdkHost = {
      connection: {
        command: (method, params, commandOptions) =>
          handleRpc(
            method,
            (params as Record<string, unknown> | undefined) ?? {},
            (commandOptions as { readonly commandId?: string } | undefined)?.commandId,
          ) as never,
        request: (method, params) =>
          handleRpc(method, (params as Record<string, unknown> | undefined) ?? {}) as never,
        mintCommandId: () => `muse-cmd-${++commandCounter}`,
        onNotification: (listener) => {
          notificationListeners.add(listener);
          return () => {
            notificationListeners.delete(listener);
          };
        },
        onServerRequest: () => () => undefined,
        onProtocolError: () => () => undefined,
        closed,
      },
      initializeResult: {
        grantedCapabilities: ["sessions", "turns", "approvals"],
      },
      exited,
      close: async () => {
        resolveClosed?.();
        resolveExited?.({ code: 0, signal: null });
      },
    };

    const adapter = yield* makeMuseAdapterV2({
      instanceId: ProviderInstanceId.make("muse-contract"),
      settings: ENABLED_MUSE_SETTINGS,
      environment: {},
      createHost: async () => host,
    });

    return { adapter, controller };
  });

AdapterContract.suite("MuseAdapterV2", {
  driver: MUSE_DRIVER,
  defaultModel: "default",
  layer: musePlatformLayer,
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
        onTurnInterrupt: ({ turnId, controller }) => {
          controller.emit("turn/completed", { turnId, terminal: "cancelled" });
        },
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let recordedChoice: unknown;
      let approvalTurnId = "muse-turn-1";
      const { adapter } = yield* makeTestMuseAdapter({
        onTurnStart: ({ turnId, controller }) => {
          approvalTurnId = turnId;
          controller.emit("approval/requested", {
            approvalId: "muse-approval-1",
            sessionId: controller.sessionId,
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
        onApprovalDecide: ({ params, controller }) => {
          recordedChoice = params["choiceId"];
          controller.emit("approval/resolved", {
            approvalId: "muse-approval-1",
            decision: "approved",
          });
          controller.emitTextTurn(approvalTurnId, "Approved in Muse");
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
      onTurnStart: ({ turnId, controller }) => {
        controller.emit("turn/completed", {
          turnId,
          terminal: "failed",
          error: { message: "Muse upstream failure" },
        });
      },
    }),
  usageLimitFailure: () =>
    makeTestMuseAdapter({
      onTurnStart: ({ turnId, controller }) => {
        controller.emit("turn/completed", {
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
      const { adapter, controller } = yield* makeTestMuseAdapter({
        onTurnStart: () => {
          Deferred.doneUnsafe(started, Exit.void);
        },
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: Effect.sync(() => {
          controller.crash({ code: 1, signal: null });
        }),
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
        onTurnSteer: ({ turnId, text, controller }) => {
          controller.emitTextTurn(turnId, `Steered in Muse: ${text}`);
        },
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
});
