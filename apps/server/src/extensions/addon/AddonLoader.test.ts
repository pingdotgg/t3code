import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import {
  ADDON_FILES,
  addonFileHash,
  addonWebRoute,
  encodeAddonManifest,
  type AddonExpectation,
  type AddonManifest,
} from "@t3tools/contracts/addon";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import {
  installedExtension,
  isExtensionAvailable,
  isExtensionRpcMethod,
  lateExtensionRpcGroup,
} from "@t3tools/contracts/extension";
import { type WorkUpdateTokenRequest } from "@t3tools/contracts/workUpdates";
import { resetInstalledExtensionForTest } from "../../../../../packages/contracts/src/testing/extension.ts";
import { EXTENSION_API_VERSION } from "@t3tools/extension-api";
import type {
  RegisterServerExtension,
  ServerExtensionContext,
} from "@t3tools/extension-api/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareAddonVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  buildAddon,
  generateAddonKeyPair,
  signAddonManifest,
} from "../../../../../scripts/lib/addon-build.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as KevBinding from "../../bots/KevBinding.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as SignedHttpClient from "../../signedHttp/SignedHttpClient.ts";
import * as WorkUpdateToken from "../../workUpdates/WorkUpdateToken.ts";
import * as ServerExtensionHost from "../ServerExtensionHost.ts";
import {
  AddonFetchFailure,
  AddonLoader,
  type AddonFetch,
  type AddonResolution,
  liveChannel,
  makeLoader,
  recoverUnlessInterrupted,
  resolveAddon,
  revokeAddonCache,
  routeLayer,
} from "./AddonLoader.ts";

const REPO_ROOT = new URL("../../../../../", import.meta.url).pathname;
const FIXTURE = `${REPO_ROOT}packages/extension-api/fixtures/example`;
const text = (value: string) => new TextEncoder().encode(value);

const baseServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3code-addon-test-" });
const testServices = configLayer.pipe(Layer.provideMerge(baseServices));

type Keys = Awaited<ReturnType<typeof generateAddonKeyPair>>;

/** A small signed add-on, in memory, for the resolution tests. */
const makeSignedAddon = async (
  overrides: Partial<AddonManifest> = {},
  options: { readonly keys?: Keys; readonly content?: string } = {},
) => {
  const keys = options.keys ?? (await generateAddonKeyPair());
  const files = new Map(
    ADDON_FILES.map((name) => [name, text(`// ${name}${options.content ?? ""}\n`)]),
  );
  const manifest: AddonManifest = {
    id: "work",
    truhubVersion: "0.4.0",
    apiVersion: 1,
    addonVersion: "0.4.0+1",
    files: Object.fromEntries(
      await Promise.all(
        [...files].map(async ([name, bytes]) => [name, await addonFileHash(bytes)]),
      ),
    ),
    ...overrides,
  };
  const manifestBytes = encodeAddonManifest(manifest);
  const channelFiles = new Map<string, Uint8Array>([
    ...files,
    ["manifest.json", manifestBytes],
    ["manifest.sig", await signAddonManifest(manifestBytes, keys.privateKey)],
  ]);
  const expected: AddonExpectation = {
    id: "work",
    truhubVersion: "0.4.0",
    apiVersion: 1,
    publicKey: keys.publicKey,
  };
  return { channelFiles, expected, keys };
};

const serve =
  (files: ReadonlyMap<string, Uint8Array>): AddonFetch =>
  (file) => {
    const bytes = files.get(file);
    return bytes === undefined
      ? Effect.fail(new AddonFetchFailure({ kind: "not-published", detail: file }))
      : Effect.succeed(bytes);
  };

const offline = Effect.fail(new AddonFetchFailure({ kind: "offline", detail: "test" }));
const ACCOUNT = Option.some("account-a");

const addonRoot = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.stateDir, "addons", "work");
});

const resolve = (
  expected: AddonExpectation,
  root: string,
  channel: Effect.Effect<AddonFetch, AddonFetchFailure>,
  account: Option.Option<string> = ACCOUNT,
) => resolveAddon({ expected, root, account, channel });

const loaded = (resolution: AddonResolution) => {
  assert.strictEqual(resolution._tag, "Loaded");
  return resolution as Extract<AddonResolution, { readonly _tag: "Loaded" }>;
};

describe("resolveAddon", () => {
  it.effect("takes the channel's verified copy as a generation, and falls back to it offline", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;

      const first = loaded(yield* resolve(expected, root, Effect.succeed(serve(channelFiles))));
      assert.strictEqual(first.source, "channel");
      const digest = first.addon.manifestSha256;
      assert.strictEqual(
        digest,
        yield* Effect.promise(() => addonFileHash(channelFiles.get("manifest.json")!)),
      );
      const versionDir = path.join(root, "0.4.0");
      assert.deepStrictEqual((yield* fs.readDirectory(versionDir)).toSorted(), [digest, "current"]);
      assert.strictEqual(
        (yield* fs.readFileString(path.join(versionDir, "current"))).trim(),
        digest,
      );
      assert.deepStrictEqual(
        (yield* fs.readDirectory(path.join(versionDir, digest))).toSorted(),
        [...channelFiles.keys()].toSorted(),
      );

      // Offline: the last verified copy for this version loads.
      const second = loaded(yield* resolve(expected, root, offline));
      assert.strictEqual(second.source, "cache");
      assert.strictEqual(second.addon.manifest.addonVersion, "0.4.0+1");
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("refuses a tampered channel copy and falls back to the verified cache", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));

      const tampered = new Map(channelFiles);
      tampered.set("server.js", text("globalThis.pwned = true;\n"));
      const result = loaded(yield* resolve(expected, root, Effect.succeed(serve(tampered))));
      assert.strictEqual(result.source, "cache");
      assert.deepStrictEqual(result.addon.files.get("server.js"), channelFiles.get("server.js"));
    }).pipe(Effect.provide(testServices)),
  );

  it.effect(
    "loads nothing from a cache changed on disk, linked elsewhere, too large, or signed by another key",
    () =>
      Effect.gen(function* () {
        const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
        const root = yield* addonRoot;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const first = loaded(yield* resolve(expected, root, Effect.succeed(serve(channelFiles))));
        const dir = path.join(root, "0.4.0", first.addon.manifestSha256);
        const cachedIsUsable = Effect.map(
          resolve(expected, root, offline),
          (r) => r._tag === "Loaded",
        );

        const otherKey = yield* Effect.promise(() => generateAddonKeyPair());
        assert.strictEqual(
          (yield* resolve({ ...expected, publicKey: otherKey.publicKey }, root, offline))._tag,
          "None",
        );

        const webJs = path.join(dir, "web.js");
        yield* fs.writeFileString(webJs, "// changed\n");
        assert.isFalse(yield* cachedIsUsable);
        yield* fs.writeFile(webJs, channelFiles.get("web.js")!);
        assert.isTrue(yield* cachedIsUsable);

        yield* fs.writeFileString(path.join(dir, "extra.js"), "1");
        assert.isFalse(yield* cachedIsUsable);
        yield* fs.remove(path.join(dir, "extra.js"));

        // A link to a file with the right bytes is still not a cached file.
        const outside = path.join(root, "outside-web.js");
        yield* fs.writeFile(outside, channelFiles.get("web.js")!);
        yield* fs.remove(webJs);
        yield* fs.symlink(outside, webJs);
        assert.isFalse(yield* cachedIsUsable);
        yield* fs.remove(webJs);
        yield* fs.writeFile(webJs, channelFiles.get("web.js")!);

        yield* fs.writeFile(path.join(dir, "manifest.sig"), new Uint8Array(2048));
        assert.isFalse(yield* cachedIsUsable);
      }).pipe(Effect.provide(testServices)),
  );

  it.effect("reinstalling the same generation reuses it; a damaged one is replaced beside it", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const versionDir = path.join(root, "0.4.0");
      const first = loaded(yield* resolve(expected, root, Effect.succeed(serve(channelFiles))));
      const digest = first.addon.manifestSha256;
      const generation = path.join(versionDir, digest);
      const inode = (yield* fs.stat(generation)).ino;

      // The same bytes again: the generation the pointer names is left exactly as it is.
      loaded(yield* resolve(expected, root, Effect.succeed(serve(channelFiles))));
      assert.deepStrictEqual((yield* fs.stat(generation)).ino, inode);

      // Damaged on disk: a new generation is written under a fresh name and the pointer moves to
      // it; the damaged one goes only once the pointer no longer names it.
      yield* fs.writeFileString(path.join(generation, "web.js"), "// changed\n");
      loaded(yield* resolve(expected, root, Effect.succeed(serve(channelFiles))));
      const pointer = (yield* fs.readFileString(path.join(versionDir, "current"))).trim();
      assert.match(pointer, new RegExp(`^${digest}-[0-9a-f]{16}$`, "u"));
      assert.deepStrictEqual((yield* fs.readDirectory(versionDir)).toSorted(), [
        pointer,
        "current",
      ]);
      const cached = loaded(yield* resolve(expected, root, offline));
      assert.strictEqual(cached.source, "cache");
      assert.strictEqual(cached.addon.manifestSha256, digest);
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("a damaged state file loads nothing from the cache; a fresh download replaces it", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const stateFile = path.join(root, "state.json");
      yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));
      const good = yield* fs.readFileString(stateFile);
      assert.strictEqual(loaded(yield* resolve(expected, root, offline)).source, "cache");

      const outside = path.join(root, "..", "outside-state.json");
      yield* fs.writeFileString(outside, good);
      for (const damage of [
        fs.writeFileString(stateFile, "{not json"),
        fs.writeFileString(stateFile, `${good}${" ".repeat(64 * 1024)}`),
        fs.remove(stateFile).pipe(Effect.andThen(fs.symlink(outside, stateFile))),
      ]) {
        yield* damage;
        assert.strictEqual((yield* resolve(expected, root, offline))._tag, "None");
        yield* fs.remove(stateFile);
        yield* fs.writeFileString(stateFile, good);
      }

      yield* fs.writeFileString(stateFile, "{not json");
      assert.strictEqual(
        loaded(yield* resolve(expected, root, Effect.succeed(serve(channelFiles)))).source,
        "channel",
      );
      assert.strictEqual(loaded(yield* resolve(expected, root, offline)).source, "cache");
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("loads no cached add-on above the saved floor, as after a rolled-back state file", () =>
    Effect.gen(function* () {
      const first = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const stateFile = path.join(root, "state.json");
      yield* resolve(first.expected, root, Effect.succeed(serve(first.channelFiles)));
      const atFirst = yield* fs.readFileString(stateFile);

      const second = yield* Effect.promise(() =>
        makeSignedAddon({ addonVersion: "0.4.0+2" }, { keys: first.keys, content: "2" }),
      );
      assert.strictEqual(
        loaded(yield* resolve(second.expected, root, Effect.succeed(serve(second.channelFiles))))
          .addon.manifest.addonVersion,
        "0.4.0+2",
      );
      // The floor goes back to +1 while +2 stays cached: +2 must not run offline with the floor
      // left at +1, or +1 could later replace it.
      yield* fs.writeFileString(stateFile, atFirst);
      assert.strictEqual((yield* resolve(second.expected, root, offline))._tag, "None");
      assert.strictEqual(
        JSON.parse(yield* fs.readFileString(stateFile)).accepted["0.4.0"].addonVersion,
        "0.4.0+1",
      );
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("writes nothing for an answer that came after the binding changed", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      const fs = yield* FileSystem.FileSystem;
      const result = yield* resolveAddon({
        expected,
        root,
        account: ACCOUNT,
        channel: Effect.succeed(serve(channelFiles)),
        stillBound: Effect.succeed(false),
      });
      assert.strictEqual(result._tag, "None");
      assert.isFalse(yield* fs.exists(root));
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("keeps the previous add-on current when the new floor cannot be saved", () =>
    Effect.gen(function* () {
      const first = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const firstDigest = loaded(
        yield* resolve(first.expected, root, Effect.succeed(serve(first.channelFiles))),
      ).addon.manifestSha256;
      const second = yield* Effect.promise(() =>
        makeSignedAddon({ addonVersion: "0.4.0+2" }, { keys: first.keys, content: "2" }),
      );
      // The state file cannot be replaced (its directory is read-only); the version dir can.
      yield* fs.chmod(root, 0o500);
      const result = yield* resolve(
        second.expected,
        root,
        Effect.succeed(serve(second.channelFiles)),
      );
      yield* fs.chmod(root, 0o700);
      if (process.getuid?.() === 0) return; // a superuser ignores the mode
      assert.strictEqual(result._tag, "None");
      const versionDir = path.join(root, "0.4.0");
      assert.strictEqual(
        (yield* fs.readFileString(path.join(versionDir, "current"))).trim(),
        firstDigest,
      );
      const offlineCopy = loaded(yield* resolve(first.expected, root, offline));
      assert.strictEqual(offlineCopy.addon.manifest.addonVersion, "0.4.0+1");
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("runs no new download whose replay floor could not be saved", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      // A directory where the state file goes: it cannot be read, nor replaced.
      yield* fs.makeDirectory(path.join(root, "state.json"), { recursive: true });
      assert.strictEqual(
        (yield* resolve(expected, root, Effect.succeed(serve(channelFiles))))._tag,
        "None",
      );
    }).pipe(Effect.provide(testServices)),
  );

  it.effect(
    "never reads, writes or removes through a linked cache directory or a linked ancestor",
    () =>
      Effect.gen(function* () {
        const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const root = yield* addonRoot;
        const addons = path.dirname(root);
        // A real cache, then moved aside and linked back, with an unrelated file beside it.
        yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));
        const elsewhere = path.join(config.stateDir, "elsewhere");
        yield* fs.makeDirectory(elsewhere);
        const snapshot = Effect.gen(function* () {
          const listing: Array<string> = [];
          const walk = (
            dir: string,
            prefix: string,
          ): Effect.Effect<void, PlatformError.PlatformError> =>
            Effect.gen(function* () {
              for (const name of (yield* fs.readDirectory(dir)).toSorted()) {
                listing.push(`${prefix}${name}`);
                const info = yield* fs.lstat(path.join(dir, name));
                if (info.type === "Directory") {
                  yield* walk(path.join(dir, name), `${prefix}${name}/`);
                }
              }
            });
          yield* walk(elsewhere, "");
          return listing;
        });

        for (const linked of ["root", "ancestor"] as const) {
          const target = path.join(elsewhere, linked);
          if (linked === "root") {
            yield* fs.rename(root, target);
            yield* fs.symlink(target, root);
          } else {
            yield* fs.rename(addons, target);
            yield* fs.symlink(target, addons);
          }
          const strayDir = linked === "root" ? target : path.join(target, "work");
          yield* fs.writeFileString(path.join(strayDir, "unrelated.txt"), "keep me");
          const staging =
            linked === "root" ? ".staging-0123456789abcdef" : ".staging-fedcba9876543210";
          yield* fs.makeDirectory(path.join(strayDir, "0.4.0", staging));
          const before = yield* snapshot;

          assert.strictEqual((yield* resolve(expected, root, offline))._tag, "None");
          const loader = yield* makeLoader({ ...expected, publicKey: "" }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(
                  ServerExtensionHost.ServerExtensionHost,
                  ServerExtensionHost.noExtensionHost,
                ),
                tokens([refusedWith("error")], ""),
                binding(yield* Ref.make(Option.none<string>())),
                FetchHttpClient.layer,
              ),
            ),
          );
          yield* loader.settled;
          assert.isTrue(Exit.isFailure(yield* Effect.exit(revokeAddonCache(root))));
          assert.strictEqual(
            (yield* resolve(expected, root, Effect.succeed(serve(channelFiles))))._tag,
            "None",
          );
          assert.deepStrictEqual(yield* snapshot, before);

          // Put the real cache back for the next case.
          if (linked === "root") {
            yield* fs.remove(root);
            yield* fs.rename(target, root);
          } else {
            yield* fs.remove(addons);
            yield* fs.rename(target, addons);
          }
        }
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.effect("loads nothing for another app version, even from its own cache", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() =>
        makeSignedAddon({ truhubVersion: "0.3.9" }),
      );
      const root = yield* addonRoot;
      const result = yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));
      assert.strictEqual(result._tag, "None");
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("a refusal removes every app version's cache, and keeps the replay floor", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));
      yield* fs.makeDirectory(path.join(root, "0.3.9", "a".repeat(64)), { recursive: true });

      const result = yield* resolve(
        expected,
        root,
        Effect.fail(new AddonFetchFailure({ kind: "denied", detail: "HTTP 403", status: 403 })),
      );
      assert.strictEqual(result._tag, "Denied");
      yield* revokeAddonCache(root);
      assert.deepStrictEqual(yield* fs.readDirectory(root), ["state.json"]);
      const state = JSON.parse(yield* fs.readFileString(path.join(root, "state.json")));
      assert.strictEqual(state.accepted["0.4.0"].addonVersion, "0.4.0+1");
      assert.isUndefined(state.account);
    }).pipe(Effect.provide(testServices)),
  );

  // A superuser ignores the mode, so the entries can always be read there.
  it.effect.skipIf(process.getuid?.() === 0)(
    "a refusal whose cache cannot be inspected fails, so the removal is tried again",
    () =>
      Effect.gen(function* () {
        const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
        const root = yield* addonRoot;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));
        // Listed, but no entry in it can be looked at: not the same as nothing being there.
        yield* fs.chmod(root, 0o600);
        const exit = yield* Effect.exit(revokeAddonCache(root));
        yield* fs.chmod(root, 0o700);
        assert.isTrue(Exit.isFailure(exit));
        assert.isTrue(yield* fs.exists(path.join(root, "0.4.0")));
        // Tried again once the cache can be looked at, the removal succeeds.
        yield* revokeAddonCache(root);
        assert.deepStrictEqual(yield* fs.readDirectory(root), ["state.json"]);
      }).pipe(Effect.provide(testServices)),
  );

  it.effect("an outage, or a refusal from the storage host, keeps the cache", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));
      for (const failure of [
        new AddonFetchFailure({ kind: "offline", detail: "HTTP 502", status: 502 }),
        new AddonFetchFailure({
          kind: "offline",
          detail: "HTTP 403",
          status: 403,
          origin: "storage",
        }),
        new AddonFetchFailure({ kind: "not-published", detail: "HTTP 404", status: 404 }),
      ]) {
        assert.strictEqual(
          loaded(yield* resolve(expected, root, Effect.fail(failure))).source,
          "cache",
        );
      }
    }).pipe(Effect.provide(testServices)),
  );

  it.effect(
    "refuses an older add-on, or other bytes at the same version, from the channel or the cache",
    () =>
      Effect.gen(function* () {
        const newer = yield* Effect.promise(() => makeSignedAddon({ addonVersion: "0.4.0+2" }));
        const keys = newer.keys;
        const older = yield* Effect.promise(() =>
          makeSignedAddon({ addonVersion: "0.4.0+1" }, { keys }),
        );
        const sibling = yield* Effect.promise(() =>
          makeSignedAddon({ addonVersion: "0.4.0+2" }, { keys, content: " other" }),
        );
        const expected = newer.expected;
        const root = yield* addonRoot;
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;

        const accepted = loaded(
          yield* resolve(expected, root, Effect.succeed(serve(newer.channelFiles))),
        );
        for (const replay of [older, sibling]) {
          const result = loaded(
            yield* resolve(expected, root, Effect.succeed(serve(replay.channelFiles))),
          );
          assert.strictEqual(result.source, "cache");
          assert.strictEqual(result.addon.manifestSha256, accepted.addon.manifestSha256);
        }

        // The floor is kept outside the cache: an older generation planted there does not load.
        const plantedRoot = path.join(root, "..", "planted");
        const planted = loaded(
          yield* resolve(expected, plantedRoot, Effect.succeed(serve(older.channelFiles))),
        );
        assert.strictEqual(planted.addon.manifest.addonVersion, "0.4.0+1");
        yield* fs.copyFile(path.join(root, "state.json"), path.join(plantedRoot, "state.json"));
        assert.strictEqual((yield* resolve(expected, plantedRoot, offline))._tag, "None");

        // A higher version is the way forward, and rolls back by publishing past the bad one.
        const next = yield* Effect.promise(() =>
          makeSignedAddon({ addonVersion: "0.4.0+3" }, { keys }),
        );
        assert.strictEqual(
          loaded(yield* resolve(expected, root, Effect.succeed(serve(next.channelFiles)))).source,
          "channel",
        );
      }).pipe(Effect.provide(testServices)),
  );

  it.effect("uses the cache only for the account it was authorized for", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));

      assert.strictEqual(
        (yield* resolve(expected, root, offline, Option.some("account-b")))._tag,
        "Unbound",
      );
      const neverCalled = Effect.die("the channel is not asked without a binding");
      assert.strictEqual(
        (yield* resolve(expected, root, neverCalled, Option.none()))._tag,
        "Unbound",
      );
      assert.strictEqual(loaded(yield* resolve(expected, root, offline)).source, "cache");
      // TruSphere not knowing the account is not a refusal: nothing loads, nothing is deleted.
      const unbound = Effect.fail(new AddonFetchFailure({ kind: "unbound", detail: "token" }));
      assert.strictEqual((yield* resolve(expected, root, unbound))._tag, "Unbound");
      assert.strictEqual(loaded(yield* resolve(expected, root, offline)).source, "cache");
    }).pipe(Effect.provide(testServices)),
  );

  it.effect("gives a download one deadline, then takes the cache", () =>
    Effect.gen(function* () {
      const { channelFiles, expected } = yield* Effect.promise(() => makeSignedAddon());
      const root = yield* addonRoot;
      yield* resolve(expected, root, Effect.succeed(serve(channelFiles)));
      const asked = yield* Deferred.make<void>();
      // Each file answers, but slowly: no single request times out, the download as a whole does.
      const stalling: AddonFetch = (file) =>
        Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Effect.sleep("50 seconds")),
          Effect.andThen(serve(channelFiles)(file)),
        );
      const fiber = yield* resolve(expected, root, Effect.succeed(stalling)).pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("3 minutes");
      assert.strictEqual(loaded(yield* Fiber.join(fiber)).source, "cache");
    }).pipe(Effect.provide(testServices)),
  );

  it("orders add-on versions by semver, then build metadata", () => {
    for (const [lower, higher] of [
      ["0.4.0+1", "0.4.0+2"],
      ["0.4.0+9", "0.4.0+10"],
      ["0.4.0", "0.4.0+1"],
      ["0.4.0+9", "0.4.1"],
      ["0.4.0-beta.1", "0.4.0"],
    ] as const) {
      assert.strictEqual(compareAddonVersions(lower, higher), -1, `${lower} < ${higher}`);
      assert.strictEqual(compareAddonVersions(higher, lower), 1, `${higher} > ${lower}`);
    }
    assert.strictEqual(compareAddonVersions("0.4.0+2", "0.4.0+2"), 0);
  });
});

