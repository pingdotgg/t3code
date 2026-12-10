import { TopicPage, type PluginBotBus, type PluginBots } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  BotConversations,
  BotRegistry,
  BotRunService,
  TemplateLoader,
  TopicBus,
} from "../contract/services.ts";

type Capabilities = { readonly bus: PluginBotBus; readonly bots: PluginBots };
export type Factory = (pluginId: string, scope: Scope.Scope) => Capabilities;

const decodePage = Schema.decodeUnknownEffect(TopicPage);

export const make = Effect.gen(function* () {
  const registry = yield* BotRegistry;
  const templates = yield* TemplateLoader;
  const runs = yield* BotRunService;
  const conversations = yield* BotConversations;
  const topics = yield* TopicBus;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const runFork = Effect.runForkWith(context);

  return ((pluginId, scope) => {
    const source = { kind: "plugin", pluginId } as const;
    return {
      bus: {
        publish: (topic, payload, opts) =>
          runPromise(
            topics
              .emit(source, {
                topic,
                payload,
                ...(opts?.dedupeKey === undefined ? {} : { dedupeKey: opts.dedupeKey }),
              })
              .pipe(Effect.map(({ message }) => message)),
          ),
        subscribe: (topic, handler) => {
          const fiber = runFork(
            topics.subscribe(topic).pipe(
              Stream.runForEach((message) =>
                Effect.tryPromise({
                  try: async () => handler(message),
                  catch: () => "handler failed" as const,
                }).pipe(
                  Effect.catch(() =>
                    Effect.logWarning("Refresh plugin topic handler failed", { pluginId, topic }),
                  ),
                ),
              ),
            ),
          ).pipe(Fiber.runIn(scope));
          return () => {
            runFork(Fiber.interrupt(fiber));
          };
        },
        read: (topic, page) =>
          runPromise(
            decodePage({ ...page, limit: page?.limit ?? 100 }).pipe(
              Effect.flatMap((page) => topics.read(topic, page)),
            ),
          ),
      },
      bots: {
        list: () => runPromise(registry.list()),
        openConversation: (botId) =>
          runPromise(conversations.open(botId).pipe(Effect.map(({ threadId }) => ({ threadId })))),
        importTemplate: (dir) => runPromise(templates.importDir(dir)),
        create: (input) => runPromise(registry.create(input, source)),
        setEnabled: (botId, enabled) => runPromise(registry.setEnabled(botId, enabled)),
        runNow: (botId, input) => runPromise(runs.trigger(botId, source, input)),
        getRun: (runId) => runPromise(runs.get(runId)),
      },
    };
  }) satisfies Factory;
});

const offlineError = () => new Error("Plugin Bot capabilities require a running Refresh server.");
const unavailable = () => Promise.reject(offlineError());

export const offline: Factory = () => ({
  bus: {
    publish: unavailable,
    subscribe: () => {
      throw offlineError();
    },
    read: unavailable,
  },
  bots: {
    list: unavailable,
    openConversation: unavailable,
    importTemplate: unavailable,
    create: unavailable,
    setEnabled: unavailable,
    runNow: unavailable,
    getRun: unavailable,
  },
});
