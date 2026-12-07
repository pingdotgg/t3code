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

/** A change to one of the app's own settings, accounts or models, named by its topic. */
const GlobalChange = Schema.fromJsonString(
  Schema.Struct({ scope: Schema.Literal("global"), topic: Schema.String }),
);
const decodeGlobalChange = Schema.decodeUnknownOption(GlobalChange);

/**
 * The topics after which the provider's models may differ: the app's models, endpoints, profiles
 * or selection (`models`), its sign-in state (`auth`), or anything at all (`all`).
 */
const MODEL_TOPICS: ReadonlySet<string> = new Set(["all", "auth", "models"]);

/**
 * Reads the app's invalidation stream a line at a time; where a frame ends that announces a global
 * change, the change's topic. `ready` opens every stream and reads as `all`: the app may have
 * changed while no stream was open, or it may have just started.
 */
export function engineChangeReader() {
  const frame = { event: "", data: "" };
  return (line: string): Option.Option<string> => {
    if (line === "") {
      const topic =
        frame.event === "ready"
          ? Option.some("all")
          : frame.event === "changed"
            ? Option.map(decodeGlobalChange(frame.data), (change) => change.topic)
            : Option.none();
      frame.event = "";
      frame.data = "";
      return topic;
    }
    if (line.startsWith(":")) return Option.none();
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /u, "");
    if (field === "event") frame.event = value;
    else if (field === "data") frame.data = frame.data === "" ? value : `${frame.data}\n${value}`;
    return Option.none();
  };
}

/** Like `engineChangeReader`, but true only where a frame ends that may change the models. */
export function modelChangeReader() {
  const read = engineChangeReader();
  return (line: string): boolean => Option.exists(read(line), (topic) => MODEL_TOPICS.has(topic));
}

/**
 * Follows the app's invalidation stream (`GET /api/events`) and runs `onChange` with the topic of
 * each global change, `all` whenever a stream opens. Connects again after a short wait whenever
 * the app is not running or the stream ends; it never fails.
 */
export const followEngineChanges = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  onChange: (topic: string) => Effect.Effect<void>,
): Effect.Effect<never> => {
  const connection = Effect.gen(function* () {
    const response = yield* httpClient.execute(
      HttpClientRequest.get(`${appUrl.trim().replace(/\/+$/, "")}/api/events`).pipe(
        HttpClientRequest.setHeaders({ accept: "text/event-stream" }),
      ),
    );
    if (response.status !== 200) return;
    const read = engineChangeReader();
    yield* response.stream.pipe(
      Stream.timeoutOrElse({ duration: SILENCE_LIMIT, orElse: () => Stream.fail("silent") }),
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach((line) =>
        Option.match(read(line), { onNone: () => Effect.void, onSome: onChange }),
      ),
    );
  }).pipe(
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.scoped,
    Effect.ignore,
  );
  return Effect.forever(connection.pipe(Effect.andThen(Effect.sleep(RECONNECT_DELAY))));
};

/**
 * Runs `onChange` once per change that may change the provider's models, so a model registered in
 * the app shows in T3 at once instead of at the next periodic check.
 */
export const followEngineModelChanges = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  onChange: Effect.Effect<void>,
): Effect.Effect<never> =>
  followEngineChanges(httpClient, appUrl, (topic) =>
    MODEL_TOPICS.has(topic) ? onChange : Effect.void,
  );
