/**
 * Decisions from a fast model on the user's own subscription. A provider session belongs to a
 * thread, so it runs on an internal one that no client lists, used only to carry the asks.
 */
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type { DecisionSource, Situation, SourceEvent } from "./TandemDecisionSource.ts";
import {
  askText,
  firstAskText,
  isOrchestratorThread,
  ORCHESTRATOR_THREAD_PREFIX,
} from "./TandemRules.ts";

const THREAD_FILE = "tandem-orchestrator-thread";
/** While words change, the model is asked about this often. */
const PACE = Duration.seconds(1);
/** An answer slower than this sends speech to the Tandem thread. */
const TOO_SLOW = Duration.seconds(10);
/** The first ask also starts the provider. */
const TOO_SLOW_TO_START = Duration.seconds(30);
/** The provider lets an idle session go after about two minutes. */
const COLD_AFTER_MS = 110_000;
/** Each ask stays in the conversation, so a quiet moment after this many starts a fresh one. */
const FRESH_AFTER_ASKS = 60;
const QUIET = Duration.seconds(15);

const ENDED = new Set<OrchestrationV2RunStatus>([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

const CHOICES: ReadonlyArray<{
  readonly driver: string;
  readonly model: RegExp;
  readonly options?: ModelSelection["options"];
}> = [
  { driver: "claudeAgent", model: /haiku/i },
  { driver: "antigravity", model: /flash/i },
  {
    driver: "codex",
    model: /mini|luna/i,
    options: [{ id: "reasoningEffort", value: "low" }],
  },
];

/** The first fast model a signed-in subscription offers: Haiku, Gemini Flash, then a small GPT. */
const fastModel = (providers: ReadonlyArray<ServerProvider>): ModelSelection | undefined => {
  for (const choice of CHOICES) {
    for (const provider of providers) {
      if (
        provider.driver !== choice.driver ||
        !provider.enabled ||
        !provider.installed ||
        !isProviderAvailable(provider) ||
        provider.status === "error" ||
        provider.status === "disabled" ||
        provider.auth.status === "unauthenticated"
      ) {
        continue;
      }
      const fast = provider.models.filter(
        (model) => choice.model.test(model.slug) || choice.model.test(model.name),
      );
      const model = fast.find((candidate) => candidate.isLegacy !== true) ?? fast[0];
      if (model !== undefined) {
        return {
          instanceId: provider.instanceId,
          model: model.slug,
          ...(choice.options === undefined ? {} : { options: choice.options }),
        };
      }
    }
  }
  return undefined;
};

class FallbackError extends Schema.TaggedError<FallbackError>()("TandemFallbackError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class TandemFallback extends Context.Service<
  TandemFallback,
  {
    /** Starts deciding on what `situation` reads, until the scope closes. */
    readonly open: (
      situation: Effect.Effect<Situation>,
    ) => Effect.Effect<DecisionSource, never, Scope.Scope>;
  }
>()("t3/desktopControl/TandemFallbackSource/TandemFallback") {}

interface Ask {
  readonly received: Deferred.Deferred<void>;
  readonly done: Deferred.Deferred<void>;
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const threadFile = path.join(stateDir, THREAD_FILE);
  const uuid = random.uuidV4().pipe(Effect.orDie);

  const remember = (threadId: ThreadId) =>
    writeFileStringAtomically({ filePath: threadFile, contents: threadId }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.ignore,
    );
  /** The asks hold what was said, so a thread that is no longer used is deleted, not archived. */
  const discard = Effect.fn("TandemFallback.discard")(function* (threadId: ThreadId) {
    yield* threads
      .dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`tandem-orchestrator:delete:${yield* uuid}`),
        threadId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Tandem could not delete its orchestrator thread", { threadId, cause }),
        ),
      );
  });

  const launch = Effect.fn("TandemFallback.launch")(function* (text: string) {
    const modelSelection = fastModel(yield* providers.getProviders);
    if (modelSelection === undefined) {
      return yield* new FallbackError({
        reason: "No signed-in provider offers a fast model for Tandem.",
      });
    }
    const current = yield* settings.getSettings;
    const { projectId } = yield* folders.ensureScratchProject;
    const id = yield* uuid;
    const threadId = ThreadId.make(`${ORCHESTRATOR_THREAD_PREFIX}${id}`);
    yield* remember(threadId);
    yield* launches.launch({
      commandId: CommandId.make(`tandem-orchestrator:${id}`),
      threadId,
      projectId,
      title: "Tandem orchestrator",
      titleRenamed: true,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      internal: true,
      // It has one tool, so the user's own servers would only slow its start.
      toolOverrides: {
        mcpServers: Object.fromEntries(
          Object.keys(current.mcpServers).map((name) => [name, false] as const),
        ),
      },
      workspaceStrategy: { type: "root" },
      initialMessage: {
        messageId: MessageId.make(`tandem-orchestrator:${id}`),
        text: firstAskText(text),
        attachments: [],
      },
      createdBy: "system",
      creationSource: "server",
    });
    return threadId;
  });

  const open = Effect.fn("TandemFallback.open")(function* (situation: Effect.Effect<Situation>) {
    const scope = yield* Effect.scope;
    const events = yield* PubSub.unbounded<SourceEvent>();
    const thread = yield* Ref.make<ThreadId | undefined>(undefined);
    const inFlight = yield* Ref.make<Ask | undefined>(undefined);
    const asks = yield* Ref.make(0);
    const lastAskAt = yield* Ref.make(0);
    const urgent = yield* Ref.make(yield* Deferred.make<void>());
    const wake = yield* Queue.sliding<void>(1);

    yield* fs.readFileString(threadFile).pipe(
      Effect.flatMap((left) =>
        isOrchestratorThread(left.trim()) ? discard(ThreadId.make(left.trim())) : Effect.void,
      ),
      Effect.ignore,
      Effect.forkScoped,
    );

    const settle = Ref.getAndSet(inFlight, undefined).pipe(
      Effect.flatMap((ask) =>
        ask === undefined
          ? Effect.void
          : Effect.andThen(
              Deferred.succeed(ask.received, undefined),
              Deferred.succeed(ask.done, undefined),
            ),
      ),
      Effect.asVoid,
    );
    const drop = Effect.gen(function* () {
      const threadId = yield* Ref.getAndSet(thread, undefined);
      yield* Ref.set(asks, 0);
      if (threadId !== undefined) yield* discard(threadId);
    });
    const fail = Effect.fn("TandemFallback.fail")(function* (reason: string) {
      yield* settle;
      yield* drop;
      yield* Effect.logWarning("Tandem's fallback model could not decide", { reason });
      yield* PubSub.publish(events, { kind: "failed", reason });
    });

    const interrupt = Effect.fn("TandemFallback.interrupt")(function* (reason: string) {
      const threadId = yield* Ref.get(thread);
      if (threadId === undefined) return;
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (shell === null || shell.activeRunId === null) return;
      yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId: CommandId.make(`tandem-orchestrator:stop:${yield* uuid}`),
          reason,
        })
        .pipe(Effect.ignore);
    });

    const send = Effect.fn("TandemFallback.send")(function* (text: string, restart: boolean) {
      const threadId = yield* Ref.get(thread);
      if (threadId === undefined) return yield* Ref.set(thread, yield* launch(text));
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null) return yield* Ref.set(thread, yield* launch(text));
      const deliver = Effect.fn("TandemFallback.deliver")(function* (mode: "auto" | "restart") {
        const id = `tandem-orchestrator:${yield* uuid}`;
        yield* threads.sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text,
          attachments: [],
          mode,
          createdBy: "system",
          creationSource: "server",
        });
      });
      if (!restart) return yield* deliver("auto");
      // A provider still starting has no turn to restart, so this ask follows the one it has.
      yield* deliver("restart").pipe(
        Effect.catchTags({ ThreadManagementNoSteerableRunError: () => deliver("auto") }),
      );
    });

    const ask = Effect.fn("TandemFallback.ask")(function* () {
      const now = yield* situation;
      const starts = (yield* Ref.get(thread)) === undefined;
      const overtaken = (yield* Ref.get(inFlight)) !== undefined;
      yield* settle;
      const current: Ask = {
        received: yield* Deferred.make<void>(),
        done: yield* Deferred.make<void>(),
      };
      const startedAt = yield* Clock.currentTimeMillis;
      yield* Ref.set(inFlight, current);
      yield* Ref.set(lastAskAt, startedAt);
      yield* Ref.update(asks, (count) => count + 1);
      yield* PubSub.publish(events, { kind: "asked", heard: now.heard });
      yield* Deferred.await(current.received).pipe(
        Effect.timeoutOption(starts ? TOO_SLOW_TO_START : TOO_SLOW),
        Effect.flatMap((answered) =>
          Effect.gen(function* () {
            const endedAt = yield* Clock.currentTimeMillis;
            yield* Effect.logInfo("tandem.voice.ask").pipe(
              Effect.annotateLogs({
                rev: now.heard.rev,
                overtook: overtaken,
                answeredMs: endedAt - startedAt,
              }),
            );
            if (answered._tag === "None" && (yield* Ref.get(inFlight)) === current) {
              yield* interrupt("The answer took too long.");
              yield* fail("slow");
            }
          }),
        ),
        Effect.forkIn(scope),
      );
      yield* send(askText(now.packet), overtaken).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Tandem could not ask its fallback model", { cause }).pipe(
            Effect.andThen(fail("unavailable")),
          ),
        ),
      );
    });

    const paced = Effect.gen(function* () {
      const waiting = yield* Ref.get(inFlight);
      if (waiting !== undefined) yield* Deferred.await(waiting.done);
      const since = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastAskAt));
      yield* Effect.sleep(Duration.millis(Math.max(0, Duration.toMillis(PACE) - since)));
    });
    yield* Effect.gen(function* () {
      yield* Queue.take(wake);
      yield* Effect.raceFirst(paced, Deferred.await(yield* Ref.get(urgent)));
      yield* Ref.set(urgent, yield* Deferred.make<void>());
      yield* Queue.clear(wake);
      yield* ask();
    }).pipe(Effect.forever, Effect.forkScoped);

    // A turn that ends without the tool call decided nothing, which is `keep`.
    yield* orchestrator.streamDomainEvents.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type !== "run.updated" || !ENDED.has(event.payload.status)) return;
          if (event.payload.threadId !== (yield* Ref.get(thread))) return;
          if (event.payload.status === "failed") return yield* fail("failed");
          const shell = yield* threads
            .getThreadShell(event.payload.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (shell?.activeRunId == null) yield* settle;
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Tandem stopped following its fallback model", { cause }),
      ),
      Effect.forkScoped,
    );

    /** A long conversation costs more per ask, so a quiet moment swaps it for a fresh one. */
    const refresh = Effect.gen(function* () {
      const asked = yield* Ref.get(lastAskAt);
      if ((yield* Ref.get(asks)) < FRESH_AFTER_ASKS) return;
      yield* Effect.sleep(QUIET);
      if ((yield* Ref.get(lastAskAt)) !== asked) return;
      yield* drop;
      yield* Queue.offer(wake, undefined);
    });

    yield* Effect.addFinalizer(() => drop);
    return {
      path: "fallback",
      warm: Effect.gen(function* () {
        const idle = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastAskAt));
        if ((yield* Ref.get(thread)) === undefined || idle > COLD_AFTER_MS) {
          yield* Queue.offer(wake, undefined);
        }
      }),
      changed: Effect.fnUntraced(function* (now) {
        if (now) yield* Deferred.succeed(yield* Ref.get(urgent), undefined);
        yield* Queue.offer(wake, undefined);
      }),
      received: Ref.get(inFlight).pipe(
        Effect.flatMap((ask) =>
          ask === undefined ? Effect.void : Deferred.succeed(ask.received, undefined),
        ),
        Effect.asVoid,
      ),
      answered: settle.pipe(Effect.andThen(Effect.forkIn(refresh, scope)), Effect.asVoid),
      stop: interrupt("The user stopped Tandem.").pipe(Effect.andThen(settle)),
      events: Stream.fromPubSub(events),
    } satisfies DecisionSource;
  });

  return TandemFallback.of({ open });
});

export const layer = Layer.effect(TandemFallback, make);
