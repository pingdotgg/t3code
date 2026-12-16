import { createReadAloudController, type SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import {
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  EnvironmentRequestInvalidError,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { createReadAloudHighlight } from "../lib/readAloud/highlight.ts";
import { controllerStreams, ReadAloud, ReadAloudRequestError } from "./ReadAloud.ts";

export interface MemoryReadAloudOptions {
  /** Each provider's catalog; the empty catalog otherwise. */
  readonly catalogs?: Partial<Record<SpeechSynthesisProvider, SpeechSynthesisCatalog>>;
  /** Speech fails with this message instead of playing. */
  readonly failure?: string;
  /** Each change Settings asks of the environment's models, as `action:modelId`. */
  readonly modelChanges?: Array<string>;
  /** The environment refuses model changes while another model's download runs. */
  readonly modelsBusy?: boolean;
}

/** Plays nothing: it is playing from `play` until stopped, as a real player reads a reply. */
const silentPlayback = (): SpeechPlayback => {
  let done: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });
  return {
    play: () => Promise.resolve(),
    pause: () => {},
    stop: () => done(),
    finished,
  };
};

/** A read-aloud service whose speech plays silently and whose environment answers from memory. */
export const makeMemory = (options: MemoryReadAloudOptions = {}) =>
  Layer.sync(ReadAloud, () => {
    const controller = createReadAloudController(async () => {
      if (options.failure !== undefined) throw new Error(options.failure);
      return silentPlayback();
    });
    const highlight = createReadAloudHighlight(controller);
    const catalog = (provider: SpeechSynthesisProvider) =>
      options.catalogs?.[provider] ?? EMPTY_SPEECH_SYNTHESIS_CATALOG;
    return ReadAloud.of({
      controller,
      highlight,
      ...controllerStreams(controller, highlight),
      warm: Effect.fn("ReadAloud.warm")(function* () {}),
      // oxlint-disable-next-line eslint/require-yield -- a fake of an effectful ReadAloud method keeps the service's traced Effect.fn shape
      catalog: Effect.fn("ReadAloud.catalog")(function* (_environmentId, provider) {
        return catalog(provider);
      }),
      changeModel: Effect.fn("ReadAloud.changeModel")(function* (environmentId, action, modelId) {
        options.modelChanges?.push(`${action}:${modelId}`);
        if (options.modelsBusy === true) {
          return yield* new ReadAloudRequestError({
            environmentId,
            cause: new EnvironmentRequestInvalidError({
              code: "invalid_request",
              reason: "speech_busy",
              traceId: "trace-busy",
            }),
          });
        }
        return catalog("local");
      }),
      linkModels: Effect.fn("ReadAloud.linkModels")(function* (environmentId) {
        return yield* new ReadAloudRequestError({ environmentId, cause: new Error("No file") });
      }),
      startOpenRouterSignIn: Effect.fn("ReadAloud.startOpenRouterSignIn")(
        function* (environmentId) {
          return yield* new ReadAloudRequestError({ environmentId, cause: new Error("Offline") });
        },
      ),
      // oxlint-disable-next-line eslint/require-yield -- a fake of an effectful ReadAloud method keeps the service's traced Effect.fn shape
      openRouterSignInStatus: Effect.fn("ReadAloud.openRouterSignInStatus")(function* () {
        return "pending" as const;
      }),
      finishOpenRouterSignIn: Effect.fn("ReadAloud.finishOpenRouterSignIn")(function* () {}),
    });
  });

export const layerMemory = makeMemory();
