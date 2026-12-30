import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as NpmRelease from "./npmRelease.ts";

const RELEASES = "https://github.com/prnvtripathi/navcode/releases";
const manifest = (version: string) => JSON.stringify({ version, databaseMigration: 42 });

const makeService = Effect.fnUntraced(function* (respond: (url: string) => Response) {
  const urls: string[] = [];
  const service = yield* NpmRelease.make().pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        urls.push(request.url);
        return Effect.succeed(HttpClientResponse.fromWeb(request, respond(request.url)));
      }),
    ),
  );
  return { service, urls };
});

it.effect("reads the fork's own releases and reports a missing one as unpublished", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService((url) =>
      url.includes("/latest/")
        ? new Response(manifest("1.2.3"))
        : new Response("", { status: 404 }),
    );
    const found = { version: "1.2.3", databaseMigration: 42 };
    expect(yield* service.get({ spec: "latest" })).toEqual(found);
    expect(yield* service.get({ spec: "latest" })).toEqual(found);
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
    expect(yield* service.get({ spec: "nightly" })).toBeNull();
    expect(urls).toEqual([
      `${RELEASES}/latest/download/release.json`,
      `${RELEASES}/download/v9.9.9/release.json`,
    ]);
  }),
);

it.effect("fails, and asks again next time, when the lookup breaks", () =>
  Effect.gen(function* () {
    const responses = [
      new Response("", { status: 500 }),
      new Response("not json"),
      new Response(manifest("1.0.0")),
      new Response(new ReadableStream()),
      new Response(manifest("1.2.3")),
    ];
    const { service } = yield* makeService(() => responses.shift()!);
    for (let attempt = 0; attempt < 4; attempt++) {
      const lookup = yield* service.get({ spec: "1.2.3" }).pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust("15 seconds");
      const result = yield* Fiber.join(lookup);
      expect(Result.isFailure(result) && result.failure).toBeInstanceOf(ServerNpmReleaseError);
    }
    expect((yield* service.get({ spec: "1.2.3" }))?.version).toBe("1.2.3");
  }),
);
