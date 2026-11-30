/**
 * Unit: ClusterRegistry follows `~/.gils-hosts/url` and `token` without a restart. A running
 * server reads both files again once SETTINGS_TTL has passed, so a moved registry or a rotated
 * token reaches it; without a URL or token at start the cluster stays off (gils-studio/home#644).
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ClusterRegistry from "./ClusterRegistry.ts";

interface Seen {
  readonly url: string;
  readonly authorization: string | undefined;
}

const recordingHttp = (seen: Array<Seen>) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      seen.push({ url: request.url, authorization: request.headers["authorization"] });
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ now: 1, hosts: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );

const withConfigDir = <A, E>(
  files: Record<string, string>,
  body: (
    dir: string,
    seen: Array<Seen>,
  ) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | HttpClient.HttpClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "gils-hosts-" });
    for (const [name, text] of Object.entries(files)) {
      yield* fs.writeFileString(path.join(dir, name), text);
    }
    const seen: Array<Seen> = [];
    return yield* body(dir, seen).pipe(
      Effect.provideService(HttpClient.HttpClient, recordingHttp(seen)),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer)));

describe("ClusterRegistry", () => {
  it.effect("stays off without a URL file, with no built-in default", () =>
    withConfigDir({ token: "secret\n" }, (dir) =>
      Effect.gen(function* () {
        const registry = yield* ClusterRegistry.makeFromDir(dir);
        expect(Option.isNone(registry.client)).toBe(true);
      }),
    ),
  );

  it.effect("stays off without a token file", () =>
    withConfigDir({ url: "http://registry.test:8790\n" }, (dir) =>
      Effect.gen(function* () {
        const registry = yield* ClusterRegistry.makeFromDir(dir);
        expect(Option.isNone(registry.client)).toBe(true);
      }),
    ),
  );

  it.effect("picks up a changed URL and token once the settings TTL has passed", () =>
    withConfigDir({ url: "http://old.test:8790/\n", token: "first\n" }, (dir, seen) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const registry = yield* ClusterRegistry.makeFromDir(dir);
        const client = Option.getOrThrow(registry.client);

        yield* client.hosts;
        yield* fs.writeFileString(path.join(dir, "url"), "http://new.test:8790\n");
        yield* fs.writeFileString(path.join(dir, "token"), "second\n");
        yield* client.hosts;
        yield* TestClock.adjust(ClusterRegistry.SETTINGS_TTL);
        yield* client.hosts;

        expect(seen).toEqual([
          { url: "http://old.test:8790/hosts", authorization: "Bearer first" },
          { url: "http://old.test:8790/hosts", authorization: "Bearer first" },
          { url: "http://new.test:8790/hosts", authorization: "Bearer second" },
        ]);
      }),
    ),
  );

  it.effect("fails calls instead of using a stale URL once the URL file is gone", () =>
    withConfigDir({ url: "http://old.test:8790\n", token: "first\n" }, (dir, seen) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const registry = yield* ClusterRegistry.makeFromDir(dir);
        const client = Option.getOrThrow(registry.client);

        yield* fs.remove(path.join(dir, "url"));
        yield* TestClock.adjust(ClusterRegistry.SETTINGS_TTL);
        const error = yield* Effect.flip(client.hosts);

        expect(error).toBeInstanceOf(ClusterRegistry.ClusterRegistryError);
        expect(seen).toEqual([]);
      }),
    ),
  );
});
