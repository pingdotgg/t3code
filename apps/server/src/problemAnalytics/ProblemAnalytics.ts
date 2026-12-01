// @effect-diagnostics nodeBuiltinImport:off -- the gils-hosts token sits in the user's home, which Effect's Path does not expose.
import * as NodeOS from "node:os";
import type {
  ProblemAnalyticsForwardInput,
  ProblemAnalyticsForwardResult,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { HttpClient, HttpClientRequest } from "effect/http";

// Gils Analytics has no public ingest: the fork's Worker `gils-voice` holds the service binding
// and lets in callers with a host's gils-hosts token (tools/voice-server/cloud).
const DEFAULT_URL = "https://gils-voice.gils.workers.dev";
const SEND_TIMEOUT = "10 seconds";
const UNAVAILABLE: ProblemAnalyticsForwardResult = { status: 0, body: null };

export class ProblemAnalytics extends Context.Service<
  ProblemAnalytics,
  {
    /** Hands a client's analytics post on; answers status 0 when it cannot, so the client keeps it. */
    readonly forward: (
      input: ProblemAnalyticsForwardInput,
    ) => Effect.Effect<ProblemAnalyticsForwardResult>;
  }
>()("t3/problemAnalytics/ProblemAnalytics") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const url = (yield* Config.String("T3CODE_PROBLEM_ANALYTICS_URL").pipe(
    Config.withDefault(DEFAULT_URL),
  )).replace(/\/$/, "");
  const tokenPath =
    Option.getOrUndefined(
      yield* Config.String("T3CODE_GILS_HOSTS_TOKEN_FILE").pipe(Config.option),
    ) ?? path.join(NodeOS.homedir(), ".gils-hosts", "token");

  // Read per post, so a rotated token or a host that joins later needs no restart.
  const token = fileSystem.readFileString(tokenPath).pipe(
    Effect.map((text) => text.trim()),
    Effect.orElseSucceed(() => ""),
  );

  return ProblemAnalytics.of({
    forward: Effect.fn("ProblemAnalytics.forward")(function* (input) {
      const bearer = yield* token;
      if (bearer === "") return UNAVAILABLE;
      return yield* HttpClientRequest.post(`${url}/v1/analytics/${input.route}`).pipe(
        HttpClientRequest.setHeaders({ authorization: `Bearer ${bearer}` }),
        HttpClientRequest.bodyJson(input.body),
        Effect.flatMap(httpClient.execute),
        Effect.flatMap((response) =>
          response.json.pipe(
            Effect.orElseSucceed(() => null),
            Effect.map((body): ProblemAnalyticsForwardResult => ({
              status: response.status,
              body,
            })),
          ),
        ),
        Effect.timeout(SEND_TIMEOUT),
        Effect.orElseSucceed(() => UNAVAILABLE),
      );
    }),
  });
});

export const layer = Layer.effect(ProblemAnalytics, make);
