import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { MinecraftModInstallInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- a fixture hash needs no service.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as ServerConfig from "../config.ts";
import * as MinecraftMods from "./MinecraftMods.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A zip with one stored entry. */
const zip = (entryName: string, text: string) => {
  const name = Buffer.from(entryName);
  const data = Buffer.from(text);
  const sizes = Buffer.alloc(12);
  sizes.writeUInt32LE(NodeZlib.crc32(data), 0);
  sizes.writeUInt32LE(data.length, 4);
  sizes.writeUInt32LE(data.length, 8);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  sizes.copy(local, 14);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 6);
  sizes.copy(central, 16);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
};

const fabricJar = (
  id: string,
  version: string,
  minecraft: string | null,
  depends: Record<string, string> = {},
) =>
  zip(
    "fabric.mod.json",
    encodeJson({
      id,
      name: id,
      version,
      depends: { ...(minecraft === null ? {} : { minecraft }), ...depends },
    }),
  );

const modrinthVersion = (
  minecraft: string,
  url: string,
  jar: Uint8Array,
  needs: ReadonlyArray<string> = [],
) => ({
  version_type: "release",
  date_published: "2026-12-01T00:00:00Z",
  game_versions: [minecraft],
  loaders: ["fabric"],
  files: [
    {
      url,
      primary: true,
      hashes: { sha512: NodeCrypto.createHash("sha512").update(jar).digest("hex") },
    },
  ],
  dependencies: needs.map((id) => ({ project_id: id, dependency_type: "required" })),
});

const NEW = "lunar/main/mods/fabric-26.4.1";
const OLD = "lunar/main/mods/fabric-26.2";
const VANILLA = "vanilla/main/mods/fabric-26.4.1";

const setup = Effect.fn("test.minecraftMods")(function* (options: {
  readonly folders?: ReadonlyArray<string>;
  /** Bodies by URL, without the query. */
  readonly web?: Record<string, Uint8Array | object>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-minecraft-mods-test-" });
  const profiles = path.join(home, ".lunarclient", "profiles");
  for (const folder of options.folders ?? []) {
    yield* fs.makeDirectory(path.join(profiles, folder), { recursive: true });
  }
  const http = HttpClient.make((request) => {
    const body = options.web?.[request.url.split("?")[0]!];
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        body === undefined
          ? new Response(null, { status: 404 })
          : body instanceof Uint8Array
            ? new Response(new Uint8Array(body))
            : Response.json(body),
      ),
    );
  });
  const services = yield* Layer.build(
    MinecraftMods.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, {}),
          ServerConfig.layerTest(home, path.join(home, "t3")),
        ),
      ),
    ),
  );
  const mods = yield* MinecraftMods.MinecraftMods.pipe(Effect.provideContext(services));
  const write = (file: string, content: Uint8Array) =>
    fs
      .makeDirectory(path.dirname(path.join(home, file)), { recursive: true })
      .pipe(Effect.andThen(fs.writeFile(path.join(home, file), content)));
  return {
    ...mods,
    write,
    inFolder: (folder: string, file: string) => `.lunarclient/profiles/${folder}/${file}`,
    files: (folder: string) =>
      fs.readDirectory(path.join(profiles, folder)).pipe(Effect.map((names) => names.toSorted())),
    installFrom: (source: string, folderId?: string) =>
      mods.install({
        mod: { source },
        ...(folderId === undefined ? {} : { folderId }),
      } satisfies MinecraftModInstallInput),
  };
});

