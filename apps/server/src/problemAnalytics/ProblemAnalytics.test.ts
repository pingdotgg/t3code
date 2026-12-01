import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ProblemAnalytics from "./ProblemAnalytics.ts";

interface Sent {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

const forwardWith = (tokenFile: string, answer: Response, sent: Array<Sent>) =>
  ProblemAnalytics.ProblemAnalytics.pipe(
    Effect.provide(
      ProblemAnalytics.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() => {
                sent.push({
                  url: request.url,
                  authorization: request.headers.authorization,
                  body:
                    request.body._tag === "Uint8Array"
                      ? JSON.parse(new TextDecoder().decode(request.body.body))
                      : null,
                });
                return HttpClientResponse.fromWeb(request, answer);
              }),
            ),
          ),
        ),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                T3CODE_PROBLEM_ANALYTICS_URL: "https://voice.test/",
                T3CODE_GILS_HOSTS_TOKEN_FILE: tokenFile,
              },
            }),
          ),
        ),
      ),
    ),
  );

describe("ProblemAnalytics", () => {
  it.effect("forwards a client's batch with this host's token and returns the answer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-problem-analytics-" });
      const tokenFile = path.join(directory, "token");
      yield* fs.writeFileString(tokenFile, "host-token\n");
      const sent: Array<Sent> = [];
      const service = yield* forwardWith(
        tokenFile,
        Response.json({ accepted: 2 }, { status: 200 }),
        sent,
      );
      const result = yield* service.forward({ route: "batch", body: { events: [] } });
      assert.deepStrictEqual(result, { status: 200, body: { accepted: 2 } });
      assert.deepStrictEqual(sent, [
        {
          url: "https://voice.test/v1/analytics/batch",
          authorization: "Bearer host-token",
          body: { events: [] },
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("answers status 0 without a host token, so the client keeps its events", () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const service = yield* forwardWith("/nonexistent/token", new Response(null), sent);
      const result = yield* service.forward({ route: "batch", body: {} });
      assert.deepStrictEqual(result, { status: 0, body: null });
      assert.strictEqual(sent.length, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