// ── The private channel's answers ──────────────────────────────────────────────────────────────

type Reply = "ok" | number;

interface ChannelBehaviour {
  /** TruSphere's own answer to the add-on route, per request: a status, or a redirect to storage. */
  readonly feed: Array<Reply>;
  /** The storage host's answer: a status, or the file. */
  storage: Reply;
  /** Bytes served for a file instead of the real one; `streamed` drops the length header. */
  body?: { readonly bytes: Uint8Array; readonly streamed: boolean };
  readonly tokensSeen: Array<string | undefined>;
}

const TOKEN = "feed-token";
const VERSION = "9.9.9-addon-test";

/**
 * A stand-in for TruSphere's private channel: the add-on route wants the feed token and redirects
 * to storage, which refuses any request that still carries it.
 */
const fakeChannel = (dir: string, behaviour?: ChannelBehaviour) =>
  Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/api/v1/trucode/updates/work-addon/:version/:file",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        behaviour?.tokensSeen.push(request.headers.authorization);
        const next = behaviour?.feed.shift() ?? "ok";
        if (next !== "ok") return HttpServerResponse.empty({ status: next });
        if (!request.headers.authorization?.startsWith(`Bearer ${TOKEN}`)) {
          return HttpServerResponse.empty({ status: 401 });
        }
        const params = yield* HttpRouter.params;
        if (params.version !== VERSION) return HttpServerResponse.empty({ status: 404 });
        return HttpServerResponse.redirect(`/storage/${params.file}`, { status: 302 });
      }),
    ),
    HttpRouter.add(
      "GET",
      "/storage/:file",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.authorization !== undefined) {
          return HttpServerResponse.empty({ status: 400 });
        }
        if (behaviour !== undefined && behaviour.storage !== "ok") {
          return HttpServerResponse.empty({ status: behaviour.storage });
        }
        if (behaviour?.body !== undefined) {
          const { bytes, streamed } = behaviour.body;
          return streamed
            ? HttpServerResponse.stream(Stream.make(bytes.subarray(0, 1024), bytes.subarray(1024)))
            : HttpServerResponse.uint8Array(bytes);
        }
        const params = yield* HttpRouter.params;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const bytes = yield* fs.readFile(path.join(dir, String(params.file))).pipe(Effect.option);
        return Option.match(bytes, {
          onNone: () => HttpServerResponse.empty({ status: 404 }),
          onSome: (body) => HttpServerResponse.uint8Array(body),
        });
      }),
    ),
  ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));

const serveChannel = (dir: string, behaviour?: ChannelBehaviour) =>
  Effect.gen(function* () {
    const server = yield* Layer.build(
      HttpRouter.serve(fakeChannel(dir, behaviour), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    );
    const address = Context.get(server, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
    return `http://127.0.0.1:${address.port}/api/v1/trucode/updates/work/`;
  });

type TokenAnswer = WorkUpdateToken.WorkUpdateTokenOutcome;

/**
 * TruSphere's token answers, in order; the last repeats. Counts the asks. Like the real route
 * behind `KevBinding`'s credential, it answers for the account bound as it is signed
 * (`signing.bound`), which each answer is given, and refuses as not connected when the request
 * must be signed as another account (`SignedHttpClient.SigningAccount`).
 */
const tokens = (
  answers: ReadonlyArray<(feedUrl: string, account: string | undefined) => TokenAnswer>,
  feedUrl: string,
  asked?: Ref.Ref<number>,
  /** Runs as TruSphere is asked, before it answers. */
  meanwhile: () => Effect.Effect<void> = () => Effect.void,
  /** Runs once TruSphere has answered, before the answer is returned. */
  issued: () => Effect.Effect<void> = () => Effect.void,
) => {
  let index = 0;
  return Layer.succeed(
    WorkUpdateToken.WorkUpdateToken,
    WorkUpdateToken.WorkUpdateToken.of({
      issue: () =>
        Effect.gen(function* () {
          const answer = answers[Math.min(index, answers.length - 1)]!;
          index += 1;
          if (asked !== undefined) yield* Ref.update(asked, (n) => n + 1);
          yield* meanwhile();
          const signAs = yield* SignedHttpClient.SigningAccount;
          const bound = Option.getOrUndefined(signing.bound);
          let result: TokenAnswer;
          if (signAs !== undefined && signAs !== bound) {
            result = { _tag: "Refused", problem: "not-connected", detail: "not-configured" };
          } else {
            signing.issuedAs.push(bound);
            result = answer(feedUrl, bound);
          }
          yield* issued();
          return result;
        }),
    }),
  );
};

const granted = (feedUrl: string): TokenAnswer => ({
  _tag: "Granted",
  feedUrl,
  token: TOKEN,
  expiresIn: 900,
});
const refusedWith =
  (problem: "disabled" | "not-connected" | "error", status?: number) => (): TokenAnswer => ({
    _tag: "Refused",
    problem,
    detail: "test",
    ...(status === undefined ? {} : { status }),
  });

/** One file through the live channel: what it answered, and how often a token was asked for. */
const fetchThroughChannel = (
  dir: string,
  answers: ReadonlyArray<(feedUrl: string) => TokenAnswer>,
  behaviour: ChannelBehaviour,
  file = "manifest.json",
) =>
  Effect.gen(function* () {
    const feedUrl = yield* serveChannel(dir, behaviour);
    const asked = yield* Ref.make(0);
    const exit = yield* liveChannel(VERSION).pipe(
      Effect.flatMap((fetch) => fetch(file)),
      Effect.provide(Layer.merge(tokens(answers, feedUrl, asked), FetchHttpClient.layer)),
      Effect.exit,
    );
    const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
    return { exit, failure, asked: yield* Ref.get(asked) };
  });

const behaviour = (overrides: Partial<ChannelBehaviour> = {}): ChannelBehaviour => ({
  feed: [],
  storage: "ok",
  tokensSeen: [],
  ...overrides,
});

describe("the private channel", () => {
  const withChannelDir = <A, E, R>(body: (dir: string) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-addon-channel-" });
      yield* fs.writeFileString(path.join(dir, "manifest.json"), "{}\n");
      return yield* body(dir);
    }).pipe(Effect.scoped, Effect.provide(baseServices));

  it.live("tells TruSphere's refusal, a stale token and an outage apart at the token route", () =>
    withChannelDir((dir) =>
      Effect.gen(function* () {
        const denied = yield* fetchThroughChannel(dir, [refusedWith("disabled", 403)], behaviour());
        assert.include(denied.failure, { kind: "denied", status: 403, origin: "trusphere" });

        // A 401 is asked again once; a second 401 is a refusal.
        const stale = yield* fetchThroughChannel(
          dir,
          [refusedWith("not-connected", 401)],
          behaviour(),
        );
        assert.include(stale.failure, { kind: "denied", status: 401 });
        assert.strictEqual(stale.asked, 2);
        const renewed = yield* fetchThroughChannel(
          dir,
          [refusedWith("not-connected", 401), granted],
          behaviour(),
        );
        assert.isTrue(Exit.isSuccess(renewed.exit));

        const unbound = yield* fetchThroughChannel(
          dir,
          [refusedWith("not-connected")],
          behaviour(),
        );
        assert.include(unbound.failure, { kind: "unbound" });
        const outage = yield* fetchThroughChannel(dir, [refusedWith("error", 502)], behaviour());
        assert.include(outage.failure, { kind: "offline", status: 502 });
      }),
    ),
  );

  it.live("reads the feed's answers as the desktop's Work feed does", () =>
    withChannelDir((dir) =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<[number, AddonFetchFailure["kind"]]> = [
          [403, "denied"],
          [404, "not-published"],
          [500, "offline"],
          [503, "offline"],
        ];
        for (const [status, kind] of cases) {
          const { failure } = yield* fetchThroughChannel(
            dir,
            [granted],
            behaviour({ feed: [status] }),
          );
          assert.include(failure, { kind, status, origin: "trusphere" }, `HTTP ${status}`);
        }

        // A 401 asks for a fresh token once and retries; a second 401 is a refusal.
        const once = behaviour({ feed: [401] });
        const retried = yield* fetchThroughChannel(dir, [granted], once);
        assert.isTrue(Exit.isSuccess(retried.exit));
        assert.strictEqual(retried.asked, 2);
        const twice = yield* fetchThroughChannel(dir, [granted], behaviour({ feed: [401, 401] }));
        assert.include(twice.failure, { kind: "denied", status: 401 });

        // The token went to TruSphere and nowhere else: storage refuses any request carrying it.
        assert.deepStrictEqual(once.tokensSeen, [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
      }),
    ),
  );

  it.live("never reads the storage host's failures as a refusal", () =>
    withChannelDir((dir) =>
      Effect.gen(function* () {
        for (const status of [401, 403, 404, 500]) {
          const { failure } = yield* fetchThroughChannel(
            dir,
            [granted],
            behaviour({ storage: status }),
          );
          assert.include(failure, { kind: "offline", status, origin: "storage" }, `HTTP ${status}`);
        }
      }),
    ),
  );

  it.live("asks for a Windows token on Windows, and reads TruSphere's 400 as an outage", () =>
    withChannelDir((dir) =>
      Effect.gen(function* () {
        const feedUrl = yield* serveChannel(dir, behaviour());
        const requests: Array<WorkUpdateTokenRequest> = [];
        const onWindows = (answer: TokenAnswer) =>
          liveChannel(VERSION).pipe(
            Effect.flatMap((fetch) => fetch("manifest.json")),
            Effect.provide(
              Layer.merge(
                Layer.succeed(
                  WorkUpdateToken.WorkUpdateToken,
                  WorkUpdateToken.WorkUpdateToken.of({
                    issue: (request) => Effect.sync(() => (requests.push(request), answer)),
                  }),
                ),
                FetchHttpClient.layer,
              ),
            ),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Architecture, "x64"),
            Effect.exit,
          );
        assert.isTrue(Exit.isSuccess(yield* onWindows(granted(feedUrl))));
        assert.deepStrictEqual(requests, [
          { platform: "windows", arch: "x64", currentVersion: VERSION },
        ]);
        // A TruSphere that does not know the platform yet refuses the request; that must not revoke.
        const old = yield* onWindows(refusedWith("error", 400)());
        assert.include(Option.getOrUndefined(Exit.findErrorOption(old)), {
          kind: "offline",
          status: 400,
        });
      }),
    ),
  );

  it.live("stops reading a file past its cap, with or without a length", () =>
    withChannelDir((dir) =>
      Effect.gen(function* () {
        for (const [file, size] of [
          ["manifest.json", 64 * 1024 + 1],
          ["manifest.sig", 1025],
        ] as const) {
          for (const streamed of [false, true]) {
            const { failure } = yield* fetchThroughChannel(
              dir,
              [granted],
              behaviour({ body: { bytes: new Uint8Array(size), streamed } }),
              file,
            );
            assert.include(failure, { kind: "offline", detail: `${file} is too large` });
          }
        }
        const fits = yield* fetchThroughChannel(
          dir,
          [granted],
          behaviour({ body: { bytes: new Uint8Array(1024), streamed: true } }),
          "manifest.sig",
        );
        assert.isTrue(Exit.isSuccess(fits.exit));
      }),
    ),
  );

  it.live("asks for a fresh token only as the account it first asked as", () =>
    withChannelDir((dir) =>
      Effect.gen(function* () {
        signing.bound = Option.some("account-a");
        signing.issuedAs = [];
        const feedUrl = yield* serveChannel(dir, behaviour({ feed: [401] }));
        // Another person is bound by the time the feed answers 401 and a new token is asked for.
        const exit = yield* liveChannel(VERSION).pipe(
          Effect.flatMap((fetch) =>
            Effect.sync(() => (signing.bound = Option.some("account-b"))).pipe(
              Effect.andThen(fetch("manifest.json")),
            ),
          ),
          Effect.provide(Layer.merge(tokens([granted], feedUrl), FetchHttpClient.layer)),
          Effect.provideService(SignedHttpClient.SigningAccount, "account-a"),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.deepStrictEqual(signing.issuedAs, ["account-a"]);
      }),
    ),
  );
});

// ── The loader, end to end ─────────────────────────────────────────────────────────────────────

/**
 * The account the fake credential below is bound as, and every account it signed for. Like
 * `KevBinding`'s, it signs as whoever is bound when it is asked, and refuses when a request asks for
 * another account than that one.
 */
const signing: {
  bound: Option.Option<string>;
  signedAs: Array<string>;
  /** The account each feed token was issued for (see `tokens`). */
  issuedAs: Array<string | undefined>;
} = {
  bound: Option.none(),
  signedAs: [],
  issuedAs: [],
};
const fakeCredential = Layer.succeed(
  SignedHttpClient.SignedHttpCredential,
  SignedHttpClient.SignedHttpCredential.of({
    baseUrl: Effect.succeedSome("https://trusphere.example.test"),
    authorize: (input) =>
      Effect.sync(() => {
        const bound = Option.getOrUndefined(signing.bound);
        const asked = (input as { readonly account?: string | undefined }).account;
        if (bound === undefined || (asked !== undefined && asked !== bound)) return Option.none();
        signing.signedAs.push(bound);
        return Option.some({ authorization: `signed-as ${bound}` });
      }),
    isDeadCredentialCode: () => false,
    forget: () => Effect.void,
  }),
);
const answersOk = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ok: true }))),
  ),
);

