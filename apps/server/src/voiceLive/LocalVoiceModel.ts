import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RcRef from "effect/RcRef";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NetService from "@t3tools/shared/Net";

// Prototype: runs llama.cpp's realtime server from the user's PATH. The model downloads on first use.
const MODEL = "LiquidAI/LFM3-Audio-2B-GGUF:Q4_K_M";
const HOST = "127.0.0.1";

export class LocalVoiceModelError extends Schema.TaggedError<LocalVoiceModelError>()(
  "LocalVoiceModelError",
  { message: Schema.String },
) {}

/** The local speech-to-speech model, started on first use and stopped once no session needs it. */
export class LocalVoiceModel extends Context.Service<
  LocalVoiceModel,
  {
    /** The model's realtime WebSocket URL, held for the calling scope. */
    readonly acquire: Effect.Effect<string, LocalVoiceModelError, Scope.Scope>;
  }
>()("t3/voiceLive/LocalVoiceModel") {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const http = yield* HttpClient.HttpClient;

  const start = Effect.gen(function* () {
    const port = yield* net.reserveLoopbackPort(HOST);
    const child = yield* spawner.spawn(
      ChildProcess.make("llama", ["serve", "-hf", MODEL, "--host", HOST, "--port", String(port)], {
        detached: false,
        shell: false,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    // Nobody reads the server's logs, but an unread pipe would eventually block it.
    yield* Stream.merge(child.stdout, child.stderr).pipe(Stream.runDrain, Effect.forkScoped);
    yield* Effect.logInfo("local voice model starting", { pid: Number(child.pid), port });
    const healthy = http
      .get(`http://${HOST}:${port}/health`)
      .pipe(
        Effect.flatMap((response) =>
          response.status === 200 ? Effect.void : Effect.fail("not ready"),
        ),
      );
    // A first run downloads about 2.4 GB before the server answers.
    yield* healthy.pipe(
      Effect.retry(Schedule.spaced("500 millis")),
      Effect.raceFirst(
        child.exitCode.pipe(
          Effect.flatMap((code) =>
            Effect.fail(`the voice model server exited with code ${Number(code)}`),
          ),
        ),
      ),
      Effect.timeoutOrElse({
        duration: "15 minutes",
        orElse: () => Effect.fail("the voice model server did not start in time"),
      }),
    );
    return `ws://${HOST}:${port}/v1/realtime`;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new LocalVoiceModelError({
          message:
            typeof cause === "string"
              ? `Live voice could not start: ${cause}.`
              : "Live voice needs llama.cpp. Install it with `brew install llama.cpp`, then try again.",
        }),
    ),
  );

  const server = yield* RcRef.make({ acquire: start, idleTimeToLive: "2 minutes" });
  return LocalVoiceModel.of({ acquire: RcRef.get(server) });
});

export const layer = Layer.effect(LocalVoiceModel, make);
