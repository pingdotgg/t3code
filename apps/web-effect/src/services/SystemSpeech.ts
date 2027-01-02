import type { SpeechPlayback } from "@t3tools/client-runtime/read-aloud";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/** apps/web's system voices: speaks a reply with the platform's own speech synthesis. */
export class SystemSpeech extends Context.Service<
  SystemSpeech,
  {
    readonly playback: (
      text: string,
      voice: string,
      speed: number,
      language: string,
      signal?: AbortSignal,
    ) => Promise<SpeechPlayback>;
  }
>()("@t3tools/web-effect/services/SystemSpeech") {}

/** The browser's speech synthesis. */
export const layerBrowser = Layer.succeed(
  SystemSpeech,
  SystemSpeech.of({
    playback: (text, voice, speed, language, signal) =>
      import("../lib/readAloud/playback.ts").then(({ systemPlayback }) =>
        systemPlayback(text, voice, speed, language, signal),
      ),
  }),
);
