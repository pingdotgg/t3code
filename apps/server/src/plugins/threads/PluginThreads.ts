import { CommandId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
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

const threadStubs = {
  start: Effect.fn("PluginThreads.start")(() => unimplemented("ctx.threads.start")),
  send: Effect.fn("PluginThreads.send")(() => unimplemented("ctx.threads.send")),
  result: Effect.fn("PluginThreads.result")(() => unimplemented("ctx.threads.result")),
  interrupt: Effect.fn("PluginThreads.interrupt")(() => unimplemented("ctx.threads.interrupt")),
  releasePlugin: Effect.fn("PluginThreads.releasePlugin")(() => Effect.void),
};

const decodeOutputSchema = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json));
const waitSliceMs = Duration.toMillis(Duration.minutes(10));

class PluginThreadResultUnavailable extends Schema.TaggedError<
  PluginThreadResultUnavailable,
  { readonly brand: unique symbol }
>()("PluginThreadResultUnavailable", { threadId: ThreadId }) {
  override get message() {
    return `No matching turn was found for thread ${this.threadId}.`;
  }
}

class PluginDeactivated extends Schema.TaggedError<
  PluginDeactivated,
  { readonly brand: unique symbol }
>()("PluginDeactivated", { pluginId: Schema.String }) {
  override get message() {
    return "插件已停用";
  }
}

const make = Effect.gen(function* () {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const pending = new Map<
    string,
    { readonly deactivated: Deferred.Deferred<never, PluginDeactivated>; waiters: number }
  >();

  const releasePlugin = Effect.fn("PluginThreads.releasePlugin")(function* (pluginId: string) {
    const group = pending.get(pluginId);
    if (group === undefined) return;
    pending.delete(pluginId);
    yield* Deferred.fail(group.deactivated, new PluginDeactivated({ pluginId }));
  });

  const start: PluginThreads["Service"]["start"] = Effect.fn("PluginThreads.start")(
    function* (pluginId, input) {
      const hash = yield* digest.digest(
        Digest.sha256,
        new TextEncoder().encode(`${pluginId}:${input.key}`),
      );
      const id = `plugin:${Hex.encode(hash)}`;
      const projectId = ProjectId.make(input.projectId);
      const project = Option.getOrUndefined(yield* projects.getById(projectId));
      const defaults = resolveProjectSettings(
        yield* settings.getSettings,
        projectId,
        project,
      ).settings;
      const modelSelection =
        input.model ??
        resolveNewThreadModelSelection({
          defaultSelection: defaults.defaultModelSelection,
          fallbackSelection: defaults.fallbackModelSelection,
          providers: yield* providers.getProviders,
          settings: defaults,
          projectId,
          now: DateTime.toEpochMillis(yield* DateTime.now),
        }).selection;
      if (modelSelection === null) return yield* unimplemented("ctx.threads.start without a model");
      const outputSchema =
        input.outputSchema === undefined
          ? undefined
          : yield* decodeOutputSchema(input.outputSchema);
      const messageId = MessageId.make(id);
      const launched = yield* launches.launch({
        commandId: CommandId.make(id),
        threadId: ThreadId.make(id),
        projectId,
        title: input.title,
        titleRenamed: true,
        modelSelection,
        runtimeMode: defaults.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: input.workspace ?? { type: "root" },
        initialMessage: { messageId, text: input.prompt, attachments: [], outputSchema },
        createdBy: "system",
        creationSource: "server",
        pluginOrigin: { pluginId },
      });
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new PluginThreadResultUnavailable({ threadId: launched.threadId });
      }
      return { threadId: launched.threadId, turnId: run.id };
    },
  );

  const result: PluginThreads["Service"]["result"] = Effect.fn("PluginThreads.result")(
    function* (_pluginId, turn, _opts?: Parameters<Threads["result"]>[1]) {
      const threadId = ThreadId.make(turn.threadId);
      const runId = RunId.make(turn.turnId);
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null) return yield* new PluginThreadResultUnavailable({ threadId });

      const wait = threads.waitForThread({
        projectId: shell.projectId,
        threadId,
        runId,
        timeoutMs: waitSliceMs,
      });
      let waited = yield* wait;
      while (waited.timedOut) waited = yield* wait;
      const run = waited.run;
      if (run === null) return yield* new PluginThreadResultUnavailable({ threadId });
      if (run.status !== "completed")
        return yield* unimplemented("ctx.threads.result for an unsuccessful turn");

      const records = yield* threads.getThreadRecords(
        threadId,
        ["attempts", "messages", "turnItems"],
        {
          messageRoles: ["assistant"],
          messageRunIds: [run.id],
          turnItemRunId: run.id,
          turnItemTypes: ["assistant_message"],
        },
      );
      const lastReply = records.turnItems
        .filter((item) => item.type === "assistant_message")
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      const reply =
        records.messages.find((message) => message.id === lastReply?.messageId)?.text ??
        lastReply?.text ??
        records.messages.toSorted((left, right) =>
          DateTime.Order(right.updatedAt, left.updatedAt),
        )[0]?.text ??
        "";

      const { providerTurns } = yield* threads.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: records.attempts
          .filter((attempt) => attempt.runId === run.id)
          .map((attempt) => attempt.id),
      });
      let usage: PluginTurnResult["usage"];
      for (const { tokenUsage, turnTokenUsage } of providerTurns) {
        const inputTokens = turnTokenUsage?.inputTokens ?? tokenUsage?.inputTokens;
        const outputTokens = turnTokenUsage?.outputTokens ?? tokenUsage?.outputTokens;
        if (tokenUsage === undefined && inputTokens === undefined && outputTokens === undefined)
          continue;
        usage ??= { usedTokens: 0 };
        usage.usedTokens += tokenUsage?.usedTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0);
        if (inputTokens !== undefined) {
          usage.inputTokens = (usage.inputTokens ?? 0) + inputTokens;
        }
        if (outputTokens !== undefined) {
          usage.outputTokens = (usage.outputTokens ?? 0) + outputTokens;
        }
      }
      return {
        ending: "completed" as const,
        reply,
        ...(run.output === undefined ? {} : { output: run.output.value }),
        ...(usage === undefined ? {} : { usage }),
      };
    },
    (wait, _pluginId, _turn, opts) => {
      const signal = opts?.signal;
      if (signal === undefined) return wait;
      const abort = Effect.callback<never, Error>((resume) => {
        const onAbort = () =>
          resume(Effect.fail(new DOMException("Turn wait aborted.", "AbortError")));
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        return Effect.sync(() => signal.removeEventListener("abort", onAbort));
      });
      return Effect.raceFirst(abort, wait);
    },
    (wait, pluginId) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const group = pending.get(pluginId) ?? {
            deactivated: Deferred.makeUnsafe<never, PluginDeactivated>(),
            waiters: 0,
          };
          group.waiters += 1;
          pending.set(pluginId, group);
          return group;
        }),
        (group) => Effect.raceFirst(Deferred.await(group.deactivated), wait),
        (group) =>
          Effect.sync(() => {
            group.waiters -= 1;
            if (group.waiters === 0 && pending.get(pluginId) === group) pending.delete(pluginId);
          }),
      ),
  );

  return PluginThreads.of({ ...threadStubs, start, result, releasePlugin });
});

export const layer = Layer.effect(PluginThreads, make);
export const layerOffline = Layer.succeed(PluginThreads, threadStubs);
