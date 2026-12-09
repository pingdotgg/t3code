import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type {
  PluginThreads as Threads,
  PluginTurn,
  PluginTurnRequest,
  PluginTurnResult,
} from "../contracts.ts";
import { unimplemented } from "../unimplemented.ts";

export class PluginThreads extends Context.Service<
  PluginThreads,
  {
    readonly start: (
      pluginId: string,
      input: Parameters<Threads["start"]>[0],
    ) => Effect.Effect<PluginTurn, Error>;
    readonly send: (
      pluginId: string,
      threadId: string,
      input: PluginTurnRequest,
    ) => Effect.Effect<PluginTurn, Error>;
    readonly result: (
      pluginId: string,
      turn: PluginTurn,
      opts?: { signal?: AbortSignal },
    ) => Effect.Effect<PluginTurnResult, Error>;
    readonly interrupt: (pluginId: string, turn: PluginTurn) => Effect.Effect<void, Error>;
    readonly releasePlugin: (pluginId: string) => Effect.Effect<void>;
  }
>()("t3/plugins/threads/PluginThreads") {}

export const layer = Layer.succeed(PluginThreads, {
  start: Effect.fn("PluginThreads.start")(() => unimplemented("ctx.threads.start")),
  send: Effect.fn("PluginThreads.send")(() => unimplemented("ctx.threads.send")),
  result: Effect.fn("PluginThreads.result")(() => unimplemented("ctx.threads.result")),
  interrupt: Effect.fn("PluginThreads.interrupt")(() => unimplemented("ctx.threads.interrupt")),
  releasePlugin: Effect.fn("PluginThreads.releasePlugin")(() => Effect.void),
});
