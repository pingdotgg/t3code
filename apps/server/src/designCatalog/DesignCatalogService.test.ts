import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import { guideMarkdown, rawIndex } from "./DesignCatalogFixtures.testkit.ts";
import * as Service from "./DesignCatalogService.ts";

const SHA = "c".repeat(40);
const FILES: Readonly<Record<string, unknown>> = {
  "library/index/shots.json": rawIndex.shots,
  "library/index/appsites.json": rawIndex.appsites,
  "library/index/motion.json": rawIndex.motion,
  "library/index/apps.json": rawIndex.apps,
  "guides/index.json": rawIndex.guides,
};

interface Switches {
  failing: boolean;
  /** Held until completed before any index file answers. */
  gate?: Deferred.Deferred<void>;
  revision: string;
}

const makeHarness = Effect.fn("test.makeDesignCatalog")(function* () {
  const requests: Array<string> = [];
  const switches: Switches = { failing: false, revision: SHA };
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request.url);
      if (switches.failing) return yield* Effect.die(new Error("network down"));
      const url = new URL(request.url);
      if (url.hostname === "api.github.com") {
        return HttpClientResponse.fromWeb(request, new Response(switches.revision));
      }
      const file = decodeURIComponent(url.pathname.split("/").slice(4).join("/"));
      const index = FILES[file];
      if (index !== undefined) {
        if (switches.gate !== undefined) yield* Deferred.await(switches.gate);
        return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(index)));
      }
      const code = /references\/(\d{10})\//.exec(file)?.[1];
      const known = code !== undefined && code !== "9999999999";
      return HttpClientResponse.fromWeb(
        request,
        known ? new Response(guideMarkdown(code)) : new Response("missing", { status: 404 }),
      );
    }),
  );
  const base = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-design-catalog-test-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  /** A fresh service over the same state directory, as after a server restart. */
  const start = Effect.fn("test.startDesignCatalog")(function* () {
    const context = yield* Layer.build(
      Service.layer.pipe(
        Layer.provide(Layer.succeedContext(base)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      ),
    );
    return Context.get(context, Service.DesignCatalogService);
  });
  const config = Context.get(base, ServerConfig.ServerConfig);
  return { start, requests, switches, stateDirectory: config.stateDir };
});

// A live clock: the service's timeouts and waits are real time.
const test = <A, E>(
  name: string,
  body: Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>,
) => it.live(name, () => body.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));

describe("DesignCatalogService", () => {
  test(
    "makes no request when it is built or asked its status",
    Effect.gen(function* () {
      const { start, requests } = yield* makeHarness();
      const service = yield* start();
      expect(yield* service.status).toEqual({
        catalog: undefined,
        guidesCached: 0,
        refreshing: false,
      });
      expect(requests).toEqual([]);
    }),
  );

  test(
    "downloads once for concurrent callers, pins the revision, and keeps the cache",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { start, requests, stateDirectory } = yield* makeHarness();
      const service = yield* start();

      const [first, second] = yield* Effect.all([service.catalog, service.catalog], {
        concurrency: 2,
      });
      expect(first).toBe(second);
      expect(first.revision).toBe(SHA);
      expect(first.entries).toHaveLength(6);
      expect(requests.filter((url) => url.includes("/library/index/shots.json"))).toHaveLength(1);
      expect(requests.every((url) => url.includes(SHA) || url.includes("api.github.com"))).toBe(
        true,
      );
      expect(yield* fs.exists(path.join(stateDirectory, "design-catalog", "catalog.json"))).toBe(
        true,
      );

      const before = requests.length;
      const restarted = yield* start();
      expect((yield* restarted.catalog).revision).toBe(SHA);
      expect((yield* restarted.status).catalog?.entries).toHaveLength(6);
      expect(requests).toHaveLength(before);
    }),
  );

  test(
    "keeps the cached catalog when a refresh fails, and says so",
    Effect.gen(function* () {
      const { start, switches } = yield* makeHarness();
      const service = yield* start();
      yield* service.catalog;
      switches.failing = true;
      const failure = yield* service.refresh("5 seconds").pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "offline" });
      expect(failure.message).toContain("still using the copy fetched");
      expect((yield* service.catalog).revision).toBe(SHA);
    }),
  );

  test(
    "reports a first download that fails with nothing cached",
    Effect.gen(function* () {
      const { start, switches } = yield* makeHarness();
      switches.failing = true;
      const service = yield* start();
      expect(yield* service.catalog.pipe(Effect.flip)).toMatchObject({ reason: "offline" });
      switches.failing = false;
      expect((yield* service.catalog).entries).toHaveLength(6);
    }),
  );

  test(
    "tells a caller to come back while the download goes on without it",
    Effect.gen(function* () {
      const { start, switches } = yield* makeHarness();
      const gate = yield* Deferred.make<void>();
      switches.gate = gate;
      const service = yield* start();
      const impatient = yield* service.refresh("50 millis").pipe(Effect.flip);
      expect(impatient).toMatchObject({ reason: "downloading" });
      expect((yield* service.status).refreshing).toBe(true);
      const patient = yield* service.refresh("5 seconds").pipe(Effect.forkChild);
      yield* Deferred.succeed(gate, undefined);
      expect((yield* Fiber.join(patient)).entries).toHaveLength(6);
      expect((yield* service.status).refreshing).toBe(false);
    }),
  );

  test(
    "fetches a guide once and drops the guides of an older revision on refresh",
    Effect.gen(function* () {
      const { start, requests, switches } = yield* makeHarness();
      const service = yield* start();
      const guidePath = "guides/references/1000000001/DESIGN.md";
      const guides = () => requests.filter((url) => url.endsWith("DESIGN.md")).length;
      expect(yield* service.guide(guidePath)).toContain("## Behavior");
      yield* service.guide(guidePath);
      expect(guides()).toBe(1);
      expect((yield* service.status).guidesCached).toBe(1);

      switches.revision = "d".repeat(40);
      yield* service.refresh("5 seconds");
      expect((yield* service.status).guidesCached).toBe(0);
      yield* service.guide(guidePath);
      expect(guides()).toBe(2);
    }),
  );

  test(
    "refuses a path that is not a guide, and reports a guide that does not exist",
    Effect.gen(function* () {
      const { start, requests } = yield* makeHarness();
      const service = yield* start();
      for (const bad of [
        "../../etc/passwd",
        "guides/references/../../x/DESIGN.md",
        "library/index/shots.json",
        "https://example.test/guides/references/1/DESIGN.md",
      ]) {
        expect(yield* service.guide(bad).pipe(Effect.flip)).toMatchObject({
          reason: "invalid-input",
        });
      }
      expect(requests).toEqual([]);
      expect(
        yield* service.guide("guides/references/9999999999/DESIGN.md").pipe(Effect.flip),
      ).toMatchObject({ reason: "offline" });
    }),
  );
});
