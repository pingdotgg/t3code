import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentReadAloud,
  createReadAloudController,
  type ReadAloudState,
} from "@t3tools/client-runtime/read-aloud";
import {
  cancelSpeechSynthesisModelDownload,
  downloadSpeechSynthesisModel,
  finishOpenRouterSignIn,
  getOpenRouterSignInStatus,
  getSpeechSynthesisModels,
  linkSpeechSynthesisModels,
  removeSpeechSynthesisModel,
  speakSpeechMath,
  startOpenRouterSignIn,
} from "@t3tools/client-runtime/voice-input";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EnvironmentId,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import type { SpeakMath } from "@t3tools/shared/read-aloud";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import type { M } from "gt-i18n";

import { currentLocale, messagesFor } from "../i18n/messages.ts";
import { createReadAloudHighlight, type ReadAloudAway } from "../lib/readAloud/highlight.ts";
import { audioPlayback, systemPlayback } from "../lib/readAloud/playback.ts";
import * as Environments from "./Environments.ts";
import * as SettingsCoreApi from "./SettingsCoreApi.ts";

export type ReadAloudController = ReturnType<typeof createReadAloudController>;
export type ReadAloudHighlighter = ReturnType<typeof createReadAloudHighlight>;
export type { ReadAloudAway, ReadAloudState };

/** A request to the read-aloud environment failed, or it is not connected. */
export class ReadAloudRequestError extends Schema.TaggedError<ReadAloudRequestError>()(
  "ReadAloudRequestError",
  { environmentId: EnvironmentId, cause: Schema.Defect() },
) {
  override get message(): string {
    return this.cause instanceof Error && this.cause.message
      ? this.cause.message
      : "The read-aloud environment could not be reached.";
  }
}

export type ReadAloudModelAction = "download" | "cancel" | "remove";

/**
 * apps/web's speech/readAloud: one read-aloud controller for the app, its browser player, and
 * the highlight that follows it in replies; plus the read-aloud environment's model and sign-in
 * requests for Settings.
 */
export class ReadAloud extends Context.Service<
  ReadAloud,
  {
    readonly controller: ReadAloudController;
    readonly highlight: ReadAloudHighlighter;
    /** What is being read, and how; the latest, then each change. */
    readonly state: Stream.Stream<ReadAloudState>;
    /** How loud the reply being read plays, from 0 to 1, while something listens. */
    readonly level: Stream.Stream<number>;
    /** Which way the word being read is scrolled out of view, if it is. */
    readonly away: Stream.Stream<ReadAloudAway>;
    /** Loads the environment's local model ahead of playback, at most once in a while. */
    readonly warm: (settings: ReadAloudSettings) => Effect.Effect<void>;
    readonly catalog: (
      environmentId: EnvironmentId,
      provider: SpeechSynthesisProvider,
    ) => Effect.Effect<SpeechSynthesisCatalog, ReadAloudRequestError>;
    readonly changeModel: (
      environmentId: EnvironmentId,
      action: ReadAloudModelAction,
      modelId: string,
    ) => Effect.Effect<SpeechSynthesisCatalog, ReadAloudRequestError>;
    readonly linkModels: (
      environmentId: EnvironmentId,
      path: string,
    ) => Effect.Effect<void, ReadAloudRequestError>;
    readonly startOpenRouterSignIn: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<
      { readonly authorizationUrl: string; readonly state: string; readonly pasteCode: boolean },
      ReadAloudRequestError
    >;
    readonly openRouterSignInStatus: (
      environmentId: EnvironmentId,
      state: string,
    ) => Effect.Effect<
      "pending" | "signed-in" | "rejected" | "unavailable" | "expired",
      ReadAloudRequestError
    >;
    readonly finishOpenRouterSignIn: (
      environmentId: EnvironmentId,
      state: string,
      code: string,
    ) => Effect.Effect<void, ReadAloudRequestError>;
  }
>()("@t3tools/web-effect/services/ReadAloud") {}

/** A controller's listeners as streams, for the service and its test stand-ins. */
export const controllerStreams = (
  controller: ReadAloudController,
  highlight: ReadAloudHighlighter,
) => ({
  state: Stream.callback<ReadAloudState>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const publish = () => Queue.offerUnsafe(queue, controller.getSnapshot());
        publish();
        return controller.subscribe(publish);
      }),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  ),
  level: Stream.callback<number>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => controller.subscribeLevel((level) => Queue.offerUnsafe(queue, level))),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  ),
  away: Stream.callback<ReadAloudAway>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const publish = () => Queue.offerUnsafe(queue, highlight.away());
        publish();
        return highlight.subscribeAway(publish);
      }),
      (unsubscribe) => Effect.sync(unsubscribe),
    ),
  ),
});

