import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/** The app sends a heartbeat every 15 seconds, so a stream silent this long is gone. */
const SILENCE_LIMIT = Duration.seconds(45);
/** The wait before connecting again once the app is not running or the stream ended. */
const RECONNECT_DELAY = Duration.seconds(5);

/**
 * A change after which the provider's models may differ: the app's models, endpoints, profiles
 * or selection (`models`), its sign-in state (`auth`), or anything at all (`all`).
 */
const ModelsChanged = Schema.fromJsonString(
  Schema.Struct({
    scope: Schema.Literal("global"),
    topic: Schema.Literals(["all", "auth", "models"]),
  }),
);
const decodeModelsChanged = Schema.decodeUnknownOption(ModelsChanged);

/**
 * Reads the app's invalidation stream a line at a time; true where a frame ends that may change
 * the models. `ready` opens every stream and counts too: the app may have changed while no stream
 * was open, or it may have just started.
 */
export function modelChangeReader() {
  let event = "";
  let data = "";
  return (line: string): boolean => {
    if (line === "") {
      const changed =
        event === "ready" || (event === "changed" && Option.isSome(decodeModelsChanged(data)));
      event = "";
      data = "";
      return changed;
    }
    if (line.startsWith(":")) return false;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /u, "");
    if (field === "event") event = value;
    else if (field === "data") data = data === "" ? value : `${data}\n${value}`;
    return false;
  };
}

/**
 * Follows the app's invalidation stream (`GET /api/events`) and runs `onChange` once per change
 * that may change the provider's models, so a model registered in the app shows in T3 at once
 * instead of at the next periodic check. Connects again after a short wait whenever the app is
 * not running or the stream ends; it never fails.
 */
export const followEngineModelChanges = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  onChange: Effect.Effect<void>,
): Effect.Effect<never> => {
  const connection = Effect.gen(function* () {
    const response = yield* httpClient.execute(
      HttpClientRequest.get(`${appUrl.trim().replace(/\/+$/, "")}/api/events`).pipe(
        HttpClientRequest.setHeaders({ accept: "text/event-stream" }),
      ),
    );
    if (response.status !== 200) return;
    yield* response.stream.pipe(
      Stream.timeoutOrElse({ duration: SILENCE_LIMIT, orElse: () => Stream.fail("silent") }),
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(modelChangeReader()),
      Stream.runForEach(() => onChange),
    );
  }).pipe(
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.scoped,
    Effect.ignore,
  );
  return Effect.forever(connection.pipe(Effect.andThen(Effect.sleep(RECONNECT_DELAY))));
};
