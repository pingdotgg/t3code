/**
 * Decisions from a fast model on the user's own subscription, in a conversation the provider keeps
 * in memory: the asks hold what was said, which nothing may save.
 */
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { TandemAction, TandemIntentSlip } from "@t3tools/contracts/tandemSession";
import type { ProviderInstance, UnsavedChat } from "@t3tools/provider-core/server/driver";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import type { Answer, DecisionSource, Situation, SourceEvent } from "./TandemDecisionSource.ts";
import { askText, fallbackInstructions } from "./TandemRules.ts";

/** While words change, the model is asked about this often. */
const PACE = Duration.seconds(1);
/** An answer slower than this sends speech to the Tandem thread. */
const TOO_SLOW = Duration.seconds(10);
/** The first ask also starts the provider. */
const TOO_SLOW_TO_START = Duration.seconds(30);
/** Each ask stays in the conversation, so a quiet moment after this many starts a fresh one. */
const FRESH_AFTER_ASKS = 60;
const QUIET = Duration.seconds(15);
/** A provider process nobody talks to is let go after this. */
const IDLE = Duration.minutes(5);

const CHOICES: ReadonlyArray<{ readonly driver: string; readonly model: RegExp }> = [
  { driver: "claudeAgent", model: /haiku/i },
  { driver: "codex", model: /mini|luna/i },
];

/** The fast models signed-in subscriptions offer, best first: Haiku, then a small GPT. */
const fastModels = (providers: ReadonlyArray<ServerProvider>): ReadonlyArray<ModelSelection> =>
  CHOICES.flatMap((choice) =>
    providers.flatMap((provider) => {
      if (
        provider.driver !== choice.driver ||
        !provider.enabled ||
        !provider.installed ||
        !isProviderAvailable(provider) ||
        provider.status === "error" ||
        provider.status === "disabled" ||
        provider.auth.status === "unauthenticated"
      ) {
        return [];
      }
      const fast = provider.models.filter(
        (model) => choice.model.test(model.slug) || choice.model.test(model.name),
      );
      const model = fast.find((candidate) => candidate.isLegacy !== true) ?? fast[0];
      return model === undefined ? [] : [{ instanceId: provider.instanceId, model: model.slug }];
    }),
  );

const decode = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      actions: Schema.Array(TandemAction),
      slip: Schema.optionalKey(Schema.NullOr(TandemIntentSlip)),
    }),
  ),
);

/** What the model wrote, which may have words around the object. */
export const decodeAnswer = (text: string) =>
  decode(extractJsonObject(text)).pipe(
    // Some answers say "slip": null for none.
    Effect.map(({ actions, slip }) => ({ actions, ...(slip == null ? {} : { slip }) })),
  );

/** No signed-in provider offers a fast model that keeps speech unsaved, or none has loaded yet. */
export class NoFallbackModelError extends Schema.TaggedError<NoFallbackModelError>()(
  "TandemNoFallbackModelError",
  {},
) {}

class FallbackError extends Schema.TaggedError<FallbackError>()("TandemFallbackError", {
  reason: Schema.String,
}) {}

/** `model` is a catalog name, for telemetry. */
type FallbackChat = UnsavedChat & { readonly model?: string };

export type OpenedChat = Effect.Effect<
  FallbackChat,
  FallbackError | NoFallbackModelError | TextGenerationError,
  Scope.Scope
>;

export class TandemFallback extends Context.Service<
  TandemFallback,
  {
    /**
     * Starts deciding on what `situation` reads, until the scope closes. It is told whether the
     * model's chat is a new one, which knows nothing of the last.
     */
    readonly open: (
      situation: (fresh: boolean) => Effect.Effect<Situation>,
      decide: (answer: Answer) => Effect.Effect<void>,
    ) => Effect.Effect<DecisionSource, never, Scope.Scope>;
    /** A chat of its own with the same fast model. */
    readonly chat: (instructions: string) => OpenedChat;
  }
>()("t3/desktopControl/TandemFallbackSource/TandemFallback") {}

/** Never a provider's own text, which can quote what was said. */
const failureOf = (error: Effect.Error<OpenedChat>) =>
  error._tag === "TandemNoFallbackModelError"
    ? "no-model"
    : error._tag === "TandemFallbackError"
      ? error.reason
      : "provider-error";