const hostServices = Layer.mergeAll(
  SignedHttpClient.layer.pipe(Layer.provide(fakeCredential), Layer.provide(answersOk)),
  Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-addon")),
  } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
  ServerSecretStore.layer,
).pipe(Layer.provideMerge(configLayer), Layer.provideMerge(baseServices));

/**
 * A binding read from `account`: each change seen is a new generation, and the credential signs as
 * whoever it names (`signing.bound`), as `KevBinding`'s does.
 */
const binding = (account: Ref.Ref<Option.Option<string>>) => {
  let last: Option.Option<string> | undefined;
  let generation = 0;
  const read = Ref.get(account).pipe(
    Effect.tap((now) =>
      Effect.sync(() => {
        signing.bound = now;
        if (last === undefined || Option.getOrNull(last) !== Option.getOrNull(now)) {
          generation += 1;
          last = now;
        }
      }),
    ),
  );
  return Layer.succeed(KevBinding.KevBinding, {
    account: read,
    snapshot: Effect.map(read, (now) => ({ account: now, generation })),
    onAccountChange: () => Effect.void,
  } as unknown as KevBinding.KevBinding["Service"]);
};

const authLayer = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(configLayer),
  Layer.provide(baseServices),
);

describe("the loader", () => {
  it.effect("checks access again every 6 hours, and as soon as another account binds", () =>
    Effect.gen(function* () {
      const keys = yield* Effect.promise(() => generateAddonKeyPair());
      const account = yield* Ref.make(Option.some("account-a"));
      const asked = yield* Queue.unbounded<void>();
      const loader = yield* makeLoader({
        id: "work",
        truhubVersion: "0.4.0",
        apiVersion: 1,
        publicKey: keys.publicKey,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              ServerExtensionHost.ServerExtensionHost,
              ServerExtensionHost.noExtensionHost,
            ),
            Layer.succeed(
              WorkUpdateToken.WorkUpdateToken,
              WorkUpdateToken.WorkUpdateToken.of({
                issue: () =>
                  Queue.offer(asked, undefined).pipe(Effect.as(refusedWith("not-connected")())),
              }),
            ),
            binding(account),
            FetchHttpClient.layer,
          ),
        ),
      );
      yield* loader.settled;
      yield* Queue.take(asked);

      yield* TestClock.adjust("5 minutes");
      assert.strictEqual(yield* Queue.size(asked), 0);

      yield* Ref.set(account, Option.some("account-b"));
      yield* TestClock.adjust("1 minute");
      yield* Queue.take(asked);

      yield* TestClock.adjust("6 hours");
      yield* Queue.take(asked);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.effect("an interruption during a check interrupts the check, not a logged failure", () =>
    Effect.gen(function* () {
      const keys = yield* Effect.promise(() => generateAddonKeyPair());
      let interrupt = false;
      const loader = yield* makeLoader({
        id: "work",
        truhubVersion: "0.4.0",
        apiVersion: 1,
        publicKey: keys.publicKey,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              ServerExtensionHost.ServerExtensionHost,
              ServerExtensionHost.noExtensionHost,
            ),
            Layer.succeed(
              WorkUpdateToken.WorkUpdateToken,
              WorkUpdateToken.WorkUpdateToken.of({
                issue: () =>
                  Effect.suspend(() =>
                    interrupt ? Effect.interrupt : Effect.succeed(refusedWith("not-connected")()),
                  ),
              }),
            ),
            binding(yield* Ref.make(Option.some("account-a"))),
            FetchHttpClient.layer,
          ),
        ),
      );
      yield* loader.settled;
      interrupt = true;
      assert.isTrue(Exit.hasInterrupts(yield* Effect.exit(loader.recheck)));
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.effect(
    "a check that ends in an interruption does not stop the periodic checks; shutdown does",
    () =>
      Effect.gen(function* () {
        const keys = yield* Effect.promise(() => generateAddonKeyPair());
        const account = yield* Ref.make(Option.some("account-a"));
        const asked = yield* Queue.unbounded<void>();
        let interrupt = false;
        const loaderScope = yield* Scope.make();
        const loader = yield* makeLoader({
          id: "work",
          truhubVersion: "0.4.0",
          apiVersion: 1,
          publicKey: keys.publicKey,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(
                ServerExtensionHost.ServerExtensionHost,
                ServerExtensionHost.noExtensionHost,
              ),
              Layer.succeed(
                WorkUpdateToken.WorkUpdateToken,
                WorkUpdateToken.WorkUpdateToken.of({
                  issue: () =>
                    Queue.offer(asked, undefined).pipe(
                      Effect.andThen(
                        Effect.suspend(() =>
                          interrupt
                            ? Effect.interrupt
                            : Effect.succeed(refusedWith("not-connected")()),
                        ),
                      ),
                    ),
                }),
              ),
              binding(account),
              FetchHttpClient.layer,
            ),
          ),
          Scope.provide(loaderScope),
        );
        yield* loader.settled;
        yield* Queue.take(asked);

        // A periodic check that something inside interrupts.
        interrupt = true;
        yield* Ref.set(account, Option.some("account-b"));
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(asked);

        // The next one still runs.
        interrupt = false;
        yield* Ref.set(account, Option.some("account-c"));
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(asked);
        assert.strictEqual(yield* Queue.size(asked), 0);

        // Shutdown stops them.
        yield* Scope.close(loaderScope, Exit.void);
        yield* Ref.set(account, Option.some("account-d"));
        yield* TestClock.adjust("7 hours");
        assert.strictEqual(yield* Queue.size(asked), 0);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.effect("an interruption that comes with a failure still reports the failure", () =>
    Effect.gen(function* () {
      const logged: Array<Logger.Options<unknown>> = [];
      const exit = yield* Effect.exit(
        recoverUnlessInterrupted(() => Effect.void)(
          Effect.failCause(
            Cause.fromReasons([
              Cause.makeInterruptReason(),
              Cause.makeFailReason("the disk refused"),
            ]),
          ),
        ).pipe(
          Effect.provide(
            Logger.layer([Logger.make((entry) => logged.push(entry))], {
              mergeWithExisting: false,
            }),
          ),
        ),
      );
      assert.isTrue(Exit.hasInterrupts(exit));
      assert.isTrue(
        logged.some((entry) => Logger.formatLogFmt.log(entry).includes("the disk refused")),
      );
    }),
  );

  it.effect("clears what a crash left in the cache when it starts", () =>
    Effect.gen(function* () {
      const root = yield* addonRoot;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const versionDir = path.join(root, "0.4.0");
      const current = "b".repeat(64);
      yield* fs.makeDirectory(path.join(versionDir, current), { recursive: true });
      yield* fs.makeDirectory(path.join(versionDir, "a".repeat(64)), { recursive: true });
      yield* fs.makeDirectory(path.join(versionDir, `${"c".repeat(64)}-0123456789abcdef`));
      yield* fs.makeDirectory(path.join(versionDir, ".staging-0123456789abcdef"));
      yield* fs.writeFileString(path.join(versionDir, ".tmp-0123456789abcdef"), current);
      yield* fs.writeFileString(path.join(versionDir, "current"), `${current}\n`);
      yield* fs.writeFileString(path.join(root, ".tmp-fedcba9876543210"), "{}");
      // What a refusal moved aside and had not deleted when the server stopped.
      yield* fs.makeDirectory(path.join(root, ".revoked-0123456789abcdef", "0.4.0"), {
        recursive: true,
      });
      // Names this code never makes are not its to remove.
      yield* fs.writeFileString(path.join(versionDir, "notes.txt"), "mine");
      yield* fs.makeDirectory(path.join(root, "backup"));

      const loader = yield* makeLoader({
        id: "work",
        truhubVersion: "0.4.0",
        apiVersion: 1,
        publicKey: "",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              ServerExtensionHost.ServerExtensionHost,
              ServerExtensionHost.noExtensionHost,
            ),
            tokens([refusedWith("error")], ""),
            binding(yield* Ref.make(Option.none<string>())),
            FetchHttpClient.layer,
          ),
        ),
      );
      yield* loader.settled;
      assert.deepStrictEqual((yield* fs.readDirectory(versionDir)).toSorted(), [
        current,
        "current",
        "notes.txt",
      ]);
      assert.deepStrictEqual((yield* fs.readDirectory(root)).toSorted(), ["0.4.0", "backup"]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );
});

/** An extension directory, built and signed as an add-on with id `id`, on a local channel. */
const signedChannel = (extensionDir: string, id: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-addon-build-" });
    const keys = yield* Effect.promise(() => generateAddonKeyPair());
    yield* Effect.promise(async () => {
      await buildAddon({ extensionDir, outDir: dir, id, truhubVersion: VERSION });
    });
    const manifestBytes = yield* fs.readFile(path.join(dir, "manifest.json"));
    yield* fs.writeFile(
      path.join(dir, "manifest.sig"),
      yield* Effect.promise(() => signAddonManifest(manifestBytes, keys.privateKey)),
    );
    const feedUrl = yield* serveChannel(dir);
    const expected: AddonExpectation = {
      id,
      truhubVersion: VERSION,
      apiVersion: EXTENSION_API_VERSION,
      publicKey: keys.publicKey,
    };
    return { dir, feedUrl, expected };
  });

/** The example extension, built and signed as an add-on, on a local channel. */
const exampleChannel = signedChannel(FIXTURE, "example");

/**
 * A test add-on with one of each entry point: a call (`ext.probe.ping`), a stream that sends one
 * value and then stays open (`ext.probe.ticks`) and an agent tool (`ext_probe_echo`), plus a call
 * and a tool that never answer (`ext.probe.hold`, `ext_probe_hold`). Written for the test, so the
 * shared example fixture keeps its shape.
 */
const PROBE_SOURCES: Readonly<Record<string, string>> = {
  "contracts.ts": `
import { defineExtensionContracts, ExtensionError } from "@t3tools/extension-api";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

const ProbePing = Rpc.make("ext.probe.ping", {
  payload: Schema.Struct({ name: Schema.String }),
  success: Schema.Struct({ greeting: Schema.String }),
  error: ExtensionError,
});
const ProbeHold = Rpc.make("ext.probe.hold", {
  payload: Schema.Struct({}),
  success: Schema.Struct({}),
  error: ExtensionError,
});
const ProbeTicks = Rpc.make("ext.probe.ticks", {
  payload: Schema.Struct({}),
  success: Schema.Number,
  error: ExtensionError,
  stream: true,
});
export const extensionContracts = defineExtensionContracts({
  id: "probe",
  rpcs: RpcGroup.make(ProbePing, ProbeHold, ProbeTicks),
  access: { "ext.probe.ping": "read", "ext.probe.hold": "read", "ext.probe.ticks": "read" },
});
`,
  "server.ts": `
import { defineExtensionTool, defineServerExtension } from "@t3tools/extension-api/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { extensionContracts } from "./contracts.ts";

// Tells the test a held call has started, then never answers.
const held = () =>
  Effect.sync(() => (globalThis as { __probeHeld?: () => void }).__probeHeld?.()).pipe(
    Effect.andThen(Effect.never),
  );

export const registerServerExtension = defineServerExtension(extensionContracts, (ctx) =>
  Effect.gen(function* () {
    // Every context a registration was given, for the test to try its stores after.
    (globalThis as { __probeCtxs?: Array<unknown> }).__probeCtxs?.push(ctx);
    yield* ctx.handle({
      "ext.probe.ping": ({ name }) => Effect.succeed({ greeting: "Hello, " + name }),
      "ext.probe.hold": () => held(),
      "ext.probe.ticks": () => Stream.concat(Stream.make(1), Stream.never),
    });
    yield* ctx.addAgentTool(
      defineExtensionTool({
        name: "ext_probe_echo",
        description: "Echoes its text.",
        parameters: Schema.Struct({ text: Schema.String }),
        success: Schema.Struct({ text: Schema.String }),
        access: "read",
        handle: ({ text }) => Effect.succeed({ text }),
      }),
    );
    yield* ctx.addAgentTool(
      defineExtensionTool({
        name: "ext_probe_hold",
        description: "Never answers.",
        parameters: Schema.Struct({}),
        success: Schema.Struct({}),
        access: "read",
        handle: () => held(),
      }),
    );
  }),
);
`,
  "web.ts": `
import { defineWebExtension } from "@t3tools/extension-api/web";

export const registerWebExtension = defineWebExtension(() => {});
`,
};

const probeChannel = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-addon-probe-" });
  for (const [name, source] of Object.entries(PROBE_SOURCES)) {
    yield* fs.writeFileString(path.join(dir, name), source);
  }
  return yield* signedChannel(dir, "probe");
});

type Handler = (payload: unknown, options: unknown) => unknown;

/**
 * The probe add-on running from its channel behind `wrap`'s host, with the real web route and an
 * owner session. `refuse` makes TruSphere answer 403 from then on, `grant` grant it again. Its
 * entry points are taken once, as a socket or agent session opened before any refusal holds them.
 */
const revocationHarness = (
  wrap: (
    host: ServerExtensionHost.ServerExtensionHost["Service"],
  ) => ServerExtensionHost.ServerExtensionHost["Service"],
  options: {
    /** How long the host waits for the add-on's cleanup, and the loader for the host. */
    readonly cleanupDeadline?: Duration.Input;
    readonly switchDeadline?: Duration.Input;
    readonly cacheCleanupDeadline?: Duration.Input;
    readonly cacheLockDeadline?: Duration.Input;
    readonly resolveDeadline?: Duration.Input;
    readonly leaseTtl?: Duration.Input;
    readonly decisionDeadline?: Duration.Input;
    readonly bindingDeadline?: Duration.Input;
    readonly installDeadline?: Duration.Input;
    /** The file system the loader sees; the channel and the host use the real one. */
    readonly fs?: (fs: FileSystem.FileSystem) => FileSystem.FileSystem;
  } = {},
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const realFs = yield* FileSystem.FileSystem;
    const { feedUrl, expected } = yield* probeChannel;
    const noop: RegisterServerExtension = () => Effect.void;
    const host = yield* ServerExtensionHost.makeHost(null, noop, {
      cleanupDeadline: options.cleanupDeadline ?? "200 millis",
    });
    let answer: (feedUrl: string, account: string | undefined) => TokenAnswer = granted;
    const account = yield* Ref.make(Option.some("account-a"));
    signing.bound = Option.some("account-a");
    signing.signedAs = [];
    signing.issuedAs = [];
    // Moves on with every write of the binding, as `KevBinding`'s does.
    let generation = 0;
    // Told when the binding is written, as `KevBinding` tells them.
    const bindingListeners = new Set<
      (next: Option.Option<string> | "unknown", expiresAt: number | null) => Effect.Effect<void>
    >();
    // When the binding runs out, as `KevBinding.snapshot` reports it; null: not reported.
    let bindingExpiresAt: number | null = null;
    // Runs before each read of the binding while set.
    let onBindingRead: Effect.Effect<void> | undefined;
    // Runs as TruSphere is asked, before it answers, while set.
    let onDecision: Effect.Effect<void> | undefined;
    // Runs once TruSphere has answered for a feed token, while set.
    let onIssued: Effect.Effect<void> | undefined;
    const contexts: Array<ServerExtensionContext> = [];
    (globalThis as { __probeCtxs?: Array<unknown> }).__probeCtxs = contexts;
    const optional = <K extends string>(key: K, value: Duration.Input | undefined) =>
      (value === undefined ? {} : { [key]: value }) as Partial<Record<K, Duration.Input>>;
    const loader = yield* makeLoader(expected, {
      ...optional("leaseTtl", options.leaseTtl),
      ...optional("decisionDeadline", options.decisionDeadline),
      ...optional("bindingDeadline", options.bindingDeadline),
      ...optional("installDeadline", options.installDeadline),
      switchDeadline: options.switchDeadline ?? "1 second",
      cacheCleanupDeadline: options.cacheCleanupDeadline ?? "1 minute",
      ...(options.cacheLockDeadline === undefined
        ? {}
        : { cacheLockDeadline: options.cacheLockDeadline }),
      ...(options.resolveDeadline === undefined
        ? {}
        : { resolveDeadline: options.resolveDeadline }),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(FileSystem.FileSystem, (options.fs ?? ((fs) => fs))(realFs)),
          Layer.succeed(ServerExtensionHost.ServerExtensionHost, wrap(host)),
          tokens(
            [(url, as) => answer(url, as)],
            feedUrl,
            undefined,
            () => onDecision ?? Effect.void,
            () => onIssued ?? Effect.void,
          ),
          Layer.succeed(KevBinding.KevBinding, {
            account: Effect.suspend(() => onBindingRead ?? Effect.void).pipe(
              Effect.andThen(Ref.get(account)),
            ),
            snapshot: Effect.suspend(() => onBindingRead ?? Effect.void).pipe(
              Effect.andThen(Ref.get(account)),
              Effect.map((now) => ({ account: now, generation, expiresAt: bindingExpiresAt })),
            ),
            onAccountChange: (
              listener: (
                next: Option.Option<string> | "unknown",
                expiresAt: number | null,
              ) => Effect.Effect<void>,
            ) =>
              Effect.acquireRelease(
                Effect.sync(() => void bindingListeners.add(listener)),
                () => Effect.sync(() => void bindingListeners.delete(listener)),
              ),
          } as unknown as KevBinding.KevBinding["Service"]),
          FetchHttpClient.layer,
        ),
      ),
    );
    yield* loader.settled;
    const running = Option.getOrThrow(yield* loader.running);
    const auth = yield* Layer.build(authLayer).pipe(
      Effect.map((context) => Context.get(context, EnvironmentAuth.EnvironmentAuth)),
    );
    const owner = yield* auth.issueSession({
      scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
    });
    const routeServer = yield* Layer.build(
      HttpRouter.serve(routeLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(AddonLoader, loader),
            Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const client = Context.get(routeServer, HttpClient.HttpClient);
    const webJs = client
      .execute(
        HttpClientRequest.get(addonWebRoute(running.manifestSha256, "web.js")).pipe(
          HttpClientRequest.bearerToken(owner.token),
        ),
      )
      .pipe(Effect.map((response) => response.status));
    const { rpcHandlers, tools } = yield* host.current;
    const ping = (rpcHandlers["ext.probe.ping"] as unknown as Handler)(
      { name: "Ada" },
      {},
    ) as Effect.Effect<unknown>;
    const echo = tools.find((tool) => tool.name === "ext_probe_echo");
    const holdTool = tools.find((tool) => tool.name === "ext_probe_hold");
    if (echo === undefined || holdTool === undefined) {
      return yield* Effect.die(new Error("the probe has no agent tools"));
    }
    const hold = Effect.suspend(
      () => (rpcHandlers["ext.probe.hold"] as unknown as Handler)({}, {}) as Effect.Effect<unknown>,
    );
    /** Opens the stream and waits for its first tick; `received` counts every tick after. */
    const openTicks = Effect.gen(function* () {
      const received = yield* Ref.make(0);
      const first = yield* Deferred.make<void>();
      const fiber = yield* (
        (rpcHandlers["ext.probe.ticks"] as unknown as Handler)({}, {}) as Stream.Stream<unknown>
      ).pipe(
        Stream.runForEach(() =>
          Ref.update(received, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(first, undefined)),
          ),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(first);
      return { received, fiber };
    });
    const config = yield* ServerConfig.ServerConfig;
    const cached = path.join(config.stateDir, "addons", "probe", VERSION);
    return {
      loader,
      host,
      webJs,
      ping: Effect.exit(ping),
      tool: Effect.exit(echo.handle({ text: "hi" })),
      /** A call, and a tool use, that never answer while the add-on is available. */
      hold: Effect.exit(hold),
      holdTool: Effect.exit(holdTool.handle({})),
      openTicks,
      cached,
      refuse: () => {
        answer = refusedWith("disabled", 403);
      },
      grant: () => {
        answer = granted;
      },
      outage: () => {
        answer = refusedWith("error", 502);
      },
      /**
       * Binds this server to another account (None: unbound) behind the server's back, as another
       * TruSphere setting or relay key does: nothing is told.
       */
      rebind: (next: Option.Option<string>) =>
        Ref.set(account, next).pipe(Effect.tap(() => Effect.sync(() => (signing.bound = next)))),
      /**
       * Writes a binding for `next` (None: forgets it), running out at `expiresAt`, as `KevBinding`
       * does: listeners are told.
       */
      writeBinding: (next: Option.Option<string>, expiresAt: number | null = null) =>
        Ref.set(account, next).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              signing.bound = next;
              bindingExpiresAt = expiresAt;
              generation += 2;
            }),
          ),
          Effect.andThen(
            Effect.suspend(() =>
              Effect.forEach([...bindingListeners], (listener) => listener(next, expiresAt), {
                discard: true,
              }),
            ),
          ),
        ),
      /** A write of the binding whose outcome is not known, as `KevBinding` tells it. */
      writeUnknown: Effect.suspend(() => {
        generation += 2;
        return Effect.forEach([...bindingListeners], (listener) => listener("unknown", null), {
          discard: true,
        });
      }),
      /** The binding runs out at `at` (test-clock millis) from now on. */
      bindingExpiresAt: (at: number) => {
        bindingExpiresAt = at;
      },
      /** TruSphere's answer, by the account the token is asked for, from now on. */
      answerBy: (by: (feedUrl: string, account: string | undefined) => TokenAnswer) => {
        answer = by;
      },
      /** Runs `hook` once TruSphere answered for a feed token; undefined stops it. */
      onIssued: (hook: Effect.Effect<void> | undefined) => {
        onIssued = hook;
      },
      /** Runs `hook` before every read of the binding from now on; undefined stops it. */
      onBindingRead: (hook: Effect.Effect<void> | undefined) => {
        onBindingRead = hook;
      },
      /** Runs `hook` as TruSphere is asked, before it answers; undefined stops it. */
      onDecision: (hook: Effect.Effect<void> | undefined) => {
        onDecision = hook;
      },
      /**
       * Each registration's context so far, trying its secrets, its settings and a signed request:
       * what a worker of it could reach. One exit per context and store.
       */
      capability: Effect.forEach(contexts, (ctx) =>
        Effect.all([
          Effect.exit(ctx.secrets.get("probe")),
          Effect.exit(ctx.settings.set("probe", Schema.String, "x")),
          Effect.exit(ctx.http.execute({ method: "GET", path: "/api/probe" })),
        ]),
      ).pipe(Effect.map((all): ReadonlyArray<Exit.Exit<unknown, unknown>> => all.flat())),
      /** A signed request from the latest registration's context. */
      signedRequest: Effect.suspend(() => {
        const ctx = contexts.at(-1);
        return ctx === undefined
          ? Effect.die(new Error("no registration yet"))
          : Effect.exit(ctx.http.execute({ method: "GET", path: "/api/probe" }));
      }),
    };
  });