it.layer(NodeServices.layer)("MinecraftMods", (it) => {
  it.effect("puts the newest matching build of a mod project in each Lunar version", () =>
    Effect.gen(function* () {
      const lunar = yield* setup({ folders: [NEW, OLD] });
      yield* lunar.write("dock/dist/a.jar", fabricJar("dock", "1.0.0", "26.4.1"));
      yield* lunar.write("dock/dist/b.jar", fabricJar("dock", "1.1.0", "26.4.1"));
      yield* lunar.write("dock/dist/c.jar", fabricJar("dock", "1.0.0", "26.2"));
      yield* lunar.write("dock/dist/d-sources.jar", fabricJar("dock", "9.0.0", "26.2"));
      yield* lunar.write(lunar.inFolder(NEW, "old.jar"), fabricJar("dock", "0.9.0", "26.4.1"));
      yield* lunar.write(lunar.inFolder(NEW, "other.jar"), fabricJar("other", "1.0.0", "26.4.1"));

      const result = yield* lunar.installFrom("~/dock");

      expect(result.installed.map((mod) => [mod.minecraftVersion, mod.version])).toEqual([
        ["26.4.1", "1.1.0"],
        ["26.2", "1.0.0"],
      ]);
      expect(yield* lunar.files(NEW)).toEqual(["dock-1.1.0.jar", "other.jar"]);
      expect(yield* lunar.files(OLD)).toEqual(["dock-1.0.0.jar"]);
    }),
  );

  it.effect("installs a Modrinth mod with what it needs", () =>
    Effect.gen(function* () {
      const api = "https://api.modrinth.com/v2/project";
      const map = fabricJar("map", "2.0.0", "26.4.1", { "map-lib": "*", "fabric-api": "*" });
      const library = fabricJar("map-lib", "1.0.0", "26.4.1");
      const fabricApi = fabricJar("fabric-api", "0.1.0", "26.4.1");
      const lunar = yield* setup({
        folders: [NEW, VANILLA],
        web: {
          [`${api}/map/version`]: [
            modrinthVersion("26.4.1", "https://cdn/map", map, ["LIB", "P7dR8mSH"]),
          ],
          [`${api}/LIB/version`]: [modrinthVersion("26.4.1", "https://cdn/lib", library)],
          [`${api}/P7dR8mSH/version`]: [modrinthVersion("26.4.1", "https://cdn/api", fabricApi)],
          "https://cdn/map": map,
          "https://cdn/lib": library,
          "https://cdn/api": fabricApi,
        },
      });

      const result = yield* lunar.installFrom("https://modrinth.com/mod/map");

      expect(result.mayAlsoNeed).toEqual([]);
      // Lunar's own Fabric profile already has Fabric API, and a second copy would clash.
      expect(yield* lunar.files(NEW)).toEqual(["map-2.0.0.jar", "map-lib-1.0.0.jar"]);
      expect(yield* lunar.files(VANILLA)).toEqual([
        "fabric-api-0.1.0.jar",
        "map-2.0.0.jar",
        "map-lib-1.0.0.jar",
      ]);
    }),
  );

  it.effect("leaves Lunar unchanged when it cannot install", () =>
    Effect.gen(function* () {
      const jar = fabricJar("dock", "2.0.0", "26.4.1");
      const lunar = yield* setup({
        folders: [NEW, OLD],
        web: {
          "https://api.modrinth.com/v2/project/tampered/version": [
            modrinthVersion("26.4.1", "https://cdn/tampered", Buffer.from("something else")),
          ],
          "https://cdn/tampered": jar,
          "https://example.com/page": Buffer.from("<html></html>"),
          "https://example.com/future.jar": fabricJar("dock", "2.0.0", "27.1"),
          "https://example.com/silent.jar": fabricJar("dock", "2.0.0", null),
        },
      });
      yield* lunar.write(lunar.inFolder(NEW, "dock.jar"), fabricJar("dock", "1.0.0", "26.4.1"));

      const reasons = yield* Effect.forEach(
        [
          "tampered",
          "unknown-mod",
          "https://example.com/page",
          "https://example.com/future.jar",
          "https://example.com/silent.jar",
          "https://www.curseforge.com/minecraft/mc-mods/jei",
          "http://example.com/a.jar",
        ],
        (source) =>
          lunar.installFrom(source).pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          ),
      );

      expect(reasons).toEqual([
        "download-failed",
        "not-found",
        "not-a-mod",
        "no-matching-version",
        "choose-folder",
        "curseforge",
        "unsupported-source",
      ]);
      expect(yield* lunar.files(NEW)).toEqual(["dock.jar"]);
      expect(yield* lunar.files(OLD)).toEqual([]);

      yield* lunar.installFrom("https://example.com/silent.jar", OLD);
      expect(yield* lunar.files(OLD)).toEqual(["dock-2.0.0.jar"]);
    }),
  );

  it.effect("lists installed mods and removes only a listed file", () =>
    Effect.gen(function* () {
      const lunar = yield* setup({ folders: [NEW, "main/mods/fabric-26.3"] });
      yield* lunar.write(
        ".lunarclient/profiles/lunar/main/profile.json",
        Buffer.from(encodeJson({ name: "My profile" })),
      );
      yield* lunar.write(lunar.inFolder(NEW, "dock.jar"), fabricJar("dock", "1.0.0", "26.4.1"));
      yield* lunar.write(lunar.inFolder(NEW, "broken.jar"), Buffer.from("broken"));
      yield* lunar.write("outside.jar", fabricJar("outside", "1.0.0", "26.4.1"));

      expect(yield* lunar.list).toEqual({
        lunarInstalled: true,
        folders: [
          {
            id: NEW,
            profile: "My profile",
            loader: "fabric",
            minecraftVersion: "26.4.1",
            mods: [
              { fileName: "broken.jar", name: "broken.jar", version: null },
              { fileName: "dock.jar", name: "dock", version: "1.0.0" },
            ],
          },
          {
            id: "main/mods/fabric-26.3",
            profile: "main",
            loader: "fabric",
            minecraftVersion: "26.3",
            mods: [],
          },
        ],
      });

      const outside = yield* lunar
        .remove({ folderId: NEW, fileName: "../../../../../../outside.jar" })
        .pipe(Effect.flip);
      expect(outside.reason).toBe("folder-missing");
      yield* lunar.remove({ folderId: NEW, fileName: "dock.jar" });
      expect(yield* lunar.files(NEW)).toEqual(["broken.jar"]);
    }),
  );

  it.effect("says what to do when Lunar is missing or has no modded version", () =>
    Effect.gen(function* () {
      const missing = yield* setup({});
      expect(yield* missing.list).toEqual({ lunarInstalled: false, folders: [] });
      expect((yield* missing.installFrom("sodium").pipe(Effect.flip)).reason).toBe("lunar-missing");
      const empty = yield* setup({ folders: ["lunar/main/mods"] });
      expect((yield* empty.installFrom("sodium").pipe(Effect.flip)).reason).toBe(
        "lunar-not-set-up",
      );
    }),
  );
});
