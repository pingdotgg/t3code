import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the fake catalog's shas
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import * as StudioPacks from "./StudioPacks.ts";

const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const SF2 = "RIFF tiny soundfont";
const NOTICE = "Copyright (c) Tiny Fonts. MIT licence.";

const tinyFont = {
  id: "tiny-font",
  name: "Tiny Font",
  version: "1.0",
  format: "sf2",
  kind: "gm",
  sizeBytes: SF2.length,
  sha256: sha(SF2),
  tag: "pack-tiny-font-v1.0",
  asset: "tiny-font.sf2",
  url: "https://elsewhere.test/ignored.sf2",
  licence: "MIT",
  licenceUrl: "https://licence.test/mit",
  attribution: "Tiny Font. Copyright (c) Tiny Fonts.",
  sourceUrl: "https://source.test/tiny-font",
  licenceFiles: [{ asset: "tiny-font.LICENSE.txt", sizeBytes: NOTICE.length, sha256: sha(NOTICE) }],
};

const tinyKit = {
  ...tinyFont,
  id: "tiny-kit",
  name: "Tiny Kit",
  format: "sfz",
  kind: "drums",
  tag: "pack-tiny-kit-v1.0",
  asset: "tiny-kit.sfz.zip",
  attribution: "Tiny Kit, CC0.",
  sfzPaths: ["Kit.sfz"],
  licenceFiles: ["LICENSE.txt", "ATTRIBUTION.txt"],
};

const makeHarness = Effect.fn("test.makeStudioPacks")(function* (
  options: {
    /** Bytes served for every pack asset, in place of SF2. */
    readonly body?: string;
    /** Held until completed before any pack asset answers. */
    readonly gate?: Deferred.Deferred<void>;
  } = {},
) {
  const requests: Array<string> = [];
  const assetRequested = yield* Deferred.make<void>();
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request.url);
      const name = request.url.slice(request.url.lastIndexOf("/") + 1);
      let body: string;
      if (name === "catalog.json") {
        body = JSON.stringify({ packs: [tinyFont, tinyKit, { id: "../escape", name: "Bad" }] });
      } else if (name.endsWith(".txt")) {
        body = NOTICE;
      } else {
        yield* Deferred.succeed(assetRequested, undefined);
        if (options.gate) yield* Deferred.await(options.gate);
        body = options.body ?? SF2;
      }
      const response = HttpClientResponse.fromWeb(request, new Response(body));
      const bytes = Buffer.from(body);
      return Object.defineProperty(response, "stream", {
        value: Stream.make(bytes.subarray(0, 4), bytes.subarray(4)),
      });
    }),
  );
  const context = yield* Layer.build(
    StudioPacks.layer.pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-packs-test-" })),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provide(
        Layer.succeed(HostProcess.Environment, {
          T3CODE_STUDIO_MIRROR_URL: "https://mirror.test/",
        }),
      ),
    ),
  );
  const packs = Context.get(context, StudioPacks.StudioPacks);
  const config = Context.get(context, ServerConfig.ServerConfig);
  const path = yield* Path.Path;
  return {
    packs,
    requests,
    assetRequested,
    packsDirectory: path.join(config.stateDir, "studio", "packs"),
  };
});

const assetRequests = (requests: ReadonlyArray<string>) =>
  requests.filter((url) => url.endsWith(".sf2") || url.endsWith(".zip"));