/** Decides with the chat `openChat` gives, opening another when it goes stale. */
export const make = (
  openChat: (instructions: string) => OpenedChat,
  hasModel: Effect.Effect<boolean>,
  /** What its own chat goes by, read as one opens. */
  rules: Effect.Effect<string>,
) => {
  const open: TandemFallback["Service"]["open"] = Effect.fn("TandemFallback.open")(
    function* (situation, decide) {
      const events = yield* PubSub.unbounded<SourceEvent>();
      const wake = yield* Queue.sliding<void>(1);
      const urgent = yield* Ref.make(yield* Deferred.make<void>());
      const chatting = yield* Ref.make(false);
      const lacksModel = yield* Ref.make(false);
      const record = yield* TandemTelemetry.recorder;
      const recordFailure = (model?: string) => (error: Effect.Error<OpenedChat>) =>
        record("tandem.decision", {
          source: "fallback",
          model,
          outcome: "failed",
          reason: failureOf(error),
        });

      /** One question; false when newer words or Stop cut it off. */
      const ask = Effect.fn("TandemFallback.ask")(function* (chat: FallbackChat, first: boolean) {
        const now = yield* situation(first);
        yield* PubSub.publish(events, { kind: "asked", heard: now.heard });
        const startedAt = yield* Clock.currentTimeMillis;
        const text = yield* Effect.raceFirst(
          chat.ask(askText(now.packet)).pipe(
            Effect.timeoutOrElse({
              duration: first ? TOO_SLOW_TO_START : TOO_SLOW,
              orElse: () => Effect.fail(new FallbackError({ reason: "slow" })),
            }),
            Effect.asSome,
            Effect.tapError(recordFailure(chat.model)),
          ),
          Deferred.await(yield* Ref.get(urgent)).pipe(Effect.as(Option.none<string>())),
        );
        const answeredAt = yield* Clock.currentTimeMillis;
        yield* Effect.logInfo("tandem.voice.ask").pipe(
          Effect.annotateLogs({
            rev: now.heard.rev,
            overtaken: Option.isNone(text),
            answeredMs: answeredAt - startedAt,
          }),
        );
        const asked = {
          source: "fallback",
          model: chat.model,
          ms: answeredAt - startedAt,
          sinceSpeechMs: now.spokenAt === undefined ? undefined : answeredAt - now.spokenAt,
        };
        if (Option.isNone(text)) {
          yield* record("tandem.decision", { ...asked, outcome: "overtaken" });
          return false;
        }
        // An answer that can't be read decided nothing. Its text may quote what was said.
        const answer = yield* decodeAnswer(text.value).pipe(Effect.option);
        yield* record("tandem.decision", {
          ...asked,
          outcome: Option.isSome(answer) ? "decided" : "undecided",
        });
        if (Option.isSome(answer)) yield* decide(answer.value);
        else {
          yield* Effect.logWarning("Tandem could not read a decision");
          yield* PubSub.publish(events, { kind: "undecided" });
        }
        return true;
      });

      /** Talks to one provider process until it is stale, idle or gone. */
      const conversation = Effect.gen(function* () {
        const chat = yield* rules.pipe(
          Effect.flatMap(openChat),
          Effect.timeoutOrElse({
            duration: TOO_SLOW_TO_START,
            orElse: () => Effect.fail(new FallbackError({ reason: "slow" })),
          }),
          Effect.tapError(recordFailure()),
        );
        yield* Ref.set(chatting, true);
        let answered = 0;
        while (true) {
          // In this order, so an urgent change is either in this question or cuts it off.
          yield* Queue.clear(wake);
          yield* Ref.set(urgent, yield* Deferred.make<void>());
          const askedAt = yield* Clock.currentTimeMillis;
          const outcome = yield* Effect.result(ask(chat, answered === 0));
          if (outcome._tag === "Failure") {
            // A process that worked before gets a fresh start; a new one that fails won't do better.
            if (answered === 0 || outcome.failure._tag === "TandemFallbackError") {
              return yield* outcome.failure;
            }
            return yield* Queue.offer(wake, undefined);
          }
          if (outcome.success) answered += 1;
          const stale = answered >= FRESH_AFTER_ASKS;
          const next = yield* Queue.take(wake).pipe(Effect.timeoutOption(stale ? QUIET : IDLE));
          if (Option.isNone(next)) {
            if (stale) yield* Queue.offer(wake, undefined);
            return;
          }
          const since = (yield* Clock.currentTimeMillis) - askedAt;
          yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(Math.max(0, Duration.toMillis(PACE) - since))),
            Deferred.await(yield* Ref.get(urgent)),
          );
        }
      }).pipe(Effect.scoped, Effect.ensuring(Ref.set(chatting, false)));

      yield* Queue.take(wake).pipe(
        Effect.andThen(conversation),
        Effect.catch((error) => {
          const lacking = error._tag === "TandemNoFallbackModelError";
          const reason = lacking
            ? "No signed-in provider offers a fast model that keeps speech unsaved."
            : error._tag === "TandemFallbackError"
              ? error.reason
              : error.detail;
          return Effect.logWarning("Tandem's fallback model could not decide", { reason }).pipe(
            Effect.andThen(Ref.set(lacksModel, lacking)),
            Effect.andThen(PubSub.publish(events, { kind: "failed", reason })),
          );
        }),
        Effect.forever,
        Effect.forkScoped,
      );

      const cutOff = Ref.get(urgent).pipe(
        Effect.flatMap((waiting) => Deferred.succeed(waiting, undefined)),
        Effect.asVoid,
      );
      return {
        path: "fallback",
        warm: Ref.get(chatting).pipe(
          Effect.flatMap((ready) => (ready ? Effect.void : Queue.offer(wake, undefined))),
          Effect.asVoid,
        ),
        changed: Effect.fnUntraced(function* (now) {
          yield* Queue.offer(wake, undefined);
          if (now) yield* cutOff;
        }),
        // Cleared first, so a question that waits its turn isn't asked after Stop.
        stop: Queue.clear(wake).pipe(Effect.andThen(cutOff)),
        recovered: Effect.flatMap(Ref.get(lacksModel), (lacking) =>
          lacking ? hasModel : Effect.succeed(false),
        ),
        events: Stream.fromPubSub(events),
      } satisfies DecisionSource;
    },
  );

  return TandemFallback.of({ open, chat: openChat });
};