/**
 * Runs `body` on the test clock, which reports each wait of one of `durations` as it begins.
 * `pass(d)` waits for a wait of `d` to begin, then moves the clock past it: a deadline passes only
 * once something is waiting on it, and no real time goes by. `beginsAfter(d)` forgets the waits
 * begun so far, and gives what waits for a wait of `d` that begins from then on.
 */
const withDeadlines = <A, E, R>(
  durations: ReadonlyArray<Duration.Input>,
  body: (
    pass: (duration: Duration.Input) => Effect.Effect<void>,
    beginsAfter: (duration: Duration.Input) => Effect.Effect<Effect.Effect<void>>,
    drive: (fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<void>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith(Effect.succeed);
    const millis = (duration: Duration.Input) =>
      Duration.toMillis(Duration.fromInputUnsafe(duration));
    const watched = new Set(durations.map(millis));
    const started = yield* Queue.unbounded<number>();
    const clock: Clock.Clock = {
      ...testClock,
      sleep: (duration) =>
        Effect.suspend(() =>
          watched.has(Duration.toMillis(duration))
            ? Queue.offer(started, Duration.toMillis(duration))
            : Effect.void,
        ).pipe(Effect.andThen(testClock.sleep(duration))),
    };
    const pass = (duration: Duration.Input) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* Queue.take(started), millis(duration));
        yield* TestClock.adjust(duration);
      });
    const beginsAfter = (duration: Duration.Input) =>
      Queue.clear(started).pipe(
        Effect.as(
          Effect.gen(function* () {
            while ((yield* Queue.take(started)) !== millis(duration)) {
              // Another deadline began; keep waiting for this one.
            }
          }),
        ),
      );
    // Passes each watched wait as it begins until `fiber` ends. Unlike `endsWithin`, it never moves
    // the clock while real work (a download) is under way.
    const drive = (fiber: Fiber.Fiber<unknown, unknown>) =>
      Effect.gen(function* () {
        while (true) {
          const next = yield* Effect.raceFirst(
            Queue.take(started).pipe(Effect.asSome),
            Fiber.await(fiber).pipe(Effect.as(Option.none<number>())),
          );
          if (Option.isNone(next)) return;
          yield* TestClock.adjust(Duration.millis(next.value));
        }
      });
    return yield* body(pass, beginsAfter, drive).pipe(Effect.provideService(Clock.Clock, clock));
  });

/**
 * Whether `fiber` ends within `bound` of test-clock time. The clock moves past every deadline up to
 * the bound, in order, so a hang shows as false instead of a test that never ends.
 */
const endsWithin = (fiber: Fiber.Fiber<unknown, unknown>, bound: Duration.Input = "1 hour") =>
  Effect.gen(function* () {
    const waiting = yield* Effect.forkChild(Fiber.await(fiber).pipe(Effect.timeoutOption(bound)));
    yield* TestClock.adjust(bound);
    return Option.isSome(yield* Fiber.join(waiting));
  });

/**
 * Waits, with no test time moved, until `done` holds. It is read again at each change the host
 * announces (a registration, or the loader's gate opening or shutting), never after a guess at
 * the scheduling: real work (a registration reads the settings file) can take any number of turns.
 * Fails after 10 seconds of real time, so a state that never comes is reported, not a hang.
 */
const untilAnnounced = (
  host: ServerExtensionHost.ServerExtensionHost["Service"],
  done: Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    const reached = yield* TestClock.withLive(
      Effect.timeoutOption(
        Effect.gen(function* () {
          while (true) {
            const seen = yield* host.snapshot;
            if (yield* done) return;
            yield* seen.changed;
          }
        }),
        "10 seconds",
      ),
    );
    assert.isTrue(Option.isSome(reached), "the host never announced the state waited for");
  });

/**
 * `ended` ends once the loader has logged that an earlier switch of the host ended late, which it
 * does after that end has voided whatever answer or gate opening it overturned. `layer` must be
 * provided around the test for the loader to log through it.
 */
const lateSwitchEnd = () => {
  let ended!: () => void;
  const logged = new Promise<void>((resolve) => {
    ended = resolve;
  });
  return {
    layer: Logger.layer(
      [
        Logger.make((entry) => {
          if (Logger.formatLogFmt.log(entry).includes("switch of the add-on host ended late")) {
            ended();
          }
        }),
      ],
      { mergeWithExisting: true },
    ),
    ended: Effect.promise(() => logged),
  };
};

/** Work is open: the loader's gate and the host's registration, as clients would see it. */
const workOpen = Effect.sync(() => isExtensionAvailable());

/** Work is off and the host holds no registration. */
const hostOff = (host: ServerExtensionHost.ServerExtensionHost["Service"]) =>
  Effect.map(host.current, (now) => Option.isNone(now.activeId) && !isExtensionAvailable());

/** Sets what the probe's held call and tool do as they start. */
const onHeld = (started: () => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      (globalThis as { __probeHeld?: () => void }).__probeHeld = started;
    }),
    () =>
      Effect.sync(() => {
        delete (globalThis as { __probeHeld?: () => void }).__probeHeld;
      }),
  );

/** What refusals moved aside in the cache and have not deleted yet. */
const asideIn = (harness: { readonly cached: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fs.readDirectory(path.dirname(harness.cached));
    return names.filter((name) => name.startsWith(".revoked-"));
  });

/**
 * All off: the gate is shut (web route, RPC, tool, the open stream), the host's registration is
 * detached, and no registration's context reaches the person's stores. `hostHeld` is only for a
 * host the test itself breaks so that it cannot switch off: its registration is then still there,
 * and must be inert.
 */
const assertAllOff = (
  harness: Effect.Success<ReturnType<typeof revocationHarness>>,
  ticks?: { readonly received: Ref.Ref<number>; readonly fiber: Fiber.Fiber<void, unknown> },
  options: { readonly hostHeld?: boolean } = {},
) =>
  Effect.gen(function* () {
    assert.strictEqual(yield* harness.webJs, 404);
    assert.isTrue(Exit.isFailure(yield* harness.ping));
    assert.isTrue(Exit.isFailure(yield* harness.tool));
    assert.isFalse(Option.getOrThrow(yield* harness.loader.running).available);
    if (options.hostHeld !== true) {
      assert.isTrue(Option.isNone((yield* harness.host.current).activeId), "host still registered");
    }
    const reached = yield* harness.capability;
    assert.isAbove(reached.length, 0);
    for (const exit of reached)
      assert.isTrue(Exit.isFailure(exit), "a context still reaches stores");
    if (ticks !== undefined) {
      // The stream that was open ends (it would otherwise stay open), having sent only its first.
      yield* Fiber.await(ticks.fiber);
      assert.strictEqual(yield* Ref.get(ticks.received), 1);
    }
  });