it.layer(NodeServices.layer)("StudioPacks", (it) => {
  it.effect("installs a pack once, from the mirror, with its licence file beside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const gate = yield* Deferred.make<void>();
      const { packs, requests, assetRequested, packsDirectory } = yield* makeHarness({ gate });

      const first = yield* packs.ensure("tiny-font", "1 hour").pipe(Effect.forkChild);
      yield* Deferred.await(assetRequested);
      const second = yield* packs.ensure("tiny-font", "1 hour").pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      const results = [yield* Fiber.join(first), yield* Fiber.join(second)];

      expect(assetRequests(requests)).toEqual([
        "https://mirror.test/pack-tiny-font-v1.0/tiny-font.sf2",
      ]);
      const directory = path.join(packsDirectory, "tiny-font", "1.0");
      for (const result of results) {
        expect(result).toMatchObject({
          status: "installed",
          path: path.join(directory, "tiny-font.sf2"),
        });
      }
      expect(yield* fs.readFileString(path.join(directory, "tiny-font.LICENSE.txt"))).toBe(NOTICE);
      expect(yield* packs.ensure("tiny-font", 0)).toMatchObject({ status: "installed" });
      expect(assetRequests(requests)).toHaveLength(1);
      const resolve = (relativePath: string, version = "1.0") =>
        packs.resolveFile({ id: "tiny-font", version, relativePath });
      expect(yield* resolve("tiny-font.sf2")).toBe(path.join(directory, "tiny-font.sf2"));
      expect(yield* resolve(".studio-installed")).toBeUndefined();
      expect(yield* resolve("../1.0/tiny-font.sf2")).toBeUndefined();
      expect(yield* resolve("tiny-font.sf2", "0.9")).toBeUndefined();
    }),
  );

  it.effect("refuses a download whose sha doesn't match and installs nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { packs, packsDirectory } = yield* makeHarness({ body: "RIFF tiny soundfonT" });

      const error = yield* packs.ensure("tiny-font", "1 hour").pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "StudioPackError", reason: "verify" });
      expect(yield* fs.readDirectory(path.join(packsDirectory, "tiny-font"))).toEqual([]);
      expect(
        yield* packs.resolveFile({
          id: "tiny-font",
          version: "1.0",
          relativePath: "tiny-font.sf2",
        }),
      ).toBeUndefined();
    }),
  );

  it.effect("stops a download that runs past the catalog's size", () =>
    Effect.gen(function* () {
      const { packs } = yield* makeHarness({ body: `${SF2} and then some` });

      const error = yield* packs.ensure("tiny-font", "1 hour").pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "StudioPackError", reason: "too-large" });
    }),
  );

  it.effect("refuses a pack the catalog doesn't list, without downloading", () =>
    Effect.gen(function* () {
      const { packs, requests } = yield* makeHarness();

      for (const id of ["no-such-pack", "../escape"]) {
        const error = yield* packs.ensure(id, "1 hour").pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "StudioPackError", reason: "unknown-pack" });
      }
      expect(assetRequests(requests)).toEqual([]);
    }),
  );

  it.effect("says a pack is still installing when the wait runs out, and keeps going", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const { packs, assetRequested } = yield* makeHarness({ gate });

      const early = yield* packs.ensure("tiny-font", 0);
      expect(early).toMatchObject({ status: "installing" });
      yield* Deferred.await(assetRequested);
      expect((yield* packs.list).find((pack) => pack.entry.id === "tiny-font")).toMatchObject({
        installed: false,
        receivedBytes: 0,
      });
      yield* Deferred.succeed(gate, undefined);

      expect(yield* packs.ensure("tiny-font", "1 hour")).toMatchObject({ status: "installed" });
    }),
  );

  it.effect("lists the catalog's valid packs and credits only installed ones", () =>
    Effect.gen(function* () {
      const { packs } = yield* makeHarness();
      expect(yield* packs.credits).toEqual([]);

      yield* packs.ensure("tiny-font", "1 hour");

      const listed = yield* packs.list;
      expect(listed.map((pack) => [pack.entry.id, pack.installed])).toEqual([
        ["tiny-font", true],
        ["tiny-kit", false],
      ]);
      expect(yield* packs.credits).toEqual([
        {
          id: "tiny-font",
          name: "Tiny Font",
          version: "1.0",
          licence: "MIT",
          licenceUrl: "https://licence.test/mit",
          attribution: "Tiny Font. Copyright (c) Tiny Fonts.",
          sourceUrl: "https://source.test/tiny-font",
        },
      ]);
    }),
  );
});