const make = Effect.gen(function* () {
  const environments = yield* Environments.Environments;
  const settingsApi = yield* SettingsCoreApi.SettingsCoreApi;
  const http = yield* HttpClient.HttpClient;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  // The latest client settings, which math speech reads as apps/web's getClientSettings.
  let client = { mathRenderingEnabled: true, readAloud: DEFAULT_READ_ALOUD_SETTINGS };
  yield* settingsApi.clientSettings.pipe(
    Stream.runForEach((next) =>
      Effect.sync(() => {
        client = next;
      }),
    ),
    Effect.forkScoped,
  );

  // createEnvironmentReadAloud reads connections synchronously; each request refreshes this first.
  const connections = new Map<EnvironmentId, PreparedConnection>();
  const connect = (environmentId: EnvironmentId) =>
    environments.prepared(environmentId).pipe(
      Effect.tap((prepared) =>
        Effect.sync(() => {
          if (Option.isSome(prepared)) connections.set(environmentId, prepared.value);
          else connections.delete(environmentId);
        }),
      ),
    );
  const inEnvironment = Effect.fn("ReadAloud.inEnvironment")(function* <A, E>(
    environmentId: EnvironmentId,
    request: (prepared: PreparedConnection) => Effect.Effect<A, E, HttpClient.HttpClient>,
  ) {
    const prepared = yield* connect(environmentId);
    if (Option.isNone(prepared)) {
      return yield* new ReadAloudRequestError({
        environmentId,
        cause: new Error("The read-aloud environment is not connected."),
      });
    }
    return yield* request(prepared.value).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.mapError((cause) => new ReadAloudRequestError({ environmentId, cause })),
    );
  });

  const environmentReadAloud = createEnvironmentReadAloud({
    connection: (environmentId) => connections.get(environmentId) ?? null,
    run: (effect, signal) =>
      runPromise(
        Effect.provideService(effect, HttpClient.HttpClient, http),
        signal === undefined ? undefined : { signal },
      ),
  });

  // Replies' formulas are read by the read-aloud environment, as the mobile app has them read;
  // with no environment, or without math rendering, the reply's TeX is what is read.
  const prepareMath = (markdown: string): Promise<SpeakMath> | undefined => {
    if (!client.mathRenderingEnabled) return undefined;
    const environmentId = client.readAloud.environmentId;
    const formulas = markdownMathRanges(markdown);
    if (environmentId === null || formulas.length === 0) return undefined;
    return runPromise(
      inEnvironment(environmentId, (prepared) =>
        speakSpeechMath(prepared, formulas, currentLocale()),
      ).pipe(
        Effect.map(({ words }): SpeakMath => {
          const spoken = new Map(formulas.map((formula, index) => [formula.tex, words[index]]));
          return (tex) => spoken.get(tex) ?? undefined;
        }),
        // An environment without formula speech reads the TeX, as the reply would without math.
        Effect.orElseSucceed((): SpeakMath => () => undefined),
      ),
    );
  };

  // The controller's own errors follow the app's language as it changes.
  const resolve: M = (message, values) => messagesFor(currentLocale())(message, values);
  const controller = createReadAloudController(
    async (text, settings, signal, from) => {
      if (settings.provider === "system")
        return systemPlayback(text, settings.voice, settings.speed, settings.language);
      if (settings.environmentId !== null) await runPromise(connect(settings.environmentId));
      signal.throwIfAborted();
      const speech = await environmentReadAloud.start(text, settings, signal, from);
      return audioPlayback(speech, settings.speed);
    },
    resolve,
    prepareMath,
  );
  const highlight = createReadAloudHighlight(controller);

  return ReadAloud.of({
    controller,
    highlight,
    ...controllerStreams(controller, highlight),
    warm: Effect.fn("ReadAloud.warm")(function* (settings: ReadAloudSettings) {
      if (settings.provider !== "local" || settings.environmentId === null) return;
      yield* connect(settings.environmentId);
      environmentReadAloud.warm(settings);
    }),
    catalog: Effect.fn("ReadAloud.catalog")(function* (
      environmentId: EnvironmentId,
      provider: SpeechSynthesisProvider,
    ) {
      return yield* inEnvironment(environmentId, (prepared) =>
        getSpeechSynthesisModels(prepared, provider),
      );
    }),
    changeModel: Effect.fn("ReadAloud.changeModel")(function* (
      environmentId: EnvironmentId,
      action: ReadAloudModelAction,
      modelId: string,
    ) {
      return yield* inEnvironment(environmentId, (prepared) =>
        action === "download"
          ? downloadSpeechSynthesisModel(prepared, modelId)
          : action === "cancel"
            ? cancelSpeechSynthesisModelDownload(prepared, modelId)
            : removeSpeechSynthesisModel(prepared, modelId),
      );
    }),
    linkModels: Effect.fn("ReadAloud.linkModels")(function* (
      environmentId: EnvironmentId,
      path: string,
    ) {
      yield* inEnvironment(environmentId, (prepared) => linkSpeechSynthesisModels(prepared, path));
    }),
    startOpenRouterSignIn: Effect.fn("ReadAloud.startOpenRouterSignIn")(function* (
      environmentId: EnvironmentId,
    ) {
      return yield* inEnvironment(environmentId, (prepared) => startOpenRouterSignIn(prepared));
    }),
    openRouterSignInStatus: Effect.fn("ReadAloud.openRouterSignInStatus")(function* (
      environmentId: EnvironmentId,
      state: string,
    ) {
      const { status } = yield* inEnvironment(environmentId, (prepared) =>
        getOpenRouterSignInStatus(prepared, state),
      );
      return status;
    }),
    finishOpenRouterSignIn: Effect.fn("ReadAloud.finishOpenRouterSignIn")(function* (
      environmentId: EnvironmentId,
      state: string,
      code: string,
    ) {
      yield* inEnvironment(environmentId, (prepared) =>
        finishOpenRouterSignIn(prepared, state, code),
      );
    }),
  });
});

export const layer = Layer.effect(ReadAloud, make);