const makeLive = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;

  /** The first version kept its asks in a hidden thread; deleting it also purges its events. */
  const removeOldThread = Effect.gen(function* () {
    const file = path.join(stateDir, "tandem-orchestrator-thread");
    if (!(yield* fs.exists(file))) return;
    const left = (yield* fs.readFileString(file)).trim();
    if (left.startsWith("thread:tandem-orchestrator:")) {
      const threadId = ThreadId.make(left);
      if ((yield* threads.getThreadShell(threadId)) !== null) {
        yield* threads.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`tandem-orchestrator:delete:${threadId}`),
          threadId,
        });
      }
    }
    yield* fs.remove(file);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Tandem could not delete its old orchestrator thread", { cause }),
    ),
  );

  /** The best fast model there is now, with the provider that has it. */
  const best = Effect.gen(function* () {
    for (const modelSelection of fastModels(yield* providers.getProviders)) {
      const instance: ProviderInstance | undefined = yield* instances.getInstance(
        modelSelection.instanceId,
      );
      if (instance?.openUnsavedChat !== undefined) {
        return { modelSelection, open: instance.openUnsavedChat };
      }
    }
    return undefined;
  });
  const openChat = Effect.fn("TandemFallback.openChat")(function* (instructions: string) {
    const found = yield* best;
    if (found === undefined) return yield* new NoFallbackModelError();
    const { modelSelection } = found;
    const chat = yield* found.open({ modelSelection, instructions });
    return { ...chat, model: modelSelection.model };
  });

  yield* Effect.forkScoped(removeOldThread);
  return make(
    openChat,
    Effect.map(best, (found) => found !== undefined),
    Effect.map(ServerSettings.problemReportsOn(settings), fallbackInstructions),
  );
});

export const layer = Layer.effect(TandemFallback, makeLive);
