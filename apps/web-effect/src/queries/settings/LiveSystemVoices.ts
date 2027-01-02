import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

const SystemVoice = Schema.Struct({ id: Schema.String, name: Schema.String });

const voices = () =>
  speechSynthesis.getVoices().map((voice) => ({ id: voice.voiceURI, name: voice.name }));

/** The browser's installed speech voices, which it loads asynchronously; none without speech. */
export class LiveSystemVoices extends Query.StreamService<LiveSystemVoices>()(
  "settings/LiveSystemVoices",
  { success: Schema.Array(SystemVoice) },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      typeof speechSynthesis === "undefined"
        ? Stream.succeed([])
        : Stream.callback<ReadonlyArray<typeof SystemVoice.Type>>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const refresh = () => Queue.offerUnsafe(queue, voices());
                refresh();
                speechSynthesis.addEventListener("voiceschanged", refresh);
                return refresh;
              }),
              (refresh) =>
                Effect.sync(() => speechSynthesis.removeEventListener("voiceschanged", refresh)),
            ),
          ),
    ),
  );
}
