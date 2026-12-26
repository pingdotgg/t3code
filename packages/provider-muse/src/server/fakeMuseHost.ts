import type { ProcessExit } from "@muse-code/sdk";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { MuseSettings } from "../settings.ts";
import { makeMuseAdapter, type MuseAdapterOptions } from "./adapter.ts";
import type { MuseItem } from "./protocol.ts";
import type { MuseSdkHost, MuseSdkHostOptions } from "./sdk.ts";

export const MUSE_DRIVER = ProviderDriverKind.make("muse");
export const ENABLED_MUSE_SETTINGS = Schema.decodeSync(MuseSettings)({ enabled: true });
export const MUSE_PLATFORM_LAYER = Layer.succeed(HostProcess.Platform, "linux");
export const MUSE_TEST_LAYER = AdapterHarness.testLayer();

interface NativeMuseCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly commandId?: string;
}

export function pendingPromise<A>() {
  let resolve!: (value: A) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<A>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export interface FakeMuseOptions {
  readonly idPrefix?: string;
  readonly defaultModelId?: string | null;
  readonly grantedCapabilities?: ReadonlyArray<string>;
  readonly autoReply?: boolean;
  readonly onTurnStart?: (ctx: {
    readonly turnId: string;
    readonly prompt: string;
    readonly fake: FakeMuse;
  }) => void;
  readonly onTurnInterrupt?: (ctx: { readonly turnId: string; readonly fake: FakeMuse }) => void;
  readonly onTurnSteer?: (ctx: {
    readonly turnId: string;
    readonly text: string;
    readonly fake: FakeMuse;
  }) => void;
  readonly onApprovalDecide?: (ctx: {
    readonly params: Record<string, unknown>;
    readonly fake: FakeMuse;
  }) => void;
}

export type FakeMuse = Effect.Success<ReturnType<typeof makeFakeMuse>>;

export const makeFakeMuse = Effect.fn("FakeMuse.make")(function* (options: FakeMuseOptions = {}) {
  const idPrefix = options.idPrefix ?? "native";
  const defaultModelId = options.defaultModelId ?? null;
  const requests = yield* Queue.unbounded<NativeMuseCall>();
  const calls: Array<NativeMuseCall> = [];
  const closed = pendingPromise<void>();
  const exited = pendingPromise<ProcessExit>();
  const closing = pendingPromise<void>();
  const listeners = new Set<Parameters<MuseSdkHost["connection"]["onNotification"]>[0]>();
  let sequence = 0;
  let itemCounter = 0;
  let sessionId = "";
  let activeTurnId: string | undefined;
  let closeCount = 0;
  let closeGate: Promise<void> | undefined;
  let onProcessExit: MuseSdkHostOptions["onProcessExit"];
  let history: ReadonlyArray<MuseItem> = [];
  const responses = new Map<
    string,
    Array<Promise<Record<string, unknown>> | Record<string, unknown> | Error>
  >();

  const emitRaw = (method: string, params: Record<string, unknown>) => {
    for (const listener of listeners) listener({ jsonrpc: "2.0", method, params });
  };
  const emitSync = (method: string, params: Record<string, unknown>) =>
    emitRaw(method, { sessionId, ...params });

  const respond = async (call: NativeMuseCall): Promise<Record<string, unknown>> => {
    calls.push(call);
    Queue.offerUnsafe(requests, call);
    if (["session/start", "session/resume", "session/read"].includes(call.method)) {
      const nextId = call.params.sessionId ?? call.commandId;
      if (typeof nextId === "string" && nextId.length > 0) sessionId = nextId;
    }
    const queued = responses.get(call.method)?.shift();
    if (queued instanceof Error) throw queued;
    if (queued) return queued;
    switch (call.method) {
      case "session/start":
      case "session/resume":
      case "session/read":
        return {
          session: { sessionId, modelId: defaultModelId, activeTurnId: null },
          history: { items: [...history] },
        };
      case "turn/start": {
        const turnId = call.commandId ?? `${idPrefix}-turn-${++sequence}`;
        activeTurnId = turnId;
        const prompt = String(call.params.displayText ?? call.params.text ?? "");
        if (options.onTurnStart !== undefined) {
          queueMicrotask(() => options.onTurnStart!({ turnId, prompt, fake }));
        } else if (options.autoReply) {
          queueMicrotask(() => fake.emitTextTurn(turnId, `Reply to: ${prompt}`));
        }
        return { turnId };
      }
      case "turn/interrupt": {
        const turnId = String(call.params.turnId ?? activeTurnId ?? `${idPrefix}-turn-1`);
        if (options.onTurnInterrupt !== undefined) {
          queueMicrotask(() => options.onTurnInterrupt!({ turnId, fake }));
        }
        return {};
      }
      case "turn/steer": {
        const turnId = String(call.params.expectedTurnId ?? activeTurnId ?? `${idPrefix}-turn-1`);
        if (options.onTurnSteer !== undefined) {
          queueMicrotask(() =>
            options.onTurnSteer!({ turnId, text: String(call.params.text ?? ""), fake }),
          );
        }
        return { turnId };
      }
      case "approval/decide":
        if (options.onApprovalDecide !== undefined) {
          queueMicrotask(() => options.onApprovalDecide!({ params: call.params, fake }));
        }
        return {};
      case "session/compact":
        return { status: "accepted" };
      default:
        return {};
    }
  };

  const host: MuseSdkHost = {
    connection: {
      mintCommandId: () => `${idPrefix}-${++sequence}`,
      // Cue's SDK overloads these by method, which leaves the parameters without a contextual type.
      command: ((
        method: string,
        params: Record<string, unknown>,
        commandOptions?: { readonly commandId?: string },
      ) =>
        respond({
          method,
          params,
          ...(commandOptions?.commandId ? { commandId: commandOptions.commandId } : {}),
        })) as MuseSdkHost["connection"]["command"],
      request: ((method: string, params: Record<string, unknown> = {}) =>
        respond({ method, params })) as MuseSdkHost["connection"]["request"],
      onNotification: (handler) => {
        listeners.add(handler);
        return () => void listeners.delete(handler);
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed: closed.promise,
    },
    initializeResult: { grantedCapabilities: [...(options.grantedCapabilities ?? [])] },
    exited: exited.promise,
    close: async () => {
      closeCount += 1;
      closing.resolve();
      await closeGate;
      closed.resolve();
      exited.resolve({ code: 0, signal: null });
    },
  };

  const fake = {
    host,
    calls,
    sessionId: () => sessionId,
    closeCount: () => closeCount,
    closing: closing.promise,
    observeProcessExit: (callback: MuseSdkHostOptions["onProcessExit"]) => {
      onProcessExit = callback;
    },
    exitProcess: () => Effect.sync(() => onProcessExit?.({ code: 1, signal: null })),
    holdClose: (gate: Promise<void>) => {
      closeGate = gate;
    },
    disconnect: (exit: ProcessExit = { code: 1, signal: null }) =>
      Effect.sync(() => {
        closed.resolve();
        exited.resolve(exit);
      }),
    setHistory: (items: ReadonlyArray<MuseItem>) => {
      history = items;
    },
    queueResponse: (
      method: string,
      result: Record<string, unknown> | Promise<Record<string, unknown>> | Error,
    ) => {
      responses.set(method, [...(responses.get(method) ?? []), result]);
    },
    emitSync,
    emit: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => emitSync(method, params)),
    emitHostWide: (method: string, params: Record<string, unknown>) =>
      Effect.sync(() => emitRaw(method, params)),
    emitTextTurn: (turnId: string, text: string) => {
      const itemId = `muse-item-${++itemCounter}`;
      emitSync("item/started", {
        item: { itemId, kind: "agentMessage", revision: 1, status: "running", turnId, text: "" },
      });
      emitSync("item/delta", { itemId, delta: text });
      emitSync("item/completed", {
        item: { itemId, kind: "agentMessage", revision: 2, status: "completed", turnId, text },
      });
      emitSync("turn/completed", { turnId, terminal: "completed" });
    },
    takeCall: Effect.fn("FakeMuse.takeCall")(function* (method: string) {
      while (true) {
        const call = yield* Queue.take(requests);
        if (call.method === method) return call;
      }
    }),
  };

  return fake;
});

export const openMuseHarness = Effect.fn("MuseTest.openHarness")(function* (
  fake: FakeMuse,
  options: {
    readonly instanceId?: ProviderInstanceId;
    readonly threadId?: ThreadId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
    readonly initialNativeThreadId?: string | undefined;
    readonly replacement?: FakeMuse;
    readonly existingProviderThread?: OrchestrationV2ProviderThread;
    readonly adapterOverrides?: Pick<
      MuseAdapterOptions,
      "createHost" | "nativeEventLogger" | "modelCatalog" | "continuationRequests" | "onUsageLimits"
    >;
  },
) {
  const instanceId = options.instanceId ?? options.modelSelection.instanceId;
  const threadId = options.threadId ?? ThreadId.make("thread-muse-test");
  const runtimePolicy = {
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    cwd: null,
    ...options.runtimePolicy,
  };
  let hostCount = 0;
  const adapter = yield* makeMuseAdapter({
    instanceId,
    settings: ENABLED_MUSE_SETTINGS,
    environment: { PATH: "/fake/bin" },
    createHost: async (hostOptions) => {
      const selected = hostCount++ === 0 ? fake : (options.replacement ?? fake);
      selected.observeProcessExit(hostOptions.onProcessExit);
      return selected.host;
    },
    ...options.adapterOverrides,
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make(`session-${instanceId}`),
    modelSelection: options.modelSelection,
    runtimePolicy,
    ...(options.initialNativeThreadId
      ? { initialNativeThreadId: options.initialNativeThreadId }
      : {}),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    modelSelection: options.modelSelection,
    runtimePolicy,
    ...(options.existingProviderThread
      ? { existingProviderThread: options.existingProviderThread }
      : {}),
  });
  return { adapter, harness, thread };
});
