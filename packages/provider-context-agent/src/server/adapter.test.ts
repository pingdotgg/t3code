import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { ContextAgentSettings } from "../settings.ts";
import { makeContextAgentAcpAdapterFlavor, preflightContextAgentSession } from "./adapter.ts";
import {
  buildInitialContextAgentSnapshot,
  ContextAgentAppUnreachableError,
  ContextAgentExecutableMissingError,
} from "./status.ts";

const settings = Schema.decodeSync(ContextAgentSettings)({ enabled: true });
const isExecutableMissing = Schema.is(ContextAgentExecutableMissingError);
const isAppUnreachable = Schema.is(ContextAgentAppUnreachableError);

describe("context-agent compaction", () => {
  it.effect("offers T3's own compaction, which sends the bridge's /compact", () =>
    Effect.gen(function* () {
      const flavor = makeContextAgentAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("contextAgent"),
        settings,
        environment: {},
        selfInvocation: { command: "t3", entrypoint: undefined },
        engineCatalog: () => Effect.succeed(new Map()),
        httpClient: HttpClient.make(() => Effect.die("this test asks the app nothing")),
        findExecutable: Effect.succeed("/usr/local/bin/context-agent"),
      });
      const provider = yield* buildInitialContextAgentSnapshot(settings);
      // T3 offers `/compact` only for a provider whose commands name it, and then compacts by
      // sending it: a list without the flavor's setting would offer a compaction that fails.
      assert.isTrue(provider.slashCommands.some((command) => command.name === "compact"));
      assert.isTrue(flavor.compactViaAdvertisedCommand);
    }),
  );
});

describe("context-agent session preflight", () => {
  const found = Effect.succeed("/usr/local/bin/context-agent");
  const missing = Effect.fail(new ContextAgentExecutableMissingError({ command: "context-agent" }));
  /** An app that answers every request with `status`, or nothing when `status` is null. */
  const app = (status: number | null) => {
    const asked: Array<string> = [];
    const httpClient = HttpClient.make((request) => {
      asked.push(new URL(request.url).pathname);
      return status === null
        ? Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: "connection refused",
              }),
            }),
          )
        : Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}, { status })));
    });
    return { httpClient, asked };
  };

  it.effect("names the missing executable before asking the app", () =>
    Effect.gen(function* () {
      const { httpClient, asked } = app(200);
      const error = yield* Effect.flip(
        preflightContextAgentSession({ settings, httpClient, findExecutable: missing }),
      );
      assert.strictEqual(error._tag, "AcpSpawnError");
      assert.isTrue(isExecutableMissing(error.cause));
      assert.deepEqual(asked, []);
    }),
  );

  it.effect("names the App URL when the app does not answer", () =>
    Effect.gen(function* () {
      const { httpClient } = app(null);
      const error = yield* Effect.flip(
        preflightContextAgentSession({ settings, httpClient, findExecutable: found }),
      );
      assert.strictEqual(
        isAppUnreachable(error.cause) ? error.cause.appUrl : undefined,
        "http://127.0.0.1:5173",
      );
    }),
  );

  it.effect("passes an app that answers, even one older than /api/version", () =>
    Effect.gen(function* () {
      const { httpClient, asked } = app(404);
      yield* preflightContextAgentSession({ settings, httpClient, findExecutable: found });
      assert.deepEqual(asked, ["/api/version"]);
    }),
  );
});