describe.runIf(installedExtension() === null)("the example extension as a runtime add-on", () => {
  afterAll(() => resetInstalledExtensionForTest());

  it.live(
    "downloads, verifies and installs it; its RPC, tool and web files work; losing access turns it off",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { dir, feedUrl, expected } = yield* exampleChannel;
        const noop: RegisterServerExtension = () => Effect.void;
        const account = yield* Ref.make(Option.some("account-a"));

        // Without access: no add-on, and the app stays without an extension.
        const deniedHost = yield* ServerExtensionHost.makeHost(null, noop);
        const denied = yield* makeLoader(expected).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ServerExtensionHost.ServerExtensionHost, deniedHost),
              tokens([refusedWith("disabled", 403)], feedUrl),
              binding(account),
              FetchHttpClient.layer,
            ),
          ),
        );
        yield* denied.settled;
        assert.isTrue(Option.isNone(yield* denied.running));
        assert.isNull(installedExtension());

        // With access: the add-on comes from the channel and runs. Access is then refused.
        let answer: (feedUrl: string) => TokenAnswer = granted;
        let meanwhile: Effect.Effect<void> = Effect.void;
        const host = yield* ServerExtensionHost.makeHost(null, noop);
        const loader = yield* makeLoader(expected).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ServerExtensionHost.ServerExtensionHost, host),
              tokens([(url) => answer(url)], feedUrl, undefined, () => meanwhile),
              binding(account),
              FetchHttpClient.layer,
            ),
          ),
        );
        yield* loader.settled;
        const running = Option.getOrThrow(yield* loader.running);
        assert.strictEqual(running.source, "channel");
        assert.deepStrictEqual(
          running.webFiles["web.js"],
          yield* fs.readFile(path.join(dir, "web.js")),
        );

        // The registry, the socket groups and authorization see it.
        assert.strictEqual(installedExtension()?.id, "example");
        assert.isTrue(isExtensionRpcMethod("ext.example.ping"));
        assert.isNotNull(lateExtensionRpcGroup(WsRpcGroup));
        assert.strictEqual(
          requiredScopeForRpcMethod("ext.example.ping"),
          AuthOrchestrationReadScope,
        );
        // It acts as the server's bound person: a narrowed client (read-only, paired) may not call it.
        assert.deepStrictEqual(clientRpcRequiredScopes("ext.example.ping", {}), [
          AuthOrchestrationReadScope,
          AuthSettingsWriteScope,
        ]);

        // Its RPC and agent tool answer through the host.
        const current = yield* host.current;
        assert.deepStrictEqual(current.activeId, Option.some("example"));
        const ping = current.rpcHandlers["ext.example.ping"] as unknown as (
          payload: unknown,
          options: unknown,
        ) => Effect.Effect<unknown>;
        assert.deepStrictEqual(yield* ping({ name: "Ada" }, {}), {
          greeting: "Hello, Ada",
          environmentId: "environment-addon",
        });
        assert.deepStrictEqual(
          current.tools.map((tool) => tool.name),
          ["ext_example_greet"],
        );

        // Its web files, through the real route: the owner's session only, one generation only.
        const auth = yield* Layer.build(authLayer).pipe(
          Effect.map((context) => Context.get(context, EnvironmentAuth.EnvironmentAuth)),
        );
        const owner = yield* auth.issueSession({
          scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
        });
        const narrowed = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
        const routeServer = yield* Layer.build(
          HttpRouter.serve(routeLayer, { disableListenLog: true, disableLogger: true }).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(AddonLoader, loader),
                Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth),
              ),
            ),
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const client = Context.get(routeServer, HttpClient.HttpClient);
        const get = (
          file: "web.js" | "manifest.sig",
          token?: string,
          digest = running.manifestSha256,
        ) =>
          client.execute(
            HttpClientRequest.get(addonWebRoute(digest, file)).pipe(
              token === undefined ? (request) => request : HttpClientRequest.bearerToken(token),
            ),
          );
        const served = yield* get("web.js", owner.token);
        assert.strictEqual(served.status, 200);
        assert.deepStrictEqual(
          new Uint8Array(yield* served.arrayBuffer),
          running.webFiles["web.js"],
        );
        assert.strictEqual((yield* get("manifest.sig", owner.token)).status, 200);
        assert.strictEqual((yield* get("web.js")).status, 401);
        assert.strictEqual((yield* get("web.js", narrowed.token)).status, 403);
        assert.strictEqual((yield* get("web.js", owner.token, "0".repeat(64))).status, 404);

        // Access refused on a recheck while the disk refuses every change: entry points refuse
        // and clients hide it all the same, before and whatever the cleanup does.
        const config = yield* ServerConfig.ServerConfig;
        const root = path.join(config.stateDir, "addons", "example");
        assert.isTrue(yield* fs.exists(path.join(root, VERSION)));
        answer = refusedWith("disabled", 403);
        yield* fs.chmod(root, 0o500);
        yield* loader.recheck;
        // A second refusal whose cleanup fails again, then an outage: the cached copy is still on
        // disk, but an outage never brings back what TruSphere refused.
        yield* loader.recheck;
        answer = refusedWith("error", 502);
        yield* loader.recheck;
        assert.isFalse(isExtensionAvailable());
        assert.strictEqual((yield* get("web.js", owner.token)).status, 404);
        yield* fs.chmod(root, 0o700);
        // (A superuser ignores the mode, so the cleanup only fails for anyone else.)
        if (process.getuid?.() !== 0) assert.isTrue(yield* fs.exists(path.join(root, VERSION)));
        assert.isFalse(isExtensionAvailable());
        assert.isFalse(Option.getOrThrow(yield* loader.running).available);
        assert.isTrue(Option.isNone((yield* host.current).activeId));
        assert.strictEqual((yield* get("web.js", owner.token)).status, 404);
        // The cleanup that failed is tried again at the next check, and the cache is gone.
        yield* loader.recheck;
        assert.isFalse(yield* fs.exists(path.join(root, VERSION)));
        assert.isUndefined(
          JSON.parse(yield* fs.readFileString(path.join(root, "state.json"))).account,
        );
        assert.isFalse(isExtensionAvailable());

        // A new grant brings it back without a restart.
        answer = granted;
        yield* loader.recheck;
        assert.isTrue(isExtensionAvailable());
        assert.strictEqual((yield* get("web.js", owner.token)).status, 200);
        assert.deepStrictEqual(yield* ping({ name: "Ada" }, {}), {
          greeting: "Hello, Ada",
          environmentId: "environment-addon",
        });

        // Another person binds while TruSphere is answering: that answer was for the first one,
        // so the add-on goes off and stays off until the new person's own check.
        meanwhile = Ref.set(account, Option.some("account-b"));
        yield* loader.recheck;
        meanwhile = Effect.void;
        assert.isFalse(isExtensionAvailable());
        assert.strictEqual((yield* get("web.js", owner.token)).status, 404);
        // Their check, with TruSphere unreachable, cannot use a cache granted to someone else.
        answer = refusedWith("error", 502);
        yield* loader.recheck;
        assert.isFalse(isExtensionAvailable());
        answer = granted;
        yield* loader.recheck;
        assert.isTrue(isExtensionAvailable());
        // An expired or dropped binding names no one: off at once, even with TruSphere offline.
        answer = refusedWith("error", 502);
        yield* Ref.set(account, Option.none());
        yield* loader.recheck;
        assert.isFalse(isExtensionAvailable());
        // A refusal that arrives while another person binds still removes the refused cache.
        yield* Ref.set(account, Option.some("account-a"));
        answer = granted;
        yield* loader.recheck;
        assert.isTrue(isExtensionAvailable());
        answer = refusedWith("disabled", 403);
        meanwhile = Ref.set(account, Option.some("account-b"));
        yield* loader.recheck;
        meanwhile = Effect.void;
        assert.isFalse(isExtensionAvailable());
        assert.isFalse(yield* fs.exists(path.join(root, VERSION)));
        assert.isUndefined(
          JSON.parse(yield* fs.readFileString(path.join(root, "state.json"))).account,
        );
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
  );

  it.live(
    "a refusal turns it off and removes its cache even when the add-on's cleanup throws",
    () =>
      Effect.gen(function* () {
        resetInstalledExtensionForTest();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { feedUrl, expected } = yield* exampleChannel;
        const noop: RegisterServerExtension = () => Effect.void;
        const host = yield* ServerExtensionHost.makeHost(null, noop);
        // The host turns it off, then the add-on's own cleanup throws.
        const throwingHost: ServerExtensionHost.ServerExtensionHost["Service"] = {
          ...host,
          setAvailable: (next) =>
            next
              ? host.setAvailable(true)
              : host
                  .setAvailable(false)
                  .pipe(Effect.andThen(Effect.die(new Error("the add-on's cleanup threw")))),
        };
        let answer: (feedUrl: string) => TokenAnswer = granted;
        const loader = yield* makeLoader(expected).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ServerExtensionHost.ServerExtensionHost, throwingHost),
              tokens([(url) => answer(url)], feedUrl),
              binding(yield* Ref.make(Option.some("account-a"))),
              FetchHttpClient.layer,
            ),
          ),
        );
        yield* loader.settled;
        assert.isTrue(Option.getOrThrow(yield* loader.running).available);
        const config = yield* ServerConfig.ServerConfig;
        const root = path.join(config.stateDir, "addons", "example");
        assert.isTrue(yield* fs.exists(path.join(root, VERSION)));

        answer = refusedWith("disabled", 403);
        yield* loader.recheck;
        assert.isFalse(isExtensionAvailable());
        assert.isFalse(Option.getOrThrow(yield* loader.running).available);
        assert.isFalse(yield* fs.exists(path.join(root, VERSION)));
      }).pipe(
        Effect.scoped,
        Effect.provide(hostServices),
        Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
      ),
  );

  const isolated = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.sync(resetInstalledExtensionForTest).pipe(
      Effect.andThen(effect),
      Effect.ensuring(Effect.sync(resetInstalledExtensionForTest)),
    );

  it.effect("a refusal whose cleanup is interrupted still leaves nothing reachable", () =>
    isolated(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let offs = 0;
        // The host turns it off, then the add-on's own cleanup interrupts (once: a cleanup runs
        // only when there is a registration to clean up).
        const harness = yield* revocationHarness((host) => ({
          ...host,
          setAvailable: (next) =>
            next
              ? host.setAvailable(true)
              : host
                  .setAvailable(false)
                  .pipe(Effect.andThen(++offs === 1 ? Effect.interrupt : Effect.succeed(false))),
        }));
        assert.strictEqual(yield* harness.webJs, 200);
        assert.isTrue(Exit.isSuccess(yield* harness.ping));
        assert.isTrue(Exit.isSuccess(yield* harness.tool));
        const ticks = yield* harness.openTicks;

        harness.refuse();
        // The interruption is the add-on's, not the check's: logged, and the check completes.
        assert.isTrue(Exit.isSuccess(yield* Effect.exit(harness.loader.recheck)));
        yield* assertAllOff(harness, ticks);
        assert.isFalse(isExtensionAvailable());
        assert.isTrue(Option.isNone((yield* harness.host.current).activeId));
        assert.isFalse(yield* fs.exists(harness.cached));

        // A later grant still brings it back.
        harness.grant();
        yield* harness.loader.recheck;
        assert.strictEqual(yield* harness.webJs, 200);
        assert.isTrue(Exit.isSuccess(yield* harness.ping));
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a refusal cancelled during the add-on's cleanup still leaves nothing reachable", () =>
    isolated(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cleaning = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        // The host turns it off; the add-on's cleanup then waits until released.
        const harness = yield* revocationHarness((host) => ({
          ...host,
          setAvailable: (next) =>
            next
              ? host.setAvailable(true)
              : host.setAvailable(false).pipe(
                  Effect.tap(() => Deferred.succeed(cleaning, undefined)),
                  Effect.tap(() => Deferred.await(release)),
                ),
        }));
        assert.strictEqual(yield* harness.webJs, 200);
        const ticks = yield* harness.openTicks;

        harness.refuse();
        const check = yield* Effect.forkChild(harness.loader.recheck);
        yield* Deferred.await(cleaning);
        // Cancelled from outside while the cleanup runs: the check stops; the cleanup goes on.
        yield* Effect.sync(() => check.interruptUnsafe());
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(check)));
        yield* assertAllOff(harness, ticks);
        assert.isFalse(isExtensionAvailable());
        assert.isTrue(Option.isNone((yield* harness.host.current).activeId));

        // The removal the cancelled check started was not cancelled with it: the next check
        // finds the cache gone, or removes it.
        yield* Deferred.succeed(release, undefined);
        yield* harness.loader.recheck;
        assert.isFalse(yield* fs.exists(harness.cached));
        yield* assertAllOff(harness);
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a refusal cuts off calls and tool uses already in flight", () =>
    isolated(
      Effect.gen(function* () {
        const started = yield* Queue.unbounded<void>();
        yield* onHeld(() => Queue.offerUnsafe(started, undefined));
        const harness = yield* revocationHarness((host) => host);
        const call = yield* Effect.forkChild(harness.hold);
        const toolUse = yield* Effect.forkChild(harness.holdTool);
        yield* Queue.take(started);
        yield* Queue.take(started);

        harness.refuse();
        yield* harness.loader.recheck;
        // Both end, refused, though the add-on's handlers never answered.
        assert.isTrue(Exit.hasDies(yield* Fiber.join(call)));
        const tool = yield* Fiber.join(toolUse);
        assert.deepStrictEqual(
          Exit.isFailure(tool) ? Option.getOrUndefined(Exit.findErrorOption(tool)) : undefined,
          {
            code: "capability_denied",
            message: "The probe extension is not available to this server's account.",
          },
        );
        yield* assertAllOff(harness);
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect(
    "a host that fails before switching off leaves nothing reachable, open streams included, and is asked again",
    () =>
      isolated(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let offAttempts = 0;
          // The first switch off fails before the host does anything: it publishes nothing and
          // keeps the registration. Later ones work.
          const harness = yield* revocationHarness((host) => ({
            ...host,
            setAvailable: (next) =>
              Effect.suspend(() => {
                if (next) return host.setAvailable(true);
                offAttempts += 1;
                return offAttempts === 1
                  ? Effect.die(new Error("the host broke before switching"))
                  : host.setAvailable(false);
              }),
          }));
          assert.strictEqual(yield* harness.webJs, 200);
          assert.isTrue(Exit.isSuccess(yield* harness.ping));
          const ticks = yield* harness.openTicks;

          harness.refuse();
          yield* harness.loader.recheck;
          assert.strictEqual(offAttempts, 1);
          // The host still holds the registration, but the loader's own gate refuses it all, and
          // the stream that was already open stops.
          assert.isTrue(Option.isSome((yield* harness.host.current).activeId));
          yield* assertAllOff(harness, ticks, { hostHeld: true });
          assert.isFalse(yield* fs.exists(harness.cached));

          // The next check asks the host again, though the loader already has it off.
          yield* harness.loader.recheck;
          assert.strictEqual(offAttempts, 2);
          assert.isTrue(Option.isNone((yield* harness.host.current).activeId));
          assert.isFalse(isExtensionAvailable());
          yield* assertAllOff(harness);
          // And once the host is off, nothing asks it again.
          yield* harness.loader.recheck;
          assert.strictEqual(offAttempts, 2);
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "a refusal whose add-on cleanup never ends still turns it off, removes the cache, keeps checking and lets the server stop",
    () =>
      isolated(
        withDeadlines(["200 millis"], (pass) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const cleanupStarted = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const harnessScope = yield* Scope.make();
            let registrations = 0;
            // The add-on's first registration leaves a finalizer that never ends until released:
            // a finalizer runs uninterruptibly, so nothing can cut it short.
            const harness = yield* revocationHarness((host) => ({
              ...host,
              install: (contracts, register, addon) =>
                host.install(
                  contracts,
                  (ctx) =>
                    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- a registration may fail with anything
                    register(ctx).pipe(
                      Effect.tap(() =>
                        ++registrations === 1
                          ? Effect.addFinalizer(() =>
                              Deferred.succeed(cleanupStarted, undefined).pipe(
                                Effect.andThen(Deferred.await(release)),
                              ),
                            )
                          : Effect.void,
                      ),
                    ),
                  addon,
                ),
            })).pipe(Scope.provide(harnessScope));
            const ticks = yield* harness.openTicks.pipe(Scope.provide(harnessScope));
            assert.strictEqual(yield* harness.webJs, 200);

            harness.refuse();
            // The check ends once the host's wait for the cleanup has run out.
            const check = yield* Effect.forkChild(harness.loader.recheck);
            yield* Deferred.await(cleanupStarted);
            yield* pass("200 millis");
            yield* Fiber.join(check);
            // All of this while the cleanup is still blocked.
            assert.isTrue(Option.isNone(yield* Deferred.poll(release)));
            yield* assertAllOff(harness, ticks);
            assert.isFalse(isExtensionAvailable());
            assert.isTrue(Option.isNone((yield* harness.host.current).activeId));
            assert.isFalse(yield* fs.exists(harness.cached));

            // The next check runs, and a grant brings it back, the cleanup still blocked.
            yield* harness.loader.recheck;
            harness.grant();
            yield* harness.loader.recheck;
            assert.strictEqual(registrations, 2);
            assert.strictEqual(yield* harness.webJs, 200);
            assert.isTrue(Exit.isSuccess(yield* harness.ping));
            assert.isTrue(Exit.isSuccess(yield* harness.tool));

            // The server stops though the cleanup never finished.
            yield* Scope.close(harnessScope, Exit.void);
            assert.isTrue(Option.isNone(yield* Deferred.poll(release)));
            yield* Deferred.succeed(release, undefined);
          }),
        ).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect("a host that never answers a switch leaves it off, and the check finishes", () =>
    isolated(
      withDeadlines(["200 millis"], (pass) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          let hang = false;
          const harness = yield* revocationHarness(
            (host) => ({
              ...host,
              setAvailable: (next) =>
                Effect.suspend(() => (hang ? Effect.never : host.setAvailable(next))),
            }),
            { switchDeadline: "200 millis" },
          );
          const ticks = yield* harness.openTicks;
          hang = true;
          harness.refuse();
          const checking = yield* Effect.forkChild(harness.loader.recheck);
          yield* pass("200 millis");
          yield* Fiber.join(checking);
          yield* assertAllOff(harness, ticks, { hostHeld: true });
          assert.isFalse(yield* fs.exists(harness.cached));
          // Still unanswered at the next check: it stays off, and the check finishes.
          harness.grant();
          // It is asked off again, once as the check starts and once before switching on.
          const rechecking = yield* Effect.forkChild(harness.loader.recheck);
          yield* pass("200 millis");
          yield* pass("200 millis");
          yield* Fiber.join(rechecking);
          yield* assertAllOff(harness, undefined, { hostHeld: true });
        }),
      ).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect(
    "a host that hung comes back on once it answers again, though its first request never ended",
    () =>
      isolated(
        withDeadlines(["1 second"], (pass) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            let hang = false;
            const asked = yield* Queue.unbounded<boolean>();
            const release = yield* Deferred.make<void>();
            // While `hang` is set, a switch waits, uninterruptibly, until released, then switches.
            const harness = yield* revocationHarness(
              (host) => ({
                ...host,
                setAvailable: (next) =>
                  Effect.suspend(() =>
                    hang
                      ? Effect.uninterruptible(
                          Queue.offer(asked, next).pipe(
                            Effect.andThen(Deferred.await(release)),
                            Effect.andThen(host.setAvailable(next)),
                          ),
                        )
                      : host.setAvailable(next),
                  ),
              }),
              { switchDeadline: "1 second" },
            );
            hang = true;
            harness.refuse();
            const refused = yield* Effect.forkChild(harness.loader.recheck);
            assert.isFalse(yield* Queue.take(asked));
            yield* pass("1 second");
            yield* Fiber.join(refused);
            yield* assertAllOff(harness, undefined, { hostHeld: true });
            assert.isFalse(yield* fs.exists(harness.cached));

            // The host answers new requests again; the first is still stuck. A grant turns it on.
            hang = false;
            harness.grant();
            yield* harness.loader.recheck;
            assert.isTrue(Option.isNone(yield* Deferred.poll(release)));
            assert.strictEqual(yield* harness.webJs, 200);
            assert.isTrue(Exit.isSuccess(yield* harness.ping));
            assert.isTrue(Exit.isSuccess(yield* harness.tool));

            // The stuck request ends late and switches the host off under the loader: what the host
            // held refuses, and the next check, seeing an answer it did not ask for, switches it
            // off and on again.
            const before = yield* harness.host.snapshot;
            yield* Deferred.succeed(release, undefined);
            yield* before.changed;
            assert.isTrue(Exit.isFailure(yield* harness.ping));
            yield* harness.loader.recheck;
            assert.strictEqual(yield* harness.webJs, 200);
            assert.isTrue(Exit.isSuccess(yield* harness.ping));
          }),
        ).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect("a grant after switch-offs that failed never reopens the stale registration", () =>
    isolated(
      Effect.gen(function* () {
        let offBroken = true;
        let offAttempts = 0;
        let onWhileRegistered = 0;
        // Every switch off fails before the host does anything, until it is mended.
        const harness = yield* revocationHarness((host) => ({
          ...host,
          setAvailable: (next) =>
            Effect.gen(function* () {
              if (next) {
                if (Option.isSome((yield* host.current).activeId)) onWhileRegistered += 1;
                return yield* host.setAvailable(true);
              }
              offAttempts += 1;
              if (offBroken) return yield* Effect.die(new Error("the host broke before switching"));
              return yield* host.setAvailable(false);
            }),
        }));
        assert.isTrue(Exit.isSuccess(yield* harness.ping));

        harness.refuse();
        yield* harness.loader.recheck;
        yield* harness.loader.recheck;
        assert.isTrue(offAttempts >= 2);
        // TruSphere grants it again while the old registration was never confirmed off.
        harness.grant();
        yield* harness.loader.recheck;
        assert.strictEqual(onWhileRegistered, 0);
        assert.isTrue(Option.isSome((yield* harness.host.current).activeId));
        yield* assertAllOff(harness, undefined, { hostHeld: true });

        // Once the host confirms it off, the grant registers it afresh.
        offBroken = false;
        yield* harness.loader.recheck;
        assert.strictEqual(onWhileRegistered, 0);
        assert.strictEqual(yield* harness.webJs, 200);
        assert.isTrue(Exit.isSuccess(yield* harness.ping));
        assert.isTrue(Exit.isSuccess(yield* harness.tool));
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  /** A file system whose removals stall while `stalled()` says so, offering each to `removing`. */
  const stallingRemovals =
    (stalled: () => boolean, removing: Queue.Queue<void>, release: Effect.Effect<void>) =>
    (fs: FileSystem.FileSystem): FileSystem.FileSystem => ({
      ...fs,
      remove: (path, options) =>
        Effect.suspend(() =>
          stalled()
            ? Queue.offer(removing, undefined).pipe(
                Effect.andThen(release),
                Effect.andThen(fs.remove(path, options)),
              )
            : fs.remove(path, options),
        ),
    });

  /** A file system whose renames and removals stall, uninterruptibly, while `stalled()` says so. */
  const stallingUninterruptibly =
    (stalled: () => boolean, stalling: Queue.Queue<void>, release: Effect.Effect<void>) =>
    (fs: FileSystem.FileSystem): FileSystem.FileSystem => {
      const hold = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.suspend(() =>
          stalled()
            ? Effect.uninterruptible(Queue.offer(stalling, undefined).pipe(Effect.andThen(release)))
            : Effect.void,
        ).pipe(Effect.andThen(effect));
      return {
        ...fs,
        rename: (from, to) => hold(fs.rename(from, to)),
        remove: (path, options) => hold(fs.remove(path, options)),
      };
    };

  it.effect(
    "a refusal whose disk stalls uninterruptibly ends its check on time, holds no later check, and is removed once the disk recovers",
    () =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* withDeadlines(["45 seconds"], (pass) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              let stall = false;
              const stalling = yield* Queue.unbounded<void>();
              const harness = yield* revocationHarness((host) => host, {
                cacheCleanupDeadline: "45 seconds",
                cacheLockDeadline: "20 seconds",
                fs: stallingUninterruptibly(() => stall, stalling, Deferred.await(release)),
              });

              // The disk stalls the removal, holding the cache's lock, and nothing can cut it
              // short: the check still ends at the removal's deadline.
              stall = true;
              harness.refuse();
              const refused = yield* Effect.forkDetach(harness.loader.recheck);
              yield* Queue.take(stalling);
              yield* pass("45 seconds");
              assert.isTrue(yield* endsWithin(refused));
              yield* assertAllOff(harness);

              // The next check, the disk still stalled and its lock still held, ends too.
              harness.outage();
              const next = yield* Effect.forkDetach(harness.loader.recheck);
              assert.isTrue(yield* endsWithin(next));
              yield* assertAllOff(harness);

              // Once the disk recovers, the next check removes the cache; a grant brings it back.
              stall = false;
              yield* Deferred.succeed(release, undefined);
              yield* harness.loader.recheck;
              assert.isFalse(yield* fs.exists(harness.cached));
              assert.deepStrictEqual(yield* asideIn(harness), []);
              yield* assertAllOff(harness);
              harness.grant();
              yield* harness.loader.recheck;
              assert.strictEqual(yield* harness.webJs, 200);
            }),
          ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "a deletion cut short after it began on disk never deletes the download that follows",
    () =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* withDeadlines(["45 seconds"], (pass) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              let stall = false;
              const deleting = yield* Queue.unbounded<void>();
              const deleted = yield* Deferred.make<void>();
              // The first removal while `stall` is set is Node's own: once begun it goes on to the
              // end, whatever happens to the call that began it.
              const harness = yield* revocationHarness((host) => host, {
                cacheCleanupDeadline: "45 seconds",
                fs: (real) => ({
                  ...real,
                  remove: (path, options) =>
                    Effect.suspend(() => {
                      if (!stall) return real.remove(path, options);
                      stall = false;
                      return Effect.gen(function* () {
                        const native = yield* Effect.forkDetach(
                          Deferred.await(release).pipe(
                            Effect.andThen(real.remove(path, options)),
                            Effect.ensuring(Deferred.succeed(deleted, undefined)),
                          ),
                        );
                        yield* Queue.offer(deleting, undefined);
                        return yield* Fiber.join(native);
                      });
                    }),
                }),
              });

              stall = true;
              harness.refuse();
              const refused = yield* Effect.forkChild(harness.loader.recheck);
              yield* Queue.take(deleting);
              // The check is cancelled once the deletion has begun, and the deletion then runs
              // out of time: the call is cut short, the deletion on disk goes on.
              yield* Effect.sync(() => refused.interruptUnsafe());
              assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(refused)));
              yield* pass("45 seconds");
              yield* assertAllOff(harness);

              // A grant downloads it again before that deletion ends.
              harness.grant();
              yield* harness.loader.recheck;
              assert.strictEqual(yield* harness.webJs, 200);
              yield* Deferred.succeed(release, undefined);
              yield* Deferred.await(deleted);
              // The late deletion took only what was refused.
              assert.isTrue(yield* fs.exists(harness.cached));
              assert.deepStrictEqual(yield* asideIn(harness), []);
            }),
          ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "an earlier switch that ends late voids the answer it overturned, and the next tick asks again",
    () => {
      const late = lateSwitchEnd();
      return isolated(
        withDeadlines(["30 seconds"], (pass) =>
          Effect.gen(function* () {
            let hangOff = false;
            let holdOn = false;
            const asked = yield* Queue.unbounded<void>();
            const releaseOff = yield* Deferred.make<void>();
            const oldEnded = yield* Deferred.make<void>();
            const answered = yield* Queue.unbounded<void>();
            const proceed = yield* Deferred.make<void>();
            // `hangOff`: the next switch off waits, uninterruptibly, until released, then
            // switches. `holdOn`: the next switch on switches, then waits to give its answer.
            const harness = yield* revocationHarness(
              (host) => ({
                ...host,
                setAvailable: (next) =>
                  Effect.suspend(() => {
                    if (!next && hangOff) {
                      hangOff = false;
                      return Effect.uninterruptible(
                        Queue.offer(asked, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseOff)),
                          Effect.andThen(host.setAvailable(false)),
                          Effect.ensuring(Deferred.succeed(oldEnded, undefined)),
                        ),
                      );
                    }
                    if (next && holdOn) {
                      holdOn = false;
                      return host.setAvailable(true).pipe(
                        Effect.tap(() => Queue.offer(answered, undefined)),
                        Effect.tap(() => Deferred.await(proceed)),
                      );
                    }
                    return host.setAvailable(next);
                  }),
              }),
              { switchDeadline: "30 seconds" },
            );
            hangOff = true;
            harness.refuse();
            const refused = yield* Effect.forkChild(harness.loader.recheck);
            yield* Queue.take(asked);
            yield* pass("30 seconds");
            yield* Fiber.join(refused);
            yield* assertAllOff(harness, undefined, { hostHeld: true });

            // Granted again: the host switches on afresh, and before its answer arrives the
            // first switch off ends late and switches the host off under it.
            holdOn = true;
            harness.grant();
            const regranted = yield* Effect.forkChild(harness.loader.recheck);
            yield* Queue.take(answered);
            const on = yield* harness.host.snapshot;
            yield* Deferred.succeed(releaseOff, undefined);
            yield* Deferred.await(oldEnded);
            yield* on.changed;
            // The loader has taken that late end in before the held answer is given.
            yield* late.ended;
            yield* Deferred.succeed(proceed, undefined);
            yield* Fiber.join(regranted);
            // The answer it overturned is not taken: off, as the host is.
            assert.isTrue(Option.isNone((yield* harness.host.current).activeId));
            yield* assertAllOff(harness);

            // The next tick (each minute) asks the host again, and it is on.
            const off = yield* harness.host.snapshot;
            yield* TestClock.adjust("30 seconds");
            yield* off.changed;
            // Waits for that tick's switch, which holds the loader's lock, to finish.
            yield* harness.loader.recheck;
            assert.isTrue(Option.isSome((yield* harness.host.current).activeId));
            assert.strictEqual(yield* harness.webJs, 200);
            assert.isTrue(Exit.isSuccess(yield* harness.ping));
          }),
        ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(hostServices, late.layer))),
      );
    },
  );

  it.effect(
    "a refusal whose cache removal stalls stays off, is removed at a later check, and lets the server stop",
    () =>
      isolated(
        withDeadlines(["45 seconds"], (pass) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            let stall = false;
            const removing = yield* Queue.unbounded<void>();
            const harnessScope = yield* Scope.make();
            const harness = yield* revocationHarness((host) => host, {
              cacheCleanupDeadline: "45 seconds",
              fs: stallingRemovals(() => stall, removing, Effect.never),
            }).pipe(Scope.provide(harnessScope));

            // The disk stalls the removal past its deadline: the check ends, and it stays off.
            stall = true;
            harness.refuse();
            const refused = yield* Effect.forkChild(harness.loader.recheck);
            yield* Queue.take(removing);
            yield* pass("45 seconds");
            yield* Fiber.join(refused);
            yield* assertAllOff(harness);
            // Moved aside, out of reach, but not yet deleted.
            assert.isFalse(yield* fs.exists(harness.cached));
            assert.lengthOf(yield* asideIn(harness), 1);

            // The removal is owed: the next check makes it, with TruSphere unreachable.
            stall = false;
            harness.outage();
            yield* harness.loader.recheck;
            assert.deepStrictEqual(yield* asideIn(harness), []);
            yield* assertAllOff(harness);

            // Granted, then refused again with the disk stalled: the server stops all the same, and
            // the check waiting on the removal ends with it.
            harness.grant();
            yield* harness.loader.recheck;
            assert.strictEqual(yield* harness.webJs, 200);
            stall = true;
            harness.refuse();
            const stopping = yield* Effect.forkChild(harness.loader.recheck);
            yield* Queue.take(removing);
            yield* assertAllOff(harness);
            yield* Scope.close(harnessScope, Exit.void);
            yield* Fiber.await(stopping);
          }),
        ).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "a removal that outlives its cancelled check moves the cache aside before a new grant writes it",
    () =>
      isolated(
        withDeadlines(["20 seconds"], (_pass, beginsAfter) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            let stall = false;
            const moving = yield* Queue.unbounded<void>();
            const release = yield* Deferred.make<void>();
            // The first rename while `stall` is set waits until released; the removal makes it
            // holding the cache's lock.
            const harness = yield* revocationHarness((host) => host, {
              cacheLockDeadline: "20 seconds",
              fs: (real) => ({
                ...real,
                rename: (from, to) =>
                  Effect.suspend(() => {
                    if (!stall) return real.rename(from, to);
                    stall = false;
                    return Queue.offer(moving, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(real.rename(from, to)),
                    );
                  }),
              }),
            });

            stall = true;
            harness.refuse();
            const refused = yield* Effect.forkChild(harness.loader.recheck);
            yield* Queue.take(moving);
            // Cancelled while the disk holds the removal: the check stops, the removal goes on.
            yield* Effect.sync(() => refused.interruptUnsafe());
            assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(refused)));
            yield* assertAllOff(harness);

            // A grant while that removal still holds the cache's lock: its check waits for the
            // lock, so the download comes only after the refused copy is out of the way.
            harness.grant();
            const waiting = yield* beginsAfter("20 seconds");
            const regranted = yield* Effect.forkChild(harness.loader.recheck);
            yield* waiting;
            assert.isUndefined(regranted.pollUnsafe());
            assert.strictEqual(yield* harness.webJs, 404);
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(regranted);
            assert.isTrue(yield* fs.exists(harness.cached));
            assert.deepStrictEqual(yield* asideIn(harness), []);
            assert.strictEqual(yield* harness.webJs, 200);
            assert.isTrue(Exit.isSuccess(yield* harness.ping));
          }),
        ).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "a rename cut short after it began on disk holds the cache until it ends, so no later download meets it",
    () =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* withDeadlines(["45 seconds", "20 seconds"], (pass, _, drive) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              let stall = false;
              const renaming = yield* Queue.unbounded<void>();
              const renamed = yield* Deferred.make<void>();
              // The first rename of the version's cache while `stall` is set is Node's own: once
              // begun it goes on to the end, whatever happens to the call that began it.
              const harness = yield* revocationHarness((host) => host, {
                cacheCleanupDeadline: "45 seconds",
                cacheLockDeadline: "20 seconds",
                // Longer than any step of the clock below: a host switch registers for real, and
                // one under way as the clock passes the cache's deadlines, or the next tick, is
                // not cut short by a jump it never waited through.
                switchDeadline: "5 minutes",
                // TruSphere answers for real while the cache's deadlines are passed around it: a
                // shorter deadline can pass before the answer comes, and the grant never happens.
                decisionDeadline: "1 hour",
                fs: (real) => ({
                  ...real,
                  rename: (from, to) =>
                    Effect.suspend(() => {
                      if (!stall || !from.endsWith(VERSION)) return real.rename(from, to);
                      stall = false;
                      return Effect.gen(function* () {
                        const native = yield* Effect.forkDetach(
                          Deferred.await(release).pipe(
                            Effect.andThen(real.rename(from, to)),
                            Effect.ensuring(Deferred.succeed(renamed, undefined)),
                          ),
                        );
                        yield* Queue.offer(renaming, undefined);
                        return yield* Fiber.join(native);
                      });
                    }),
                }),
              });

              stall = true;
              harness.refuse();
              const refused = yield* Effect.forkChild(harness.loader.recheck);
              yield* Queue.take(renaming);
              // Moving the cache aside runs out of time: the call is cut short, the rename on disk
              // goes on.
              yield* pass("45 seconds");
              yield* Fiber.join(refused);
              yield* assertAllOff(harness);

              // A grant while that rename is still pending: its check ends on time and writes
              // nothing, since the rename may yet take whatever is at the version's path.
              harness.grant();
              const regranted = yield* Effect.forkChild(harness.loader.recheck);
              yield* drive(regranted);
              // The add-on is still in memory and a lease holds: the next tick turns it back on
              // from there, without the cache. Its switch registers for real; it is waited for.
              yield* TestClock.adjust("1 minute");
              yield* untilAnnounced(harness.host, workOpen);
              assert.strictEqual(yield* harness.webJs, 200);

              // Once the rename ends on disk, the cache is free: the next grant downloads it again,
              // and what the rename moved aside is deleted.
              yield* Deferred.succeed(release, undefined);
              yield* Deferred.await(renamed);
              yield* harness.loader.recheck;
              assert.strictEqual(yield* harness.webJs, 200);
              assert.isTrue(yield* fs.exists(harness.cached));
              assert.deepStrictEqual(yield* asideIn(harness), []);
            }),
          ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "a check stalled on disk while Work runs never keeps it serving another account, nor holds checks or shutdown",
    () =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* Effect.gen(function* () {
            let stall = false;
            const stalling = yield* Queue.unbounded<void>();
            const harnessScope = yield* Scope.make();
            // While `stall` is set, reading a file waits, uninterruptibly, until released.
            const harness = yield* revocationHarness((host) => host, {
              resolveDeadline: "4 minutes",
              cacheLockDeadline: "20 seconds",
              fs: (real) => ({
                ...real,
                readFile: (file) =>
                  Effect.suspend(() =>
                    stall
                      ? Effect.uninterruptible(
                          Queue.offer(stalling, undefined).pipe(
                            Effect.andThen(Deferred.await(release)),
                          ),
                        ).pipe(Effect.andThen(real.readFile(file)))
                      : real.readFile(file),
                  ),
              }),
            }).pipe(Scope.provide(harnessScope));
            const ticks = yield* harness.openTicks.pipe(Scope.provide(harnessScope));
            assert.strictEqual(yield* harness.webJs, 200);

            // A routine check, with Work running, stalls reading the cache.
            stall = true;
            const refreshing = yield* Effect.forkDetach(harness.loader.recheck);
            yield* Queue.take(stalling);
            // Another person binds, whom TruSphere cannot be asked about (a grant for them would
            // rightly turn Work on): Work stops at the next poll, the check still stalled.
            harness.outage();
            yield* harness.rebind(Option.some("account-b"));
            assert.isTrue(yield* endsWithin(ticks.fiber, "90 seconds"));
            yield* assertAllOff(harness);
            // The stalled check ends at its deadline, and the server stops, the disk still stalled.
            assert.isTrue(yield* endsWithin(refreshing));
            yield* assertAllOff(harness);
            // Closing makes real network calls, so it is awaited rather than timed on the test clock.
            yield* Scope.close(harnessScope, Exit.void);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect("a recovery never reopens Work for an account that was bound while it ran", () =>
    isolated(
      withDeadlines(["30 seconds"], (pass) =>
        Effect.gen(function* () {
          let hangOff = false;
          let holdOn = false;
          const asked = yield* Queue.unbounded<void>();
          const releaseOff = yield* Deferred.make<void>();
          const oldEnded = yield* Deferred.make<void>();
          const answered = yield* Queue.unbounded<void>();
          const proceed = yield* Deferred.make<void>();
          // `hangOff`: the next switch off waits, uninterruptibly, until released, then
          // switches. `holdOn`: the next switch on switches, then waits to give its answer.
          const harness = yield* revocationHarness(
            (host) => ({
              ...host,
              setAvailable: (next) =>
                Effect.suspend(() => {
                  if (!next && hangOff) {
                    hangOff = false;
                    return Effect.uninterruptible(
                      Queue.offer(asked, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseOff)),
                        Effect.andThen(host.setAvailable(false)),
                        Effect.ensuring(Deferred.succeed(oldEnded, undefined)),
                      ),
                    );
                  }
                  if (next && holdOn) {
                    holdOn = false;
                    return host.setAvailable(true).pipe(
                      Effect.tap(() => Queue.offer(answered, undefined)),
                      Effect.tap(() => Deferred.await(proceed)),
                    );
                  }
                  return host.setAvailable(next);
                }),
            }),
            { switchDeadline: "30 seconds" },
          );
          // A refusal whose switch off hangs past its deadline; then a grant turns it on again.
          hangOff = true;
          harness.refuse();
          const refused = yield* Effect.forkChild(harness.loader.recheck);
          yield* Queue.take(asked);
          yield* pass("30 seconds");
          yield* Fiber.join(refused);
          harness.grant();
          yield* harness.loader.recheck;
          assert.strictEqual(yield* harness.webJs, 200);

          // The old switch off ends late and turns the host off under the loader.
          const on = yield* harness.host.snapshot;
          yield* Deferred.succeed(releaseOff, undefined);
          yield* Deferred.await(oldEnded);
          yield* on.changed;
          yield* assertAllOff(harness);

          // The next tick asks the host to switch on again. While it does, another person binds,
          // whom TruSphere refuses.
          holdOn = true;
          yield* TestClock.adjust("30 seconds");
          yield* Queue.take(answered);
          yield* harness.rebind(Option.some("account-b"));
          harness.refuse();

          // From here, each read of the binding (by the recovery, then by the next check) waits
          // for the test, which checks that Work is off at that moment.
          const reads = yield* Queue.unbounded<void>();
          const go = yield* Queue.unbounded<void>();
          harness.onBindingRead(Queue.offer(reads, undefined).pipe(Effect.andThen(Queue.take(go))));
          yield* Deferred.succeed(proceed, undefined);
          const rechecking = yield* Effect.forkChild(harness.loader.recheck);
          let observed = 0;
          while (
            yield* Effect.raceFirst(
              Queue.take(reads).pipe(Effect.as(true)),
              Fiber.await(rechecking).pipe(Effect.as(false)),
            )
          ) {
            observed += 1;
            assert.isFalse(Option.getOrThrow(yield* harness.loader.running).available);
            yield* Queue.offer(go, undefined);
          }
          harness.onBindingRead(undefined);
          assert.isAbove(observed, 0);
          yield* assertAllOff(harness);
        }),
      ).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a host that hangs for good is asked again at most three times at once", () =>
    isolated(
      withDeadlines(["200 millis"], (_pass, _beginsAfter, drive) =>
        Effect.gen(function* () {
          let hang = false;
          let asks = 0;
          // While `hang` is set, a switch never ends, and nothing can cut it short.
          const harness = yield* revocationHarness(
            (host) => ({
              ...host,
              setAvailable: (next) =>
                Effect.suspend(() => {
                  if (!hang) return host.setAvailable(next);
                  asks += 1;
                  return Effect.uninterruptible(Effect.never);
                }),
            }),
            { switchDeadline: "200 millis" },
          );
          hang = true;
          harness.refuse();
          for (let round = 0; round < 5; round += 1) {
            const checking = yield* Effect.forkChild(harness.loader.recheck);
            yield* drive(checking);
            yield* assertAllOff(harness, undefined, { hostHeld: true });
          }
          // Three retired switches still run: no fourth is started, and it stays off.
          assert.strictEqual(asks, 3);
        }),
      ).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a fresh grant keeps deleting what an earlier refusal moved aside", () =>
    isolated(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let failRemovals = false;
        // While `failRemovals` is set, every removal fails as a missing path would.
        const harness = yield* revocationHarness((host) => host, {
          fs: (real) => ({
            ...real,
            remove: (file, options) =>
              Effect.suspend(() =>
                failRemovals
                  ? real.remove(`${file}-not-there`, options)
                  : real.remove(file, options),
              ),
          }),
        });

        // Refused: the cache is moved aside, but deleting it fails.
        failRemovals = true;
        harness.refuse();
        yield* harness.loader.recheck;
        yield* assertAllOff(harness);
        assert.isFalse(yield* fs.exists(harness.cached));
        assert.lengthOf(yield* asideIn(harness), 1);

        // Granted again while deletions still fail: Work comes back, and the debt stays.
        harness.grant();
        yield* harness.loader.recheck;
        assert.strictEqual(yield* harness.webJs, 200);
        assert.lengthOf(yield* asideIn(harness), 1);

        // Once deletions work, the next check deletes what the refusal moved aside.
        failRemovals = false;
        yield* harness.loader.recheck;
        assert.deepStrictEqual(yield* asideIn(harness), []);
        assert.isTrue(yield* fs.exists(harness.cached));
        assert.strictEqual(yield* harness.webJs, 200);
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  // A superuser ignores the mode, so the cleanup only fails for anyone else.
  it.effect.skipIf(process.getuid?.() === 0)(
    "a refusal whose cache cannot be inspected keeps it off, and the next check removes the cache",
    () =>
      isolated(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const harness = yield* revocationHarness((host) => host);
          const root = path.dirname(harness.cached);
          harness.refuse();
          // Listed, but no entry in it can be looked at.
          yield* fs.chmod(root, 0o600);
          const first = yield* Effect.exit(harness.loader.recheck);
          yield* fs.chmod(root, 0o700);
          assert.isTrue(Exit.isSuccess(first));
          assert.isTrue(yield* fs.exists(harness.cached));
          yield* assertAllOff(harness);
          // The removal is tried again at the next check, though TruSphere is now unreachable.
          harness.outage();
          yield* harness.loader.recheck;
          assert.isFalse(yield* fs.exists(harness.cached));
          yield* assertAllOff(harness);
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  // ── Round 7: Work serves only under a fresh, positive, time-bounded lease ──────────────────────

  it.effect(
    "a refresh stalled on a cache write never keeps Work serving once TruSphere refuses",
    () =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* withDeadlines(["4 minutes", "20 seconds"], (_pass, _beginsAfter, drive) =>
            Effect.gen(function* () {
              let stall = false;
              const stalling = yield* Queue.unbounded<void>();
              // While `stall` is set, saving the state file waits at its rename, uninterruptibly.
              const harness = yield* revocationHarness((host) => host, {
                resolveDeadline: "4 minutes",
                cacheLockDeadline: "20 seconds",
                fs: (real) => ({
                  ...real,
                  rename: (from, to) =>
                    Effect.suspend(() =>
                      stall && to.endsWith("state.json")
                        ? Effect.uninterruptible(
                            Queue.offer(stalling, undefined).pipe(
                              Effect.andThen(Deferred.await(release)),
                            ),
                          ).pipe(Effect.andThen(real.rename(from, to)))
                        : real.rename(from, to),
                    ),
                }),
              });
              const ticks = yield* harness.openTicks;
              assert.strictEqual(yield* harness.webJs, 200);

              // A routine check, Work running, stalls saving the state file under the cache's lock.
              stall = true;
              yield* Effect.forkDetach(harness.loader.recheck);
              yield* Queue.take(stalling);
              // TruSphere then refuses: the next check turns Work off, the cache still held.
              harness.refuse();
              const refused = yield* Effect.forkChild(harness.loader.recheck);
              yield* drive(refused);
              yield* assertAllOff(harness, ticks);
            }),
          ).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "a binding that cannot be read in time turns Work off, and a check that reads it still ends",
    () =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* Effect.gen(function* () {
            const harness = yield* revocationHarness((host) => host);
            const ticks = yield* harness.openTicks;
            assert.strictEqual(yield* harness.webJs, 200);

            // Reading the binding now stalls, and nothing can cut it short.
            harness.onBindingRead(Effect.uninterruptible(Deferred.await(release)));
            // The watch's next poll gives up on it in time: Work goes off.
            yield* TestClock.adjust("2 minutes");
            yield* untilAnnounced(harness.host, hostOff(harness.host));
            yield* assertAllOff(harness, ticks);
            // A check, which reads it too, ends on time, and Work stays off.
            const checking = yield* Effect.forkDetach(harness.loader.recheck);
            assert.isTrue(yield* endsWithin(checking, "5 minutes"));
            yield* assertAllOff(harness);
            harness.onBindingRead(undefined);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "another account bound while a check stalls takes away the registration and its capability, not only the web route",
    () =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* Effect.gen(function* () {
            let stall = false;
            const stalling = yield* Queue.unbounded<void>();
            // While `stall` is set, reading a file waits, uninterruptibly, until released.
            const harness = yield* revocationHarness((host) => host, {
              resolveDeadline: "4 minutes",
              cacheLockDeadline: "20 seconds",
              fs: (real) => ({
                ...real,
                readFile: (file) =>
                  Effect.suspend(() =>
                    stall
                      ? Effect.uninterruptible(
                          Queue.offer(stalling, undefined).pipe(
                            Effect.andThen(Deferred.await(release)),
                          ),
                        ).pipe(Effect.andThen(real.readFile(file)))
                      : real.readFile(file),
                  ),
              }),
            });
            assert.strictEqual(yield* harness.webJs, 200);
            const before = yield* harness.capability;
            assert.isTrue(Exit.isSuccess(before[before.length - 1]!));

            // A routine check stalls on the disk; another person binds, whom TruSphere cannot be
            // asked about.
            stall = true;
            yield* Effect.forkDetach(harness.loader.recheck);
            yield* Queue.take(stalling);
            harness.outage();
            yield* harness.rebind(Option.some("account-b"));
            yield* TestClock.adjust("90 seconds");
            yield* untilAnnounced(harness.host, hostOff(harness.host));
            // The host holds no registration, and no worker reaches the person's stores.
            assert.isTrue(Option.isNone((yield* harness.host.current).activeId));
            for (const exit of yield* harness.capability) assert.isTrue(Exit.isFailure(exit));
            yield* assertAllOff(harness);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect("a late switch-off that ends just before the gate opens keeps Work off", () => {
    const late = lateSwitchEnd();
    return isolated(
      withDeadlines(["30 seconds"], (pass) =>
        Effect.gen(function* () {
          let hangOff = false;
          let armOnAnswer = false;
          let armed = false;
          const asked = yield* Queue.unbounded<void>();
          const releaseOff = yield* Deferred.make<void>();
          const oldEnded = yield* Deferred.make<void>();
          // `hangOff`: the next switch off waits, uninterruptibly, until released, then switches.
          // `armOnAnswer`: once the next switch on has answered, the next read of the binding
          // lets that old switch off end.
          const harness = yield* revocationHarness(
            (host) => ({
              ...host,
              setAvailable: (next) =>
                Effect.suspend(() => {
                  if (!next && hangOff) {
                    hangOff = false;
                    return Effect.uninterruptible(
                      Queue.offer(asked, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseOff)),
                        Effect.andThen(host.setAvailable(false)),
                        Effect.ensuring(Deferred.succeed(oldEnded, undefined)),
                      ),
                    );
                  }
                  if (next && armOnAnswer) {
                    armOnAnswer = false;
                    return host.setAvailable(true).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          armed = true;
                        }),
                      ),
                    );
                  }
                  return host.setAvailable(next);
                }),
            }),
            { switchDeadline: "30 seconds" },
          );
          // A refusal whose switch off hangs past its deadline.
          hangOff = true;
          harness.refuse();
          const refused = yield* Effect.forkChild(harness.loader.recheck);
          yield* Queue.take(asked);
          yield* pass("30 seconds");
          yield* Fiber.join(refused);

          // Granted again. The host answers the switch on; as the gate is about to open, the old
          // switch off ends and turns the host off.
          harness.onBindingRead(
            Effect.suspend(() => {
              if (!armed) return Effect.void;
              armed = false;
              return Deferred.succeed(releaseOff, undefined).pipe(
                Effect.andThen(Deferred.await(oldEnded)),
                // The loader has taken that late end in before the gate can open.
                Effect.andThen(late.ended),
              );
            }),
          );
          armOnAnswer = true;
          harness.grant();
          yield* harness.loader.recheck;
          harness.onBindingRead(undefined);
          assert.isTrue(Option.isSome(yield* Deferred.poll(oldEnded)));
          // The host is off, and so is everything else.
          assert.isTrue(Option.isNone((yield* harness.host.current).activeId));
          yield* assertAllOff(harness);
        }),
      ).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(hostServices, late.layer))),
    );
  });

  it.effect("a grant keeps the debt of moving aside a refused version whose rename failed", () =>
    isolated(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let failMove = false;
        // While `failMove` is set, moving another app version's cache aside fails.
        const harness = yield* revocationHarness((host) => host, {
          fs: (real) => ({
            ...real,
            rename: (from, to) =>
              Effect.suspend(() =>
                failMove && path.basename(from) === "0.0.1"
                  ? real.rename(`${from}-not-there`, to)
                  : real.rename(from, to),
              ),
          }),
        });
        // Another app version's cache, beside this one's.
        const other = path.join(path.dirname(harness.cached), "0.0.1");
        yield* fs.makeDirectory(other);
        yield* fs.writeFileString(path.join(other, "current"), "x");

        // Refused: this version's cache goes; the other one's cannot be moved aside.
        failMove = true;
        harness.refuse();
        yield* harness.loader.recheck;
        yield* assertAllOff(harness);
        assert.isFalse(yield* fs.exists(harness.cached));
        assert.isTrue(yield* fs.exists(other));

        // Granted again while it still cannot be moved: Work comes back, and the debt stays.
        harness.grant();
        yield* harness.loader.recheck;
        assert.strictEqual(yield* harness.webJs, 200);
        assert.isTrue(yield* fs.exists(other));

        // Once it can be, the next check moves it aside and deletes it, and leaves the grant's.
        failMove = false;
        yield* harness.loader.recheck;
        assert.isFalse(yield* fs.exists(other));
        assert.deepStrictEqual(yield* asideIn(harness), []);
        assert.isTrue(yield* fs.exists(harness.cached));
        assert.strictEqual(yield* harness.webJs, 200);
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  // ── Eighth round ─────────────────────────────────────────────────────────────────────────────

  it.effect("a signed request is made only as the lease's account, even before any poll", () =>
    isolated(
      Effect.gen(function* () {
        const harness = yield* revocationHarness((host) => host);
        assert.isTrue(Exit.isSuccess(yield* harness.signedRequest));
        assert.deepStrictEqual(signing.signedAs, ["account-a"]);

        // Another person is bound behind the server's back; no poll has run since.
        yield* harness.rebind(Option.some("account-b"));
        assert.isTrue(Exit.isFailure(yield* harness.signedRequest));
        assert.notInclude(signing.signedAs, "account-b");
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a binding written for another account ends the lease as it is written", () =>
    isolated(
      Effect.gen(function* () {
        const harness = yield* revocationHarness((host) => host);
        // A renewal for the same person changes nothing.
        yield* harness.writeBinding(Option.some("account-a"));
        assert.strictEqual(yield* harness.webJs, 200);
        assert.isTrue(isExtensionAvailable());

        // Another person: off at once, with no clock moving and no poll.
        yield* harness.writeBinding(Option.some("account-b"));
        assert.isFalse(Option.getOrThrow(yield* harness.loader.running).available);
        assert.isFalse(isExtensionAvailable());
        assert.strictEqual(yield* harness.webJs, 404);
        assert.isTrue(Exit.isFailure(yield* harness.signedRequest));
        assert.notInclude(signing.signedAs, "account-b");
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a binding read with no answer while the add-on is supplied ends the lease", () =>
    isolated(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        return yield* Effect.gen(function* () {
          const harness = yield* revocationHarness((host) => host);
          const stalled = yield* Deferred.make<void>();
          // A check reads the binding as it starts and after TruSphere answered; the third read is
          // supply's, before a download is recorded. That one never answers.
          let reads = 0;
          harness.onBindingRead(
            Effect.suspend(() =>
              ++reads === 3
                ? Deferred.succeed(stalled, undefined).pipe(
                    Effect.andThen(Effect.uninterruptible(Deferred.await(release))),
                  )
                : Effect.void,
            ),
          );
          const checking = yield* Effect.forkDetach(harness.loader.recheck);
          yield* Deferred.await(stalled);
          assert.isTrue(yield* endsWithin(checking, "1 minute"));
          // Off long before the lease (7 hours) could run out.
          assert.isFalse(Option.getOrThrow(yield* harness.loader.running).available);
          assert.strictEqual(yield* harness.webJs, 404);
          harness.onBindingRead(undefined);
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  // Each minute two polls read the binding (the checks' tick and the independent watch). Whichever
  // of them gets no answer ends the lease, even if the other's read succeeds.
  it.effect.each([1, 2])(
    "a poll whose binding read gets no answer ends the lease (read %s of the minute)",
    (stalledRead) =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* Effect.gen(function* () {
            const harness = yield* revocationHarness((host) => host);
            assert.strictEqual(yield* harness.webJs, 200);
            let reads = 0;
            harness.onBindingRead(
              Effect.suspend(() =>
                ++reads === stalledRead
                  ? Effect.uninterruptible(Deferred.await(release))
                  : Effect.void,
              ),
            );
            yield* TestClock.adjust("1 minute");
            yield* TestClock.adjust("10 seconds");
            assert.isAtLeast(reads, stalledRead);
            assert.isFalse(Option.getOrThrow(yield* harness.loader.running).available);
            assert.isFalse(isExtensionAvailable());
            assert.strictEqual(yield* harness.webJs, 404);
            harness.onBindingRead(undefined);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect("binding reads that never end are not started again at every poll", () =>
    isolated(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        return yield* Effect.gen(function* () {
          const harness = yield* revocationHarness((host) => host);
          let reads = 0;
          harness.onBindingRead(
            Effect.suspend(() => {
              reads += 1;
              return Effect.uninterruptible(Deferred.await(release));
            }),
          );
          for (let minute = 0; minute < 10; minute += 1) yield* TestClock.adjust("1 minute");
          // One read is still stalled; every later poll waits on it instead of starting another.
          assert.strictEqual(reads, 1);
          assert.isFalse(Option.getOrThrow(yield* harness.loader.running).available);
          harness.onBindingRead(undefined);
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a host that hangs before it switches off no longer advertises Work", () =>
    isolated(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        return yield* Effect.gen(function* () {
          let hang = false;
          // The switch off never reaches the host: the registry's flag is never cleared.
          const harness = yield* revocationHarness((host) => ({
            ...host,
            setAvailable: (next) =>
              Effect.suspend(() =>
                hang && !next
                  ? Effect.uninterruptible(Deferred.await(release)).pipe(
                      Effect.andThen(host.setAvailable(next)),
                    )
                  : host.setAvailable(next),
              ),
          }));
          assert.isTrue(isExtensionAvailable());
          hang = true;
          harness.refuse();
          const checking = yield* Effect.forkDetach(harness.loader.recheck);
          assert.isTrue(yield* endsWithin(checking, "5 minutes"));
          // What the environment advertises as capabilities reads this.
          assert.isFalse(isExtensionAvailable());
          yield* assertAllOff(harness, undefined, { hostHeld: true });
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  /**
   * The probe add-on's loader on its own scope, with `install` in front of the host's, before
   * anything is installed: for a first install that does not answer. `announced` ends at the next
   * `host.announce`, which the loader makes as its gate opens (or an open gate shuts).
   */
  const firstInstall = (
    install: (
      real: ServerExtensionHost.ServerExtensionHost["Service"]["install"],
    ) => ServerExtensionHost.ServerExtensionHost["Service"]["install"],
  ) =>
    Effect.gen(function* () {
      const { feedUrl, expected } = yield* probeChannel;
      const noop: RegisterServerExtension = () => Effect.void;
      const host = yield* ServerExtensionHost.makeHost(null, noop, {
        cleanupDeadline: "200 millis",
      });
      const contexts: Array<ServerExtensionContext> = [];
      (globalThis as { __probeCtxs?: Array<unknown> }).__probeCtxs = contexts;
      signing.bound = Option.some("account-a");
      const account = yield* Ref.make(Option.some("account-a"));
      const announces = yield* Queue.unbounded<void>();
      const scope = yield* Scope.make();
      const loader = yield* makeLoader(expected, {
        switchDeadline: "1 second",
        installDeadline: "1 minute",
      } as Parameters<typeof makeLoader>[1]).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ServerExtensionHost.ServerExtensionHost, {
              ...host,
              install: install(host.install),
              announce: host.announce.pipe(Effect.andThen(Queue.offer(announces, undefined))),
            }),
            tokens([granted], feedUrl),
            binding(account),
            FetchHttpClient.layer,
          ),
        ),
        Scope.provide(scope),
      );
      return { loader, host, scope, contexts, announced: Queue.take(announces) };
    });

  it.effect("a first install that never ends holds neither the first check nor shutdown", () =>
    isolated(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        return yield* Effect.gen(function* () {
          const installing = yield* Deferred.make<void>();
          // The registration waits on a store write nothing can cut short.
          const { loader, scope } = yield* firstInstall(
            () => () =>
              Deferred.succeed(installing, undefined).pipe(
                Effect.andThen(Effect.uninterruptible(Deferred.await(release))),
                Effect.as(false),
              ),
          );
          const settling = yield* Effect.forkChild(loader.settled);
          yield* Deferred.await(installing);
          assert.isTrue(yield* endsWithin(settling, "5 minutes"));
          assert.isFalse(isExtensionAvailable());
          const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
          assert.isTrue(yield* endsWithin(closing, "1 minute"));
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect(
    "a first install that ends after its deadline stays off until the host is asked again",
    () =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* Effect.gen(function* () {
            const installing = yield* Deferred.make<void>();
            // The first install waits past its deadline, then registers the add-on after all.
            let first = true;
            const { loader, host, contexts, scope, announced } = yield* firstInstall(
              (real) => (contracts, register, addon) =>
                Effect.suspend(() => {
                  if (!first) return real(contracts, register, addon);
                  first = false;
                  return Effect.uninterruptible(
                    Deferred.succeed(installing, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(real(contracts, register, addon)),
                    ),
                  );
                }),
            );
            const settling = yield* Effect.forkChild(loader.settled);
            yield* Deferred.await(installing);
            assert.isTrue(yield* endsWithin(settling, "5 minutes"));
            assert.isFalse(isExtensionAvailable());

            // It ends now: what it registered is not trusted; the host is asked off, then on again
            // for the lease that holds. The registration and both switches write to disk, so each
            // is waited for with the clock still: no deadline can pass while the disk is slow.
            yield* Deferred.succeed(release, undefined);
            yield* host.installedLater;
            // Registered, and still off: only a switch on that the host confirms opens the gate.
            assert.isFalse(isExtensionAvailable());
            yield* announced;
            const running = yield* loader.running;
            assert.isTrue(Option.isSome(running) && running.value.available);
            assert.isTrue(isExtensionAvailable());
            assert.strictEqual(contexts.length, 2);
            assert.isTrue(Exit.isFailure(yield* Effect.exit(contexts[0]!.secrets.get("probe"))));
            assert.isTrue(Exit.isSuccess(yield* Effect.exit(contexts[1]!.secrets.get("probe"))));
            yield* Scope.close(scope, Exit.void);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect("a switch on that did not take is tried again at the next tick, not in 6 hours", () =>
    isolated(
      Effect.gen(function* () {
        let declineOnce = false;
        // Once armed, the host declines one switch on, as when an old write overran its cleanup.
        const harness = yield* revocationHarness((host) => ({
          ...host,
          setAvailable: (next) =>
            Effect.suspend(() => {
              if (next && declineOnce) {
                declineOnce = false;
                return Effect.succeed(false);
              }
              return host.setAvailable(next);
            }),
        }));
        harness.refuse();
        yield* harness.loader.recheck;
        yield* assertAllOff(harness);

        declineOnce = true;
        harness.grant();
        yield* harness.loader.recheck;
        assert.strictEqual(yield* harness.webJs, 404);
        yield* TestClock.adjust("1 minute");
        yield* untilAnnounced(harness.host, workOpen);
        assert.strictEqual(yield* harness.webJs, 200);
        assert.isTrue(isExtensionAvailable());
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  // Property: a stall at any await point it can be reached at, with any authorization that is not
  // positive and current, ends all off. A refusal or a lost binding is off before the lease could
  // run out; an outage only once it has. Each case checks its stall was entered.
  const STALL_CASES = [
    { point: "binding read", outcome: "refused" },
    { point: "binding read", outcome: "outage" },
    { point: "binding read", outcome: "unbound" },
    { point: "decision fetch", outcome: "refused" },
    { point: "decision fetch", outcome: "outage" },
    // An unbound server is not asked: its decision is never fetched.
    { point: "cache rename", outcome: "refused" },
    { point: "cache write", outcome: "refused" },
    // An outage or a lost binding touches no cache: only a refusal moves it aside.
    { point: "host switch", outcome: "refused" },
    { point: "host switch", outcome: "outage" },
    { point: "host switch", outcome: "unbound" },
    { point: "finalizer", outcome: "refused" },
    { point: "finalizer", outcome: "outage" },
    { point: "finalizer", outcome: "unbound" },
  ] as const;
  const LEASE = "10 minutes";
  it.effect.each(STALL_CASES)(
    "with a stall at the $point, it is all off once $outcome",
    ({ point, outcome }) =>
      isolated(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          return yield* Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            let armed = false;
            // Once armed, says it was entered and waits, uninterruptibly, until the test ends;
            // then does `effect`.
            const hold = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              Effect.suspend(() =>
                armed
                  ? Deferred.succeed(entered, undefined).pipe(
                      Effect.andThen(Effect.uninterruptible(Deferred.await(release))),
                    )
                  : Effect.void,
              ).pipe(Effect.andThen(effect));
            const harness = yield* revocationHarness(
              (host) => ({
                ...host,
                setAvailable: (next) =>
                  point === "host switch" ? hold(host.setAvailable(next)) : host.setAvailable(next),
                install: (contracts, register, addon) =>
                  host.install(
                    contracts,
                    point === "finalizer"
                      ? (ctx) =>
                          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- a registration may fail with anything
                          register(ctx).pipe(
                            Effect.tap(() => Effect.addFinalizer(() => hold(Effect.void))),
                          )
                      : register,
                    addon,
                  ),
              }),
              {
                leaseTtl: LEASE,
                fs: (real) =>
                  point === "cache rename"
                    ? { ...real, rename: (from, to) => hold(real.rename(from, to)) }
                    : point === "cache write"
                      ? {
                          ...real,
                          writeFile: (file, data, options) =>
                            hold(real.writeFile(file, data, options)),
                          open: (file, options) => hold(real.open(file, options)),
                        }
                      : real,
              },
            );
            if (point === "binding read") harness.onBindingRead(hold(Effect.void));
            if (point === "decision fetch") harness.onDecision(hold(Effect.void));
            const ticks = yield* harness.openTicks;
            assert.strictEqual(yield* harness.webJs, 200);
            assert.isTrue(isExtensionAvailable());

            armed = true;
            if (outcome === "refused") harness.refuse();
            if (outcome === "outage") harness.outage();
            if (outcome === "unbound") yield* harness.rebind(Option.none());
            yield* Effect.forkDetach(harness.loader.recheck);
            // An outage revokes nothing: the lease runs out, and only then is the host asked.
            const stallsAtExpiry =
              outcome === "outage" && (point === "host switch" || point === "finalizer");
            if (stallsAtExpiry) yield* TestClock.adjust(LEASE);
            yield* Deferred.await(entered);

            // Off: the gate shut and nothing advertised, a second at a time.
            const off = Effect.gen(function* () {
              const running = Option.getOrThrow(yield* harness.loader.running);
              return !running.available && !isExtensionAvailable();
            });
            let elapsed = 0;
            while (!(yield* off) && elapsed < 15 * 60) {
              yield* TestClock.adjust("1 second");
              elapsed += 1;
            }
            assert.isTrue(yield* off, "still on");
            if (outcome !== "outage") {
              // Revoked within its own deadline (the decision's is the longest, 90 s), well before
              // the lease (10 minutes) could run out and hide a revocation that never came.
              assert.isBelow(elapsed, 2 * 60, "revoked only after the lease ran out");
            }
            // Then the host's detachment, the context's stores and the signed client, every wait
            // past its deadline (the host's switch 1 s, its cleanup 200 ms).
            yield* TestClock.adjust("5 seconds");
            yield* assertAllOff(harness, ticks, { hostHeld: point === "host switch" });
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );
  // ── Ninth round ──────────────────────────────────────────────────────────────────────────────

  it.effect(
    "a decision asked while another account was bound never grants the account bound before and after",
    () =>
      isolated(
        Effect.gen(function* () {
          const harness = yield* revocationHarness((host) => host);
          assert.strictEqual(yield* harness.webJs, 200);
          // From now on TruSphere refuses account A and grants account B.
          harness.answerBy((url, account) =>
            account === "account-b" ? granted(url) : refusedWith("disabled", 403)(),
          );
          // B is bound as the token is asked for; A is bound again once it is issued, before the
          // check reads the binding a last time.
          harness.onDecision(
            Effect.suspend(() => {
              harness.onDecision(undefined);
              return harness.writeBinding(Option.some("account-b"));
            }),
          );
          harness.onIssued(
            Effect.suspend(() => {
              harness.onIssued(undefined);
              return harness.writeBinding(Option.some("account-a"));
            }),
          );
          yield* harness.loader.recheck;
          assert.notInclude(signing.issuedAs, "account-b", "a token was issued as B for A's check");
          assert.strictEqual(yield* harness.webJs, 404);
          assert.isFalse(isExtensionAvailable());
          assert.isFalse(Option.getOrThrow(yield* harness.loader.running).available);
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect(
    "an answer is void if the binding changed while TruSphere was asked, even if it changed back",
    () =>
      isolated(
        Effect.gen(function* () {
          const harness = yield* revocationHarness((host) => host);
          assert.strictEqual(yield* harness.webJs, 200);
          // A's token is issued; then B binds and A binds again before the check reads it.
          harness.onIssued(
            Effect.suspend(() => {
              harness.onIssued(undefined);
              return harness
                .writeBinding(Option.some("account-b"))
                .pipe(Effect.andThen(harness.writeBinding(Option.some("account-a"))));
            }),
          );
          yield* harness.loader.recheck;
          assert.strictEqual(yield* harness.webJs, 404);
          assert.isFalse(isExtensionAvailable());
          // The next tick asks again, for the binding as it is now, and grants it. Its decision
          // fetches from the local channel, which the test clock does not wait for: each change of
          // what clients see is announced, so wait on those until Work opens.
          yield* TestClock.adjust("1 minute");
          yield* untilAnnounced(harness.host, workOpen);
          assert.strictEqual(yield* harness.webJs, 200);
          assert.isTrue(isExtensionAvailable());
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect("a binding that runs out between polls ends the lease as it runs out", () =>
    isolated(
      Effect.gen(function* () {
        const harness = yield* revocationHarness((host) => host);
        // The binding has 30 seconds left: the next check's lease ends with it, not in 7 hours.
        harness.bindingExpiresAt((yield* Clock.currentTimeMillis) + 30_000);
        yield* harness.loader.recheck;
        assert.strictEqual(yield* harness.webJs, 200);
        // No poll comes in those 30 seconds.
        yield* TestClock.adjust("30 seconds");
        assert.strictEqual(yield* harness.webJs, 404);
        assert.isFalse(isExtensionAvailable());
        assert.isTrue(Exit.isFailure(yield* harness.signedRequest));
        yield* untilAnnounced(harness.host, hostOff(harness.host));
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a binding write whose outcome is unknown ends the lease at once", () =>
    isolated(
      Effect.gen(function* () {
        const harness = yield* revocationHarness((host) => host);
        assert.strictEqual(yield* harness.webJs, 200);
        yield* harness.writeUnknown;
        assert.strictEqual(yield* harness.webJs, 404);
        assert.isFalse(isExtensionAvailable());
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a same-account binding that runs out sooner shortens the lease as it is written", () =>
    isolated(
      Effect.gen(function* () {
        const harness = yield* revocationHarness((host) => host);
        assert.strictEqual(yield* harness.webJs, 200);
        // The same person binds again with 30 seconds left, inside the 7-hour lease.
        const at = yield* Clock.currentTimeMillis;
        yield* harness.writeBinding(Option.some("account-a"), at + 30_000);
        assert.strictEqual(yield* harness.webJs, 200);
        // No poll comes in those 30 seconds.
        yield* TestClock.adjust("30 seconds");
        assert.strictEqual(yield* harness.webJs, 404, "the lease outlived the new binding");
        assert.isFalse(isExtensionAvailable());
        yield* untilAnnounced(harness.host, hostOff(harness.host));
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  it.effect("a late refusal after the same account binds again still asks at the next tick", () =>
    isolated(
      Effect.gen(function* () {
        const harness = yield* revocationHarness((host) => host);
        assert.strictEqual(yield* harness.webJs, 200);
        // The old credential is refused, and the person reconnects while that is being asked.
        harness.answerBy(refusedWith("not-connected"));
        harness.onDecision(
          Effect.suspend(() => {
            harness.onDecision(undefined);
            return harness.writeBinding(Option.some("account-a"));
          }),
        );
        yield* harness.loader.recheck;
        assert.strictEqual(yield* harness.webJs, 404);

        harness.grant();
        const asked = yield* Deferred.make<void>();
        harness.onDecision(Deferred.succeed(asked, undefined).pipe(Effect.asVoid));
        // The next tick asks TruSphere again. Its decision fetches from the local channel, which
        // the test clock does not wait for, so the ask is awaited in real time (bounded).
        yield* TestClock.adjust("1 minute");
        const wasAsked = yield* Effect.raceFirst(
          Deferred.await(asked).pipe(Effect.as(true)),
          TestClock.withLive(Effect.sleep("5 seconds")).pipe(Effect.as(false)),
        );
        harness.onDecision(undefined);
        assert.isTrue(wasAsked, "the late refusal put the next check 6 hours off");
        yield* untilAnnounced(harness.host, workOpen);
        assert.strictEqual(yield* harness.webJs, 200);
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );

  // ── Tenth round ──────────────────────────────────────────────────────────────────────────────

  it.effect(
    "the same account binding again after a transient unbound is checked at the next tick, not in 6 hours",
    () =>
      isolated(
        Effect.gen(function* () {
          const harness = yield* revocationHarness((host) => host);
          assert.strictEqual(yield* harness.webJs, 200);
          // TruSphere does not know this server's account for a moment: the lease goes, and the
          // next decision is 6 hours off.
          harness.answerBy(refusedWith("not-connected"));
          yield* harness.loader.recheck;
          assert.strictEqual(yield* harness.webJs, 404);
          assert.isFalse(isExtensionAvailable());

          // The person connects again: the same account is written, with no lease held.
          harness.grant();
          const asked = yield* Deferred.make<void>();
          harness.onDecision(Deferred.succeed(asked, undefined).pipe(Effect.asVoid));
          yield* harness.writeBinding(Option.some("account-a"));

          // The next tick asks TruSphere again. Its decision fetches from the local channel, which
          // the test clock does not wait for, so the ask is awaited in real time (bounded).
          yield* TestClock.adjust("1 minute");
          const wasAsked = yield* Effect.raceFirst(
            Deferred.await(asked).pipe(Effect.as(true)),
            TestClock.withLive(Effect.sleep("5 seconds")).pipe(Effect.as(false)),
          );
          harness.onDecision(undefined);
          assert.isTrue(wasAsked, "no check after the same account bound again");
          yield* untilAnnounced(harness.host, workOpen);
          assert.strictEqual(yield* harness.webJs, 200);
          assert.isTrue(isExtensionAvailable());
        }).pipe(Effect.scoped, Effect.provide(hostServices)),
      ),
  );

  it.effect("a socket that connected while Work was being switched on is told when it opens", () =>
    isolated(
      Effect.gen(function* () {
        const harness = yield* revocationHarness((host) => host);
        harness.refuse();
        yield* harness.loader.recheck;
        yield* assertAllOff(harness);

        // The host has registered the add-on again, and the gate is not open yet: a client that
        // reconnects now (the host's change closed its socket) sees no Work.
        let connected: ServerExtensionHost.ExtensionSnapshot | undefined;
        harness.onBindingRead(
          Effect.gen(function* () {
            if (connected !== undefined) return;
            const current = yield* harness.host.current;
            if (Option.isSome(current.activeId) && !isExtensionAvailable()) {
              connected = yield* harness.host.snapshot;
            }
          }),
        );
        harness.grant();
        yield* harness.loader.recheck;
        harness.onBindingRead(undefined);
        assert.isDefined(connected, "no socket connected between registration and the gate");
        assert.isTrue(isExtensionAvailable());
        // That socket is told the extension changed, so its client reconnects and sees Work. It
        // was told as the gate opened, so this ends at once; the bound is real time, not a count.
        const told = yield* TestClock.withLive(
          Effect.timeoutOption(connected!.changed, "5 seconds"),
        );
        assert.isTrue(Option.isSome(told), "the socket was never told the gate opened");
      }).pipe(Effect.scoped, Effect.provide(hostServices)),
    ),
  );
});
