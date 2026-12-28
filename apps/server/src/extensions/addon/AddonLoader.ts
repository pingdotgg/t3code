/**
 * AddonLoader - downloads, verifies, caches and installs the runtime add-on, and turns it off when
 * its person loses access. Nothing here ever fails the server. See docs/internals/19_runtime-addon.md.
 * @module AddonLoader
 */
import {
  ADDON_FILES,
  ADDON_MANIFEST_FILE,
  ADDON_SIGNATURE_FILE,
  ADDON_WEB_FILES,
  ADDON_WEB_ROUTE_PREFIX,
  addonFileCap,
  addonFileHash,
  addonFileUrl,
  type AddonExpectation,
  type AddonManifest,
  type AddonWebFile,
  verifyAddonFiles,
  verifyAddonManifest,
} from "@t3tools/contracts/addon";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type WorkUpdatePlatform } from "@t3tools/contracts/workUpdates";
import { isBuildExtension } from "@t3tools/contracts/extension";
import {
  EXTENSION_API_VERSION,
  SignedHttpError,
  type ExtensionContracts,
} from "@t3tools/extension-api";
import { setExtensionAvailabilityGate } from "@t3tools/contracts/extensionHost";
import type { RegisterServerExtension } from "@t3tools/extension-api/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareAddonVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import packageJson from "../../../package.json" with { type: "json" };
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as KevBinding from "../../bots/KevBinding.ts";
import * as ServerConfig from "../../config.ts";
import * as SignedHttpClient from "../../signedHttp/SignedHttpClient.ts";
import * as WorkUpdateToken from "../../workUpdates/WorkUpdateToken.ts";
import * as ServerExtensionHost from "../ServerExtensionHost.ts";
import { publishServerHostModules } from "./hostModules.ts";

// Set by apps/server/vite.config.ts from TRUHUB_ADDON_PUBLIC_KEY; absent when running from source.
declare const __TRUHUB_ADDON_PUBLIC_KEY__: string | undefined;

/** The add-on this app loads: only Work exists (one add-on, from one place). */
const ADDON_ID = "work";

/** The Ed25519 public key compiled into this build, or "" when the build has none. */
const BUILD_ADDON_PUBLIC_KEY =
  typeof __TRUHUB_ADDON_PUBLIC_KEY__ === "string" ? __TRUHUB_ADDON_PUBLIC_KEY__.trim() : "";

/** One deadline for a whole download: the token, every file's headers and body. */
const DOWNLOAD_DEADLINE = Duration.minutes(3);
/** Access is decided again this often (the lease renewed), and whenever the bound account changes. */
const RECHECK_EVERY = Duration.hours(6);
const BINDING_POLL = Duration.minutes(1);

/**
 * Why the channel gave no add-on. Only `denied` is TruSphere saying no, and only it removes the
 * cached copy; `unbound` loads nothing from the cache; `offline` and `not-published` fall back to it.
 */
export class AddonFetchFailure extends Schema.TaggedError<AddonFetchFailure>()(
  "AddonFetchFailure",
  {
    kind: Schema.Literals(["offline", "denied", "not-published", "unbound"]),
    /** Safe to log: a status or code, never a token or body. */
    detail: Schema.String,
    status: Schema.optional(Schema.Number),
    /** Who answered: TruSphere itself, or the storage host its redirect named. */
    origin: Schema.optional(Schema.Literals(["trusphere", "storage"])),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class AddonImportError extends Schema.TaggedError<AddonImportError>()("AddonImportError", {
  cause: Schema.Defect(),
}) {}

/** One add-on file from the private channel. */
export type AddonFetch = (file: string) => Effect.Effect<Uint8Array, AddonFetchFailure>;

/** An add-on whose manifest, signature and every file were checked against this app. */
export interface VerifiedAddon {
  readonly manifest: AddonManifest;
  readonly manifestBytes: Uint8Array;
  /** Lowercase hex SHA-256 of `manifestBytes`: the add-on generation's identity. */
  readonly manifestSha256: string;
  readonly signature: Uint8Array;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

const verify = Effect.fn("AddonLoader.verify")(function* (
  expected: AddonExpectation,
  manifestBytes: Uint8Array,
  signature: Uint8Array,
  readFile: (name: string) => Effect.Effect<Uint8Array, AddonFetchFailure>,
) {
  const checked = yield* Effect.promise(() =>
    verifyAddonManifest({ manifest: manifestBytes, signature, expected }),
  );
  if (!checked.ok) return checked;
  const files = new Map<string, Uint8Array>();
  for (const name of Object.keys(checked.manifest.files)) {
    files.set(name, yield* readFile(name));
  }
  const filesChecked = yield* Effect.promise(() => verifyAddonFiles(checked.manifest, files));
  if (!filesChecked.ok) return filesChecked;
  const manifestSha256 = yield* Effect.promise(() => addonFileHash(manifestBytes));
  return {
    ok: true as const,
    addon: {
      manifest: checked.manifest,
      manifestBytes,
      manifestSha256,
      signature,
      files,
    } satisfies VerifiedAddon,
  };
});

// ── Replay floor ────────────────────────────────────────────────────────────────────────────────

const AcceptedAddon = Schema.Struct({ addonVersion: Schema.String, manifestSha256: Schema.String });
type AcceptedAddon = typeof AcceptedAddon.Type;

/**
 * Kept beside the cache, never inside a replaceable generation: the highest add-on accepted per app
 * version (the replay floor), and the bound account the cache was last authorized for.
 */
const AddonState = Schema.Struct({
  account: Schema.optionalKey(Schema.String),
  accepted: Schema.Record(Schema.String, AcceptedAddon),
});
type AddonState = typeof AddonState.Type;
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(AddonState));
const encodeState = Schema.encodeSync(Schema.fromJsonString(AddonState));

/**
 * The state file as found. `Absent` is a first install; `Damaged` (unreadable, a link, too large,
 * malformed) means the floor is unknown, so nothing loads from the cache until a fresh, verified
 * download rewrites it.
 */
type StateRead =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Present"; readonly state: AddonState }
  | { readonly _tag: "Damaged"; readonly detail: string };

/** Why `addon` may not replace the floor: an older version, or other bytes at the same version. */
const floorRefusal = (
  floor: AcceptedAddon | undefined,
  addon: Pick<VerifiedAddon, "manifest" | "manifestSha256">,
): string | null => {
  if (floor === undefined) return null;
  const order = compareAddonVersions(addon.manifest.addonVersion, floor.addonVersion);
  if (order < 0) return `downgrade from ${floor.addonVersion}`;
  if (order === 0 && addon.manifestSha256 !== floor.manifestSha256) {
    return `another manifest for ${floor.addonVersion}`;
  }
  return null;
};

// ── Cache: <root>/<truhubVersion>/<generation>/, named by <root>/<truhubVersion>/current ─────────
//
// Every directory from `<state dir>/addons` down is checked with lstat before anything is read,
// written or removed: a link or a non-directory anywhere on that path turns the cache off. Only
// names this code creates are ever removed; anything else is left alone.

const CACHE_FILES = new Set<string>([...ADDON_FILES, ADDON_MANIFEST_FILE, ADDON_SIGNATURE_FILE]);
const POINTER_FILE = "current";
const STATE_FILE = "state.json";
/** `<manifest sha256>`, or `<manifest sha256>-<random>` when a damaged copy holds the plain name. */
const GENERATION_NAME = /^([0-9a-f]{64})(?:-[0-9a-f]{16})?$/u;
/** Staging directories and temporary files, made with exclusive creation. */
const SCRATCH_NAME = /^\.(?:staging|tmp)-[0-9a-f]{16}$/u;
/**
 * What a refusal took out of the cache, renamed aside under the cache's lock and deleted after it.
 * Only this name is ever deleted outside the lock: a deletion Node could not stop (one cut short
 * still runs on disk) can then never reach a version directory a later download wrote.
 */
const REVOKED_NAME = /^\.revoked-[0-9a-f]{16}$/u;
const VERSION_NAME = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:[-+][0-9A-Za-z.+-]{1,64})?$/u;

export class AddonCacheError extends Schema.TaggedError<AddonCacheError>()("AddonCacheError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const cacheError = (detail: string, cause?: unknown) => new AddonCacheError({ detail, cause });
const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";
const randomName = (prefix: "staging" | "tmp" | "revoked") =>
  `.${prefix}-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;

/** The cache's directories: `<state dir>/addons`, then `<id>`, then one per app version. */
interface CacheLayout {
  readonly addons: string;
  readonly root: string;
  readonly version: (truhubVersion: string) => string;
}

const cacheLayout = (path: Path.Path, root: string): CacheLayout => ({
  addons: path.dirname(root),
  root,
  version: (truhubVersion) => path.join(root, truhubVersion),
});

/**
 * lstat each of `dirs`, outermost first: `missing` at the first that does not exist, `unsafe` when
 * one is a link, not a directory, or cannot be read.
 */
const checkDirectories = Effect.fn("AddonLoader.checkDirectories")(function* (
  dirs: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const dir of dirs) {
    const info = yield* fs.lstat(dir).pipe(Effect.result);
    if (info._tag === "Failure") return isNotFound(info.failure) ? "missing" : "unsafe";
    if (info.success.type !== "Directory") return "unsafe";
  }
  return "ok" as const;
});

/** `checkDirectories`, creating each missing one (never through a link); fails when unsafe. */
const ensureDirectories = Effect.fn("AddonLoader.ensureDirectories")(function* (
  dirs: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  for (const dir of dirs) {
    const info = yield* fs.lstat(dir).pipe(Effect.result);
    if (info._tag === "Failure") {
      if (!isNotFound(info.failure))
        return yield* cacheError(`${dir} cannot be read`, info.failure);
      yield* fs.makeDirectory(dir).pipe(Effect.ignore);
    }
    const after = yield* fs
      .lstat(dir)
      .pipe(Effect.mapError((cause) => cacheError(`${dir} cannot be read`, cause)));
    if (after.type !== "Directory") return yield* cacheError(`${dir} is not a directory`);
  }
});

/** Reads a cached file only if it is a regular file (not a link) within its cap. */
const readRegularFile = Effect.fn("AddonLoader.readRegularFile")(function* (
  file: string,
  cap: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(file).pipe(Effect.mapError((cause) => cacheError(file, cause)));
  if (info.type !== "File") return yield* cacheError(`${file} is not a regular file`);
  if (Number(info.size) > cap) return yield* cacheError(`${file} is too large`);
  const bytes = yield* fs.readFile(file).pipe(Effect.mapError((cause) => cacheError(file, cause)));
  if (bytes.byteLength > cap) return yield* cacheError(`${file} is too large`);
  return bytes;
});

/**
 * Writes `bytes` to `dir/name` durably: a new temporary file, flushed to disk, renamed over the old
 * one, then the directory flushed. A reader sees the old content or the new, even after a crash.
 */
const writeDurably = Effect.fn("AddonLoader.writeDurably")(function* (
  dir: string,
  name: string,
  bytes: Uint8Array,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = path.join(dir, randomName("tmp"));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(temp, { flag: "wx" });
      yield* file.writeAll(bytes);
      yield* file.sync;
    }),
  ).pipe(
    Effect.andThen(fs.rename(temp, path.join(dir, name))),
    Effect.tapError(() => fs.remove(temp).pipe(Effect.ignore)),
    Effect.mapError((cause) => cacheError(`${name} could not be written`, cause)),
  );
  // Not every platform can flush a directory; the rename has happened either way.
  yield* Effect.scoped(
    fs.open(dir, { flag: "r" }).pipe(Effect.flatMap((handle) => handle.sync)),
  ).pipe(Effect.ignore);
});

/** The generation `<version dir>/current` names, if it is a well-formed pointer. */
const readPointer = Effect.fn("AddonLoader.readPointer")(function* (versionDir: string) {
  const path = yield* Path.Path;
  const bytes = yield* readRegularFile(path.join(versionDir, POINTER_FILE), 128).pipe(
    Effect.option,
  );
  if (Option.isNone(bytes)) return Option.none<string>();
  const name = new TextDecoder().decode(bytes.value).trim();
  return GENERATION_NAME.test(name) ? Option.some(name) : Option.none<string>();
});

/** The add-on in one generation directory, verified again; why not when it is refused. */
const readGeneration = Effect.fn("AddonLoader.readGeneration")(function* (
  expected: AddonExpectation,
  dir: string,
  digest: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const refused = (reason: string, detail: string) =>
    Effect.succeed({ ok: false as const, reason, detail });
  const dirInfo = yield* fs.lstat(dir).pipe(Effect.option);
  if (Option.isNone(dirInfo) || dirInfo.value.type !== "Directory") {
    return yield* refused("not-a-directory", digest);
  }
  const entries = yield* fs.readDirectory(dir).pipe(Effect.option);
  if (Option.isNone(entries)) return yield* refused("unreadable", digest);
  const unexpected = entries.value.filter((name) => !CACHE_FILES.has(name));
  if (unexpected.length > 0) return yield* refused("extra-file", unexpected.join(", "));
  const read = (name: string) =>
    readRegularFile(path.join(dir, name), addonFileCap(name)).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError(
        (error) => new AddonFetchFailure({ kind: "not-published", detail: error.detail }),
      ),
    );
  const result = yield* Effect.gen(function* () {
    return yield* verify(
      expected,
      yield* read(ADDON_MANIFEST_FILE),
      yield* read(ADDON_SIGNATURE_FILE),
      read,
    );
  }).pipe(Effect.result);
  if (result._tag === "Failure") return yield* refused("unreadable", result.failure.detail);
  if (!result.success.ok) return yield* refused(result.success.reason, result.success.detail);
  if (result.success.addon.manifestSha256 !== digest) return yield* refused("wrong-digest", digest);
  return { ok: true as const, addon: result.success.addon };
});

/** The cached add-on for this version, verified again; None when absent, unsafe or refused. */
const fromCache = Effect.fn("AddonLoader.fromCache")(function* (
  expected: AddonExpectation,
  layout: CacheLayout,
) {
  const path = yield* Path.Path;
  const versionDir = layout.version(expected.truhubVersion);
  const dirs = yield* checkDirectories([layout.addons, layout.root, versionDir]);
  if (dirs !== "ok") {
    if (dirs === "unsafe") yield* Effect.logError("the add-on cache is not a plain directory");
    return Option.none<VerifiedAddon>();
  }
  const name = yield* readPointer(versionDir);
  if (Option.isNone(name)) return Option.none<VerifiedAddon>();
  const digest = GENERATION_NAME.exec(name.value)?.[1] ?? "";
  const result = yield* readGeneration(expected, path.join(versionDir, name.value), digest);
  if (!result.ok) {
    yield* Effect.logError("the cached add-on was refused", {
      reason: result.reason,
      detail: result.detail,
    });
    return Option.none<VerifiedAddon>();
  }
  return Option.some(result.addon);
});

/**
 * Removes `dir/name` when `name` is one this code creates (`allowed`) and it is not a link to
 * follow: a link is unlinked, a file removed, a directory removed with what it holds.
 */
const removeOwnEntry = Effect.fn("AddonLoader.removeOwnEntry")(function* (
  dir: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entry = path.join(dir, name);
  const info = yield* fs.lstat(entry).pipe(Effect.result);
  if (info._tag === "Failure") {
    // Gone already is done; anything else (no permission to look) leaves it in place.
    if (isNotFound(info.failure)) return;
    return yield* cacheError(`${entry} cannot be read`, info.failure);
  }
  yield* fs
    .remove(entry, { recursive: info.success.type === "Directory" })
    .pipe(Effect.mapError((cause) => cacheError(`${entry} could not be removed`, cause)));
});

/** Removes staging, and every generation the pointer does not name, from one version's cache. */
const pruneVersion = Effect.fn("AddonLoader.pruneVersion")(function* (
  layout: CacheLayout,
  truhubVersion: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const versionDir = layout.version(truhubVersion);
  if ((yield* checkDirectories([layout.addons, layout.root, versionDir])) !== "ok") {
    return yield* cacheError(`${versionDir} is not a plain directory`);
  }
  const current = yield* readPointer(versionDir);
  const entries = yield* fs
    .readDirectory(versionDir)
    .pipe(Effect.mapError((cause) => cacheError(`${versionDir} cannot be listed`, cause)));
  for (const name of entries) {
    if (Option.isSome(current) && name === current.value) continue;
    if (GENERATION_NAME.test(name) || SCRATCH_NAME.test(name)) {
      yield* removeOwnEntry(versionDir, name);
    }
  }
});

const readState = Effect.fn("AddonLoader.readState")(function* (layout: CacheLayout) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dirs = yield* checkDirectories([layout.addons, layout.root]);
  if (dirs === "missing") return { _tag: "Absent" } as StateRead;
  if (dirs === "unsafe") return { _tag: "Damaged", detail: "not a plain directory" } as StateRead;
  const file = path.join(layout.root, STATE_FILE);
  const info = yield* fs.lstat(file).pipe(Effect.result);
  if (info._tag === "Failure") {
    return (
      isNotFound(info.failure) ? { _tag: "Absent" } : { _tag: "Damaged", detail: "unreadable" }
    ) as StateRead;
  }
  const bytes = yield* readRegularFile(file, 64 * 1024).pipe(Effect.result);
  if (bytes._tag === "Failure") {
    return { _tag: "Damaged", detail: bytes.failure.detail } as StateRead;
  }
  return Option.match(decodeState(new TextDecoder().decode(bytes.success)), {
    onNone: (): StateRead => ({ _tag: "Damaged", detail: "malformed" }),
    onSome: (state): StateRead => ({ _tag: "Present", state }),
  });
});

const writeState = Effect.fn("AddonLoader.writeState")(function* (
  layout: CacheLayout,
  state: AddonState,
) {
  yield* ensureDirectories([layout.addons, layout.root]);
  yield* writeDurably(layout.root, STATE_FILE, new TextEncoder().encode(encodeState(state)));
});

/**
 * Adds `addon` as an immutable generation beside the others and returns its name. Nothing points at
 * it yet: `publishGeneration` does that only after the replay floor is saved, so a crash or a failed
 * floor write leaves `current` and the generation it names untouched (an unreferenced generation is
 * pruned at the next start).
 */
const placeGeneration = Effect.fn("AddonLoader.placeGeneration")(function* (
  expected: AddonExpectation,
  layout: CacheLayout,
  addon: VerifiedAddon,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versionDir = layout.version(expected.truhubVersion);
  yield* ensureDirectories([layout.addons, layout.root, versionDir]);
  const write = (to: string, bytes: Uint8Array) =>
    fs
      .writeFile(to, bytes, { flag: "wx" })
      .pipe(Effect.mapError((cause) => cacheError(`${to} could not be written`, cause)));
  let name = addon.manifestSha256;
  const existing = yield* fs.lstat(path.join(versionDir, name)).pipe(Effect.option);
  // The same digest already here and still valid: reuse it rather than replace what may be running.
  const reusable =
    Option.isSome(existing) &&
    (yield* readGeneration(expected, path.join(versionDir, name), addon.manifestSha256)).ok;
  if (!reusable) {
    if (Option.isSome(existing)) name = `${addon.manifestSha256}-${randomName("tmp").slice(5)}`;
    const staging = path.join(versionDir, randomName("staging"));
    yield* fs
      .makeDirectory(staging)
      .pipe(Effect.mapError((cause) => cacheError("staging could not be made", cause)));
    yield* write(path.join(staging, ADDON_MANIFEST_FILE), addon.manifestBytes);
    yield* write(path.join(staging, ADDON_SIGNATURE_FILE), addon.signature);
    for (const [file, bytes] of addon.files) yield* write(path.join(staging, file), bytes);
    yield* fs
      .rename(staging, path.join(versionDir, name))
      .pipe(Effect.mapError((cause) => cacheError("generation could not be placed", cause)));
  }
  return name;
});

/** Points the version at a placed generation, then prunes the generations nothing names. */
const publishGeneration = Effect.fn("AddonLoader.publishGeneration")(function* (
  expected: AddonExpectation,
  layout: CacheLayout,
  name: string,
) {
  const versionDir = layout.version(expected.truhubVersion);
  yield* writeDurably(versionDir, POINTER_FILE, new TextEncoder().encode(`${name}\n`));
  yield* pruneVersion(layout, expected.truhubVersion);
});

/** Which refused entries a quarantine moves aside; see `quarantineAddonCache`. */
interface QuarantineScope {
  /** Every app version's and scratch entry ("all"), or only these names (and `STATE_FILE`). */
  readonly entries: "all" | ReadonlySet<string>;
  /** An app version to leave in place: the one a live lease granted again since. */
  readonly keep?: string;
  /** Whether the state file stops authorizing any account (not while a lease is live). */
  readonly clearAccount: boolean;
}

/**
 * Access refused, under the cache's lock: the account is cleared and each refused entry renamed
 * aside (`REVOKED_NAME`); the replay floor stays. Gives the names still owed (`STATE_FILE` for the
 * account); fails only when the cache itself cannot be looked at.
 */
const quarantineAddonCache = Effect.fn("AddonLoader.quarantineAddonCache")(function* (
  root: string,
  scope: QuarantineScope,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const layout = cacheLayout(path, root);
  const wanted = (name: string) => scope.entries === "all" || scope.entries.has(name);
  const failed: Array<string> = [];
  if (scope.clearAccount && wanted(STATE_FILE)) {
    const state = yield* readState(layout);
    // A damaged state file already authorizes nothing; it is left for the next download to replace.
    if (state._tag === "Present" && state.state.account !== undefined) {
      yield* writeState(layout, { accepted: state.state.accepted }).pipe(
        Effect.catch(() => Effect.sync(() => failed.push(STATE_FILE))),
      );
    }
  }
  const dirs = yield* checkDirectories([layout.addons, layout.root]);
  if (dirs === "unsafe") return yield* cacheError("the add-on cache is not a plain directory");
  if (dirs === "missing") return failed;
  const entries = yield* fs
    .readDirectory(root)
    .pipe(Effect.mapError((cause) => cacheError("the add-on cache cannot be listed", cause)));
  for (const name of entries) {
    if (!VERSION_NAME.test(name) && !SCRATCH_NAME.test(name)) continue;
    if (name === scope.keep || !wanted(name)) continue;
    const entry = path.join(root, name);
    const info = yield* fs.lstat(entry).pipe(Effect.result);
    if (info._tag === "Failure") {
      // Gone already is done; anything else (no permission to look) leaves it owed.
      if (!isNotFound(info.failure)) failed.push(name);
      continue;
    }
    yield* fs
      .rename(entry, path.join(root, randomName("revoked")))
      .pipe(Effect.catch(() => Effect.sync(() => failed.push(name))));
  }
  return failed;
});

/**
 * Deletes what refusals moved aside. Needs no lock: nothing else uses those names, and a deletion
 * that outlives its deadline can only delete what was refused.
 */
const purgeRevoked = Effect.fn("AddonLoader.purgeRevoked")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const layout = cacheLayout(path, root);
  const dirs = yield* checkDirectories([layout.addons, layout.root]);
  if (dirs === "missing") return;
  if (dirs === "unsafe") return yield* cacheError("the add-on cache is not a plain directory");
  const entries = yield* fs
    .readDirectory(root)
    .pipe(Effect.mapError((cause) => cacheError("the add-on cache cannot be listed", cause)));
  const failures: Array<string> = [];
  for (const name of entries) {
    if (!REVOKED_NAME.test(name)) continue;
    yield* removeOwnEntry(root, name).pipe(
      Effect.catch((error) => Effect.sync(() => failures.push(error.detail))),
    );
  }
  if (failures.length > 0) return yield* cacheError(failures.join("; "));
});

/**
 * Access refused: the cached add-on goes, for every app version, and nothing authorizes the cache
 * (see `quarantineAddonCache`, then `purgeRevoked`). Fails when any step fails.
 */
export const revokeAddonCache = Effect.fn("AddonLoader.revokeAddonCache")(function* (root: string) {
  const failed = yield* quarantineAddonCache(root, { entries: "all", clearAccount: true });
  if (failed.length > 0) return yield* cacheError(`could not move aside: ${failed.join(", ")}`);
  yield* purgeRevoked(root);
});

/** Startup tidying: what a crash left beside each version's generation. */
const pruneCache = Effect.fn("AddonLoader.pruneCache")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const layout = cacheLayout(path, root);
  const dirs = yield* checkDirectories([layout.addons, layout.root]);
  if (dirs === "unsafe") {
    return yield* Effect.logError("the add-on cache is not a plain directory; leaving it alone");
  }
  if (dirs === "missing") return;
  const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
  for (const name of entries) {
    if (SCRATCH_NAME.test(name)) {
      yield* removeOwnEntry(root, name).pipe(Effect.ignore);
      continue;
    }
    if (!VERSION_NAME.test(name)) continue;
    const info = yield* fs.lstat(path.join(root, name)).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "Directory") {
      yield* pruneVersion(layout, name).pipe(Effect.ignore);
    }
  }
});

// ── Resolution ──────────────────────────────────────────────────────────────────────────────────

export type AddonSource = "channel" | "cache";

export type AddonResolution =
  | { readonly _tag: "Loaded"; readonly addon: VerifiedAddon; readonly source: AddonSource }
  /** TruSphere refused this person: nothing loads; the caller revokes the cache. */
  | { readonly _tag: "Denied" }
  /** No bound account, or not the one the cache was authorized for: nothing loads. */
  | { readonly _tag: "Unbound" }
  /** No valid copy, from the channel or the cache, or the new floor could not be saved. */
  | { readonly _tag: "None" };

/**
 * Recovers from a failure or defect with `recover`; an interruption still interrupts, with its
 * original interruptions and any defect that came with them. A typed failure beside them cannot
 * travel on (the caller does not declare it), so it is logged first rather than lost. Exported
 * for tests.
 */
export const recoverUnlessInterrupted =
  <B, E2, R2>(recover: (cause: Cause.Cause<unknown>) => Effect.Effect<B, E2, R2>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, E2, R | R2> =>
    Effect.catchCause(self, (cause) => {
      if (!Cause.hasInterrupts(cause)) return recover(cause);
      const failures = cause.reasons.filter(Cause.isFailReason);
      const interrupted = Effect.failCause(
        Cause.fromReasons<never>(
          cause.reasons.filter(
            (reason): reason is Cause.Die | Cause.Interrupt => !Cause.isFailReason(reason),
          ),
        ),
      );
      return failures.length === 0
        ? interrupted
        : Effect.logError("an interrupted add-on step had also failed", {
            failures: failures.map((reason) => String(reason.error)),
          }).pipe(Effect.andThen(interrupted));
    });

/**
 * The verified add-on for this version: the channel's when it serves a valid one that is not older
 * than the last accepted (cached for next time), else the cache's, for the same account only.
 */
export const resolveAddon = Effect.fn("AddonLoader.resolve")(function* (options: {
  readonly expected: AddonExpectation;
  /** `<state dir>/addons/<id>`. */
  readonly root: string;
  /** The bound account's fingerprint now; None without a usable binding. */
  readonly account: Option.Option<string>;
  readonly channel: Effect.Effect<AddonFetch, AddonFetchFailure>;
  /**
   * Whether `account` is still the bound one. Checked before anything is written: an answer that
   * arrived after another person bound (and may have been signed with their binding) must not be
   * recorded as this account's.
   */
  readonly stillBound?: Effect.Effect<boolean>;
}) {
  const path = yield* Path.Path;
  const stillBound = options.stillBound ?? Effect.succeed(true);
  const version = options.expected.truhubVersion;
  const layout = cacheLayout(path, options.root);
  if (Option.isNone(options.account)) {
    yield* Effect.logInfo("no add-on: this server is not bound to a TruSphere account");
    return { _tag: "Unbound" } as const;
  }
  const account = options.account.value;
  const remote = yield* options.channel.pipe(
    Effect.flatMap((fetch) =>
      Effect.gen(function* () {
        const manifestBytes = yield* fetch(ADDON_MANIFEST_FILE);
        const signature = yield* fetch(ADDON_SIGNATURE_FILE);
        return yield* verify(options.expected, manifestBytes, signature, fetch);
      }),
    ),
    Effect.timeoutOrElse({
      duration: DOWNLOAD_DEADLINE,
      orElse: () => Effect.fail(new AddonFetchFailure({ kind: "offline", detail: "deadline" })),
    }),
    Effect.result,
  );
  if (remote._tag === "Failure") {
    const { kind, detail, status, origin } = remote.failure;
    if (kind === "denied") {
      yield* Effect.logInfo("no add-on: this person has no access to it", { detail, status });
      return { _tag: "Denied" } as const;
    }
    if (kind === "unbound") {
      yield* Effect.logInfo("no add-on: TruSphere does not know this server's account", { detail });
      return { _tag: "Unbound" } as const;
    }
    yield* Effect.logInfo("the add-on channel gave nothing; trying the cached copy", {
      kind,
      detail,
      status,
      origin,
    });
  }
  const stateRead = yield* readState(layout);
  const state = stateRead._tag === "Present" ? stateRead.state : undefined;
  if (stateRead._tag === "Damaged") {
    yield* Effect.logError("the add-on's state is damaged; only a fresh download may load", {
      detail: stateRead.detail,
    });
  }
  const floor = state?.accepted[version];
  if (remote._tag === "Success") {
    if (!remote.success.ok) {
      yield* Effect.logError("the channel's add-on was refused", {
        reason: remote.success.reason,
        detail: remote.success.detail,
      });
    } else {
      const addon = remote.success.addon;
      const refusal = floorRefusal(floor, addon);
      if (refusal !== null) {
        yield* Effect.logError("the channel's add-on was refused", {
          reason: "replay",
          detail: refusal,
        });
      } else {
        if (!(yield* stillBound)) {
          yield* Effect.logInfo("the binding changed during the download; nothing is recorded");
          return { _tag: "None" } as const;
        }
        const placed = yield* placeGeneration(options.expected, layout, addon).pipe(
          Effect.asSome,
          recoverUnlessInterrupted((cause) =>
            Effect.logWarning("the add-on could not be cached; it runs from memory", {
              cause,
            }).pipe(Effect.as(Option.none<string>())),
          ),
        );
        // The floor is on disk before the new add-on runs or becomes current, or neither happens.
        const saved = yield* writeState(layout, {
          account,
          accepted: {
            ...state?.accepted,
            [version]: {
              addonVersion: addon.manifest.addonVersion,
              manifestSha256: addon.manifestSha256,
            },
          },
        }).pipe(Effect.result);
        if (saved._tag === "Failure") {
          yield* Effect.logError("the add-on's replay floor could not be saved; not running it", {
            detail: saved.failure.detail,
          });
          return { _tag: "None" } as const;
        }
        if (Option.isSome(placed)) {
          yield* publishGeneration(options.expected, layout, placed.value).pipe(
            recoverUnlessInterrupted((cause) =>
              Effect.logWarning("the cached add-on could not be made current", { cause }),
            ),
          );
        }
        return { _tag: "Loaded", addon, source: "channel" } as const;
      }
    }
  }
  if (state === undefined) return { _tag: "None" } as const;
  if (state.account !== undefined && state.account !== account) {
    yield* Effect.logInfo("the cached add-on was authorized for another account; not loading it");
    return { _tag: "Unbound" } as const;
  }
  const cached =
    state.account === undefined
      ? Option.none<VerifiedAddon>()
      : yield* fromCache(options.expected, layout);
  if (Option.isNone(cached)) return { _tag: "None" } as const;
  // The cache runs only as exactly the add-on the floor records. A new add-on becomes current
  // only after its floor is saved, so a cached copy above the floor means the state was rolled
  // back: running it would leave a floor that lets an older add-on replace it.
  if (
    floor === undefined ||
    floor.addonVersion !== cached.value.manifest.addonVersion ||
    floor.manifestSha256 !== cached.value.manifestSha256
  ) {
    yield* Effect.logError("the cached add-on was refused", {
      reason: "replay",
      detail: `cached ${cached.value.manifest.addonVersion}, floor ${floor?.addonVersion ?? "none"}`,
    });
    return { _tag: "None" } as const;
  }
  return {
    _tag: "Loaded",
    addon: cached.value,
    source: "cache",
  } as const;
});

// ── The private channel ─────────────────────────────────────────────────────────────────────────

const PLATFORMS: Partial<Record<NodeJS.Platform, WorkUpdatePlatform>> = {
  darwin: "mac",
  linux: "linux",
  win32: "windows",
};
const archOf = (arch: NodeJS.Architecture): "arm64" | "x64" | undefined =>
  arch === "arm64" || arch === "x64" ? arch : undefined;

/** Reads at most `cap` bytes of `response`; past that the request is aborted. */
const readCapped = Effect.fn("AddonLoader.readCapped")(function* (
  response: HttpClientResponse.HttpClientResponse,
  file: string,
  origin: "trusphere" | "storage",
) {
  const cap = addonFileCap(file);
  const tooLarge = new AddonFetchFailure({
    kind: "offline",
    detail: `${file} is too large`,
    origin,
  });
  const declared = Number(response.headers["content-length"]);
  if (Number.isFinite(declared) && declared > cap) return yield* tooLarge;
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  yield* response.stream.pipe(
    Stream.mapError(
      (cause) => new AddonFetchFailure({ kind: "offline", detail: `${file} body`, origin, cause }),
    ),
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;
      if (size > cap) return Effect.fail(tooLarge);
      chunks.push(chunk);
      return Effect.void;
    }),
  );
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
});

/**
 * What a non-success answer means, as the desktop's Work feed reads it (DesktopWorkUpdateFeed):
 * from TruSphere, 403 is a refusal, 401 a stale token and 404 nothing published; any failure from
 * the storage host its redirect named is an outage, never a refusal.
 */
const feedStatusKind = (
  status: number,
  origin: "trusphere" | "storage",
): "denied" | "stale-token" | "not-published" | "offline" => {
  if (origin === "storage") return "offline";
  if (status === 403) return "denied";
  if (status === 401) return "stale-token";
  if (status === 404) return "not-published";
  return "offline";
};

/** A grant from TruSphere, asked for again once when it answers 401. */
const issueGrant = Effect.fn("AddonLoader.issueGrant")(function* (truhubVersion: string) {
  const tokens = yield* WorkUpdateToken.WorkUpdateToken;
  const platform = PLATFORMS[yield* HostProcess.Platform];
  const arch = archOf(yield* HostProcess.Architecture);
  if (platform === undefined || arch === undefined) {
    return yield* new AddonFetchFailure({ kind: "offline", detail: "unsupported platform" });
  }
  const request = { platform, arch, currentVersion: truhubVersion };
  let grant = yield* tokens.issue(request);
  if (grant._tag === "Refused" && grant.status === 401) grant = yield* tokens.issue(request);
  if (grant._tag === "Granted") return grant;
  const { problem, status } = grant;
  const kind =
    status === 403 || status === 401
      ? "denied"
      : problem === "not-connected"
        ? "unbound"
        : "offline";
  return yield* new AddonFetchFailure({
    kind,
    detail: `token: ${problem}`,
    origin: "trusphere",
    ...(status === undefined ? {} : { status }),
  });
});

/** The private channel, through a Work feed token from TruSphere. Exported for tests. */
export const liveChannel = Effect.fn("AddonLoader.channel")(function* (truhubVersion: string) {
  const http = yield* HttpClient.HttpClient;
  const services = yield* Effect.context<WorkUpdateToken.WorkUpdateToken>();
  // A token asked for again (on a 401) is asked as the same account as the first, or refused.
  const signAs = yield* SignedHttpClient.SigningAccount;
  let grant = yield* issueGrant(truhubVersion);
  let refreshed = false;
  // Redirects are followed by hand: the token goes to TruSphere only, never the storage host.
  const get = (url: string, origin: "trusphere" | "storage", token?: string) =>
    http
      .execute(
        token === undefined
          ? HttpClientRequest.get(url)
          : HttpClientRequest.get(url).pipe(HttpClientRequest.bearerToken(token)),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError(
          (cause) =>
            new AddonFetchFailure({ kind: "offline", detail: "request failed", origin, cause }),
        ),
      );
  const failed = (status: number, origin: "trusphere" | "storage", file: string) => {
    const kind = feedStatusKind(status, origin);
    return new AddonFetchFailure({
      kind: kind === "stale-token" ? "denied" : kind,
      detail: `${file}: HTTP ${status}`,
      status,
      origin,
    });
  };
  const fetch: AddonFetch = Effect.fn("AddonLoader.fetch")(function* (file: string) {
    // The URL is built on the feed's origin, which WorkUpdateToken checked is TruSphere's own.
    const feedOrigin = new URL(grant.feedUrl).origin;
    const url = addonFileUrl(grant.feedUrl, truhubVersion, file);
    const first = yield* get(url, "trusphere", grant.token);
    if (first.status === 401 && !refreshed) {
      refreshed = true;
      grant = yield* issueGrant(truhubVersion).pipe(
        Effect.provideContext(services),
        Effect.provideService(SignedHttpClient.SigningAccount, signAs),
      );
      return yield* fetch(file);
    }
    if (first.status >= 200 && first.status < 300)
      return yield* readCapped(first, file, "trusphere");
    if (first.status < 300 || first.status >= 400)
      return yield* failed(first.status, "trusphere", file);
    const location = first.headers.location;
    if (location === undefined || !URL.canParse(location, url)) {
      return yield* new AddonFetchFailure({
        kind: "offline",
        detail: "bad redirect",
        origin: "trusphere",
      });
    }
    const target = new URL(location, url);
    if (target.protocol !== "https:" && target.origin !== feedOrigin) {
      return yield* new AddonFetchFailure({
        kind: "offline",
        detail: "insecure redirect",
        origin: "storage",
      });
    }
    const second = yield* get(target.href, "storage");
    if (second.status >= 200 && second.status < 300)
      return yield* readCapped(second, file, "storage");
    return yield* failed(second.status, "storage", file);
  });
  return fetch;
});

// ── Activation ──────────────────────────────────────────────────────────────────────────────────

/**
 * Imports a module from `bytes` as they are: no file is read between verification and import.
 * The add-on build makes each module self-contained, so it has no relative imports to resolve.
 */
const importVerifiedModule = Effect.fn("AddonLoader.importVerifiedModule")(function* (
  bytes: Uint8Array,
) {
  return yield* Effect.tryPromise({
    try: () =>
      import(
        /* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(bytes).toString("base64")}`
      ) as Promise<Record<string, unknown>>,
    catch: (cause) => new AddonImportError({ cause }),
  });
});

/** The gate as entry points see it: while Work serves, the signal that completes when it stops. */
type GateEntry = Effect.Effect<Deferred.Deferred<void> | null>;

/**
 * What the add-on's entry points and the context it is given check as each call is made (see
 * `gateRegistration`), never a value copied earlier.
 */
interface Gate {
  /** While Work serves, the signal that completes when it stops; null while it does not. */
  readonly entry: Effect.Effect<Deferred.Deferred<void> | null>;
  /** The lease generation a registration that starts now belongs to. */
  readonly claim: () => number;
  /** Whether that generation's lease still holds: positive, current, not run out. */
  readonly holds: (generation: number) => Effect.Effect<boolean>;
  /** The account that generation's lease is for while it holds; null once it does not. */
  readonly account: (generation: number) => Effect.Effect<string | null>;
}

/**
 * `register` behind the gate: its RPCs and tools refuse while it is shut, and what began while it
 * was open stops when it shuts. Its context works only while the lease generation it began under
 * holds, checked as each call starts and as it settles; a late result is dropped.
 */
const gateRegistration = (
  contracts: ExtensionContracts,
  register: RegisterServerExtension,
  gate: Gate,
): RegisterServerExtension => {
  const message = `The ${contracts.id} extension is not available to this server's account.`;
  const refused = Effect.die(new Error(message));
  const shut = (signal: Deferred.Deferred<void>) =>
    Deferred.await(signal).pipe(Effect.andThen(refused));
  const streams = new Set<string>();
  for (const [tag, rpc] of contracts.rpcs.requests) {
    if (RpcSchema.isStreamSchema((rpc as unknown as { successSchema: Schema.Top }).successSchema)) {
      streams.add(tag);
    }
  }
  const entry = gate.entry;
  type Handler = (payload: unknown, options: unknown) => unknown;
  return (ctx) => {
    const generation = gate.claim();
    const holds = gate.holds(generation);
    const guard = Effect.fn("AddonLoader.guard")(function* <A, E>(
      effect: Effect.Effect<A, E>,
      failure: () => E,
    ) {
      if (!(yield* holds)) return yield* Effect.fail(failure());
      const value = yield* effect;
      if (!(yield* holds)) return yield* Effect.fail(failure());
      return value;
    });
    /**
     * A signed request, made only as the account the lease is for: the credential refuses to sign
     * with a binding for anyone else, read as it signs (`SignedHttpClient.SigningAccount`).
     */
    const signedAs = Effect.fn("AddonLoader.signedAs")(function* <A, E>(
      effect: Effect.Effect<A, E>,
      failure: () => E,
    ) {
      const account = yield* gate.account(generation);
      if (account === null) return yield* Effect.fail(failure());
      const value = yield* Effect.provideService(effect, SignedHttpClient.SigningAccount, account);
      if (!(yield* holds)) return yield* Effect.fail(failure());
      return value;
    });
    const storeLost = () => ({ _tag: "ExtensionStoreFailure" as const, message });
    const httpLost = () => new SignedHttpError({ reason: "not-configured", message });
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- a registration may fail with anything; the host records it
    return register({
      ...ctx,
      http: {
        ...ctx.http,
        baseUrl: Effect.flatMap(holds, (held) => (held ? ctx.http.baseUrl : Effect.succeedNone)),
        execute: (request) => signedAs(ctx.http.execute(request), httpLost),
        json: (request, schema) => signedAs(ctx.http.json(request, schema), httpLost),
      },
      secrets: {
        get: (name) => guard(ctx.secrets.get(name), storeLost),
        set: (name, value) => guard(ctx.secrets.set(name, value), storeLost),
        remove: (name) => guard(ctx.secrets.remove(name), storeLost),
      },
      settings: {
        get: (key, schema) =>
          guard(ctx.settings.get(key, schema), () => undefined).pipe(
            Effect.orElseSucceed(() => Option.none()),
          ),
        set: (key, schema, value) => guard(ctx.settings.set(key, schema, value), storeLost),
        remove: (key) => guard(ctx.settings.remove(key), storeLost),
      },
      handle: (handlers) => {
        const gated: Record<string, Handler> = {};
        for (const [tag, handler] of Object.entries(handlers as Record<string, Handler>)) {
          if (typeof handler !== "function") continue;
          gated[tag] = streams.has(tag)
            ? (payload, options) =>
                Stream.unwrap(
                  Effect.map(entry, (signal) =>
                    signal === null
                      ? Stream.die(new Error(message))
                      : (handler(payload, options) as Stream.Stream<unknown, unknown>).pipe(
                          Stream.interruptWhen(shut(signal)),
                        ),
                  ),
                )
            : (payload, options) =>
                Effect.flatMap(entry, (signal) =>
                  signal === null
                    ? refused
                    : Effect.raceFirst(
                        handler(payload, options) as Effect.Effect<unknown, never>,
                        shut(signal),
                      ),
                );
        }
        return ctx.handle(gated as unknown as Parameters<typeof ctx.handle>[0]);
      },
      addAgentTool: (tool) => {
        const denied = { code: "capability_denied" as const, message };
        return ctx.addAgentTool({
          ...tool,
          handle: (params) =>
            Effect.flatMap(entry, (signal) =>
              signal === null
                ? Effect.fail(denied)
                : Effect.raceFirst(
                    tool.handle(params),
                    Deferred.await(signal).pipe(Effect.andThen(Effect.fail(denied))),
                  ),
            ),
        });
      },
    });
  };
};

/**
 * Imports the verified server module and installs it behind `gate` (see `gateRegistration`);
 * false when it does not run.
 */
const activateAddon = Effect.fn("AddonLoader.activate")(function* (
  addon: VerifiedAddon,
  gate: Gate,
) {
  const host = yield* ServerExtensionHost.ServerExtensionHost;
  const serverModule = addon.files.get("server.js");
  if (serverModule === undefined) return false;
  publishServerHostModules();
  const imported = yield* importVerifiedModule(serverModule).pipe(Effect.result);
  if (imported._tag === "Failure") {
    yield* Effect.logError("the add-on's server module failed to load", {
      cause: String(imported.failure.cause),
    });
    return false;
  }
  const contracts = imported.success.extensionContracts as ExtensionContracts | undefined;
  const register = imported.success.registerServerExtension as RegisterServerExtension | undefined;
  if (
    typeof register !== "function" ||
    contracts === undefined ||
    contracts === null ||
    contracts.id !== addon.manifest.id
  ) {
    yield* Effect.logError("the add-on's server module does not export the extension", {
      extension: addon.manifest.id,
    });
    return false;
  }
  return yield* host.install(contracts, gateRegistration(contracts, register, gate), {
    manifestSha256: addon.manifestSha256,
    truhubVersion: addon.manifest.truhubVersion,
  });
});

export interface RunningAddon {
  readonly manifest: AddonManifest;
  readonly source: AddonSource;
  /** The verified bytes the web fetches, by file; all from this one generation. */
  readonly webFiles: Readonly<Record<AddonWebFile, Uint8Array>>;
  readonly manifestSha256: string;
  /** Whether it serves now: only while a fresh, positive lease holds and the host confirmed it. */
  readonly available: boolean;
}

export class AddonLoader extends Context.Service<
  AddonLoader,
  {
    /** The add-on running in this server, once it does. */
    readonly running: Effect.Effect<Option.Option<RunningAddon>>;
    /** Completes when this start's first load has finished, whatever its outcome. */
    readonly settled: Effect.Effect<void>;
    /** Checks access now and applies the answer; rechecks also run on their own. */
    readonly recheck: Effect.Effect<void>;
  }
>()("t3/extensions/addon/AddonLoader") {}

/** How long a check waits for the host to switch the add-on on or off before going on. */
const SWITCH_DEADLINE = Duration.seconds(15);
/** How long a refused add-on's cache removal may run before it is stopped and owed again. */
const CACHE_CLEANUP_DEADLINE = Duration.minutes(2);
/** How long anything waits for the cache's lock, which a stalled disk can hold for good. */
const CACHE_LOCK_DEADLINE = Duration.minutes(1);
/**
 * How long supplying the add-on (download, cache reads and writes) may take before it gives up
 * with nothing changed: past the download's own deadline, for the disk work around it.
 */
const RESOLVE_DEADLINE = Duration.minutes(5);
/**
 * How many retired host switches (past their deadline, still running) may be pending before no
 * new switch is started. The add-on stays off meanwhile; a retired switch that ends brings the next.
 */
const MAX_RETIRED_SWITCHES = 3;
/**
 * How long one positive decision from TruSphere authorizes Work. Renewed at each check that gets
 * another (every RECHECK_EVERY); one that does not, for any reason, lets it run out.
 */
const LEASE_TTL = Duration.hours(7);
/** How long a check waits for TruSphere's decision; none in time revokes the lease. */
const DECISION_DEADLINE = Duration.seconds(90);
/** How long anything waits to read the binding; a read past it revokes the lease. */
const BINDING_DEADLINE = Duration.seconds(10);
/** After an outage, or a decision or binding read with no answer, the next check comes this soon. */
const RETRY_EVERY = Duration.minutes(5);
/**
 * How long the first install (the host registering the add-on) is waited for. Past it the add-on
 * stays off; an install that still ends is not trusted until the host is asked again.
 */
const INSTALL_DEADLINE = Duration.minutes(1);

export interface LoaderOptions {
  /** How long a check waits for the host's switch; an unanswered one leaves the add-on off. */
  readonly switchDeadline?: Duration.Input;
  /** How long a cache removal may run; one cut short is tried again at the next check. */
  readonly cacheCleanupDeadline?: Duration.Input;
  /** How long a removal or a download waits for the cache's lock before giving up for now. */
  readonly cacheLockDeadline?: Duration.Input;
  /** How long supplying the add-on may take before it gives up with nothing changed. */
  readonly resolveDeadline?: Duration.Input;
  /** How long a positive decision authorizes Work unless renewed. */
  readonly leaseTtl?: Duration.Input;
  /** How long a check waits for TruSphere's decision before revoking. */
  readonly decisionDeadline?: Duration.Input;
  /** How long a read of the binding may take before it revokes. */
  readonly bindingDeadline?: Duration.Input;
  /** How long the first install is waited for before the add-on stays off. */
  readonly installDeadline?: Duration.Input;
}

/** A lease: Work is authorized for `account` until `expiresAt`, as generation `generation`. */
interface Lease {
  readonly account: string;
  readonly generation: number;
  readonly expiresAt: number;
}

/** The authorizer's whole state, changed only in single `Ref` steps. */
interface Authorization {
  readonly lease: Lease | null;
  /**
   * Set while Work serves, for the lease generation it opened under; its `shut` completes when it
   * stops. It serves only while that generation's lease still holds.
   */
  readonly serving: { readonly generation: number; readonly shut: Deferred.Deferred<void> } | null;
  /** The last lease generation handed out; every loss and every fresh grant moves it on. */
  readonly epoch: number;
  /** Moves on whenever a retired host switch ends late: a gate opening it outlived is void. */
  readonly switches: number;
}

/** TruSphere's answer to a check, asked apart from the cache. */
type Decision =
  | {
      readonly _tag: "Granted";
      readonly fetch: AddonFetch;
      /** The manifest the decision fetched, None when nothing is published for this version. */
      readonly manifest: Option.Option<Uint8Array>;
    }
  | { readonly _tag: "Denied"; readonly detail: string }
  | { readonly _tag: "Unbound" }
  | { readonly _tag: "Offline"; readonly detail: string }
  | { readonly _tag: "NoAnswer" }
  | { readonly _tag: "Broken"; readonly cause: Cause.Cause<never> };

/** The loader for `expected`; `layer` passes this build's own. Exported for tests. */
export const makeLoader = Effect.fnUntraced(function* (
  expected: AddonExpectation,
  options: LoaderOptions = {},
) {
  const switchDeadline = options.switchDeadline ?? SWITCH_DEADLINE;
  const cacheCleanupDeadline = options.cacheCleanupDeadline ?? CACHE_CLEANUP_DEADLINE;
  const cacheLockDeadline = options.cacheLockDeadline ?? CACHE_LOCK_DEADLINE;
  const resolveDeadline = options.resolveDeadline ?? RESOLVE_DEADLINE;
  const decisionDeadline = options.decisionDeadline ?? DECISION_DEADLINE;
  const bindingDeadline = options.bindingDeadline ?? BINDING_DEADLINE;
  const installDeadline = options.installDeadline ?? INSTALL_DEADLINE;
  const millis = (duration: Duration.Input) =>
    Duration.toMillis(Duration.fromInputUnsafe(duration));
  const bindingDeadlineMillis = millis(bindingDeadline);
  const leaseTtl = millis(options.leaseTtl ?? LEASE_TTL);
  // A lease is renewed before it runs out, with time to retry an outage on the way.
  const renewEvery = Math.min(millis(RECHECK_EVERY), Math.floor((leaseTtl * 6) / 7));
  const retryEvery = millis(RETRY_EVERY);
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const binding = yield* KevBinding.KevBinding;
  const host = yield* ServerExtensionHost.ServerExtensionHost;
  const clock = yield* Clock.Clock;
  const running = yield* Ref.make(Option.none<Omit<RunningAddon, "available">>());
  const sameAccount = (left: Option.Option<string>, right: Option.Option<string>) =>
    Option.getOrNull(left) === Option.getOrNull(right);

  // ── Supervised work ─────────────────────────────────────────────────────────────────────────
  // Work that must not hold a check (the host's switch, a cache removal, a read that may stall)
  // runs on fibers of its own, each with a deadline. Shutdown interrupts whatever is still running
  // and does not wait for it: a host or disk that hangs never holds the server's stop.
  const detached = new Set<Fiber.Fiber<unknown, unknown>>();
  let stopped = false;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopped = true;
      for (const fiber of detached) fiber.interruptUnsafe();
      detached.clear();
    }),
  );
  const supervise = <A, E, R>(effect: Effect.Effect<A, E, R>, startImmediately = false) =>
    Effect.forkDetach(effect, { startImmediately }).pipe(
      Effect.tap((fiber) =>
        Effect.sync(() => {
          if (stopped) return fiber.interruptUnsafe();
          detached.add(fiber);
          fiber.addObserver(() => detached.delete(fiber));
        }),
      ),
    );
  /**
   * Runs `effect` on a supervised fiber and gives its exit if it ends within `deadline`; None
   * otherwise, the fiber then interrupted but never waited for: something Node cannot stop (a
   * filesystem call, a finalizer) holds nothing past the deadline.
   */
  const within = Effect.fn("AddonLoader.within")(function* <A, E>(
    effect: Effect.Effect<A, E>,
    deadline: Duration.Input,
  ) {
    // Started at once: work that ends without waiting (a binding read) ends before any deadline.
    const fiber = yield* supervise(effect, true);
    const done = fiber.pollUnsafe();
    if (done !== undefined) return Option.some(done);
    const exit = yield* Fiber.await(fiber).pipe(
      Effect.timeoutOption(deadline),
      // Cancelled, it stops the work too, again without waiting for it.
      Effect.onInterrupt(() => Effect.sync(() => fiber.interruptUnsafe())),
    );
    if (Option.isNone(exit)) fiber.interruptUnsafe();
    return exit;
  });
  /** `within` on a supervised fiber of its own: cancelling the caller stops neither the work nor its deadline. */
  const detachedWithin = <A, E>(effect: Effect.Effect<A, E>, deadline: Duration.Input) =>
    supervise(within(effect, deadline)).pipe(Effect.flatMap(Fiber.join));
  /**
   * The account and generation (`KevBinding.snapshot`) within `bindingDeadline`; None without an
   * answer. One read at a time: later callers wait on it, and past its deadline get None at once.
   * Use `observeBinding`, which acts on the answer.
   */
  type BindingRead = {
    readonly account: Option.Option<string>;
    readonly generation: number;
    readonly expiresAt?: number | null;
  };
  let bindingRead: {
    readonly fiber: Fiber.Fiber<BindingRead, unknown>;
    readonly startedAt: number;
  } | null = null;
  const readBinding = Effect.gen(function* () {
    const at = yield* Clock.currentTimeMillis;
    let read = bindingRead;
    if (read === null || read.fiber.pollUnsafe() !== undefined) {
      // Started at once: a read that ends without waiting ends before any deadline.
      read = { fiber: yield* supervise(binding.snapshot, true), startedAt: at };
      bindingRead = read;
    }
    const fiber = read.fiber;
    const done = fiber.pollUnsafe();
    const left = read.startedAt + bindingDeadlineMillis - at;
    const exit =
      done !== undefined
        ? Option.some(done)
        : left <= 0
          ? Option.none<Exit.Exit<BindingRead, unknown>>()
          : yield* Fiber.await(fiber).pipe(Effect.timeoutOption(Duration.millis(left)));
    if (Option.isNone(exit)) {
      fiber.interruptUnsafe();
      return Option.none<BindingRead>();
    }
    return Exit.isSuccess(exit.value) ? Option.some(exit.value.value) : Option.none<BindingRead>();
  });

  // When the next decision is due, and the account the last check read.
  let nextDecisionAt = 0;
  let checkedFor = Option.none<string>();
  // The lease was revoked for another account: the next tick checks, even if it changed back since.
  let rebound = false;
  // Every write of the binding `KevBinding` told of (`onAccountChange`), counted as it is told: an
  // answer TruSphere gave while one came is never granted (see `grant`).
  let bindingWrites = 0;

  // ── The authorizer: a lease, apart from all disk and cache work ─────────────────────────────
  // Work serves only while a positive decision for the account bound now holds, until it runs out.
  // Every other state is off. Nothing here takes the cache's lock or waits for the host.
  const authorization = yield* Ref.make<Authorization>({
    lease: null,
    serving: null,
    epoch: 0,
    switches: 0,
  });
  const liveLease = (now: Authorization, at: number) =>
    now.lease !== null && at < now.lease.expiresAt ? now.lease : null;
  const current = Effect.zipWith(Ref.get(authorization), Clock.currentTimeMillis, (now, at) => ({
    now,
    lease: liveLease(now, at),
  }));
  const entry: GateEntry = Effect.map(current, ({ now, lease }) =>
    lease !== null && now.serving !== null && now.serving.generation === lease.generation
      ? now.serving.shut
      : null,
  );
  const isOpen = Effect.map(entry, (signal) => signal !== null);
  // The lease generation the next registration belongs to: set before the host is asked to
  // register, read by the registration as it starts (see `gateRegistration`).
  let registeringFor = 0;
  const gate: Gate = {
    entry,
    claim: () => registeringFor,
    holds: (generation) =>
      Effect.map(current, ({ lease }) => lease !== null && lease.generation === generation),
    account: (generation) =>
      Effect.map(current, ({ lease }) =>
        lease !== null && lease.generation === generation ? lease.account : null,
      ),
  };
  /**
   * The gate as the registry reads it, at every call and with no fiber running (see
   * `setExtensionAvailabilityGate`): a live lease and a registration the host confirmed for it.
   * What the environment advertises follows this, whatever the host's own flag says.
   */
  const openNow = () => {
    const now = Ref.getUnsafe(authorization);
    const lease = liveLease(now, clock.currentTimeMillisUnsafe());
    return lease !== null && now.serving !== null && now.serving.generation === lease.generation;
  };
  let gatesRegistry = false;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (gatesRegistry) setExtensionAvailabilityGate(() => false);
    }),
  );
  // Whenever the gate shuts, and as it opens (`openGate`), sockets are told (`host.announce`), so a
  // client that connected meanwhile reconnects and reads the capabilities as they are now.
  const signal = (shut: Deferred.Deferred<void> | undefined) =>
    shut === undefined
      ? Effect.void
      : Deferred.succeed(shut, undefined).pipe(Effect.andThen(host.announce));
  /** Stops serving without touching the lease: what began while it served is stopped. */
  const stopServing = Effect.uninterruptible(
    Ref.modify(
      authorization,
      (now) => [now.serving?.shut, { ...now, serving: null }] as const,
    ).pipe(Effect.flatMap(signal)),
  );

  // The host: what it last confirmed (its registration off, or on, and for which lease
  // generation); "unknown" while a switch failed, was cut short or is unanswered. Nothing reopens
  // until it has confirmed the last registration off.
  const hostState = yield* Ref.make<"off" | "on" | "unknown">("off");
  let hostGeneration = 0;
  // `switches` as it was when the host last confirmed a registration on.
  let confirmedSwitches = 0;
  // A late switch end, to put right at the next tick.
  let recoverSoon = false;
  // Each switch has its own number. One that ends after a later one began (it ran past its
  // deadline and was retired) may have changed the host after that one's answer: it stops Work
  // serving, leaves the host unconfirmed and moves `switches` on, voiding any answer or gate
  // opening that was pending as it ended; the next tick asks the host again.
  let switchId = 0;
  const endedLate = (available: boolean) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        recoverSoon = true;
        yield* Ref.set(hostState, "unknown");
        const shut = yield* Ref.modify(
          authorization,
          (now) =>
            [now.serving?.shut, { ...now, serving: null, switches: now.switches + 1 }] as const,
        );
        yield* signal(shut);
        yield* Effect.logWarning(
          "an earlier switch of the add-on host ended late; it stays off until asked again",
          { available },
        );
      }),
    );

  /**
   * The host's answer to a switch within the deadline; None when it gave none in time, or a late
   * switch end came while it waited. A switch past its deadline is interrupted and retired; the
   * next one goes ahead once the host answers. While `MAX_RETIRED_SWITCHES` retired ones are still
   * running, none is started: the host is hung, and the add-on stays off until one of them ends.
   */
  const retiredSwitches = new Set<Fiber.Fiber<unknown, unknown>>();
  const askHost = Effect.fn("AddonLoader.askHost")(function* (available: boolean) {
    if (retiredSwitches.size >= MAX_RETIRED_SWITCHES) {
      yield* Effect.logWarning(
        "the add-on host has not ended its earlier switches; not asking it",
        {
          pending: retiredSwitches.size,
        },
      );
      return Option.none<Exit.Exit<boolean>>();
    }
    const id = ++switchId;
    const switchesBefore = (yield* Ref.get(authorization)).switches;
    const fiber = yield* supervise(
      host
        .setAvailable(available)
        .pipe(Effect.onExit(() => (id === switchId ? Effect.void : endedLate(available)))),
    );
    const answer = yield* Fiber.await(fiber).pipe(Effect.timeoutOption(switchDeadline));
    if (Option.isNone(answer)) {
      if (id === switchId) switchId += 1;
      fiber.interruptUnsafe();
      if (fiber.pollUnsafe() === undefined) {
        retiredSwitches.add(fiber);
        fiber.addObserver(() => retiredSwitches.delete(fiber));
      }
    }
    if ((yield* Ref.get(authorization)).switches !== switchesBefore) {
      return Option.none<Exit.Exit<boolean>>();
    }
    return answer;
  });
  const unconfirmed = (answer: Option.Option<Exit.Exit<boolean>>) =>
    Option.match(answer, {
      onNone: () => "no answer in time",
      onSome: (exit) =>
        Exit.isSuccess(exit) ? `answered ${String(exit.value)}` : Cause.pretty(exit.cause),
    });

  /**
   * Makes the host and gate match the lease, one at a time, every wait bounded. No lease: stop
   * serving, then the host drops its registration. A lease: the host is confirmed off unless its
   * registration is this generation's, then registers afresh; the gate opens last (`openGate`).
   */
  const switchLock = yield* Semaphore.make(1);
  let detachPending = false;
  const reconcile: Effect.Effect<void> = switchLock.withPermit(
    Effect.gen(function* () {
      detachPending = false;
      recoverSoon = false;
      const installed = Option.isSome(yield* Ref.get(running));
      const { lease } = yield* current;
      if (lease === null || !installed) {
        yield* stopServing;
        if (!installed || (yield* Ref.get(hostState)) === "off") return;
        yield* Ref.set(hostState, "unknown");
        const answer = yield* askHost(false);
        if (Option.isSome(answer) && Exit.isSuccess(answer.value) && !answer.value.value) {
          return yield* Ref.set(hostState, "off");
        }
        return yield* Effect.logError("the add-on host did not confirm it off; it stays off", {
          answer: unconfirmed(answer),
        });
      }
      const state = yield* Ref.get(hostState);
      if (state === "on" && hostGeneration === lease.generation) {
        if (!(yield* isOpen)) yield* openGate(lease, confirmedSwitches);
        return;
      }
      yield* stopServing;
      if (state !== "off") {
        yield* Ref.set(hostState, "unknown");
        const answer = yield* askHost(false);
        if (!(Option.isSome(answer) && Exit.isSuccess(answer.value) && !answer.value.value)) {
          return yield* Effect.logError(
            "the add-on's last registration is not confirmed off; it stays off",
            { answer: unconfirmed(answer) },
          );
        }
        yield* Ref.set(hostState, "off");
      }
      const switches = (yield* Ref.get(authorization)).switches;
      registeringFor = lease.generation;
      yield* Ref.set(hostState, "unknown");
      const answer = yield* askHost(true);
      if (Option.isSome(answer) && Exit.isSuccess(answer.value)) {
        yield* Ref.set(hostState, answer.value.value ? "on" : "off");
        if (answer.value.value) {
          hostGeneration = lease.generation;
          confirmedSwitches = switches;
          yield* openGate(lease, switches);
        }
        return;
      }
      yield* Effect.logError("the add-on host did not switch it on; it stays off", {
        answer: unconfirmed(answer),
      });
    }),
  );
  /** Runs `reconcile` on a fiber of its own, apart from any check or cache work. */
  const detachSoon = Effect.suspend(() => {
    if (detachPending) return Effect.void;
    detachPending = true;
    return supervise(
      reconcile.pipe(
        recoverUnlessInterrupted((cause) =>
          Effect.logError("the add-on host could not be switched", { cause }),
        ),
      ),
    ).pipe(Effect.asVoid);
  });

  /**
   * Ends the lease, and with it Work serving and every registration's context, in one step. With
   * `detach`, the host is then asked to drop its registration on a fiber of its own.
   */
  const revoke = (reason: string, detach = true) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const { had, shut } = yield* Ref.modify(authorization, (now) => {
          const had = now.lease !== null || now.serving !== null;
          return [
            { had, shut: now.serving?.shut },
            had ? { ...now, lease: null, serving: null, epoch: now.epoch + 1 } : now,
          ] as const;
        });
        yield* signal(shut);
        if (had) yield* Effect.logInfo("the add-on's authorization ended; it is off", { reason });
      }),
    ).pipe(Effect.andThen(detach ? detachSoon : Effect.void));

  /**
   * Reads the binding (`readBinding`) and acts on it, wherever it is read: no answer in time revokes
   * the lease, and so does another account than the lease's. Every read of the binding goes
   * through here.
   */
  const observeBinding = Effect.gen(function* () {
    const bound = yield* readBinding;
    if (Option.isNone(bound)) {
      nextDecisionAt = Math.min(nextDecisionAt, (yield* Clock.currentTimeMillis) + retryEvery);
      yield* revoke("the binding could not be read in time");
      return bound;
    }
    const { lease } = yield* current;
    if (lease !== null && !sameAccount(bound.value.account, Option.some(lease.account))) {
      rebound = true;
      yield* revoke("another account is bound");
    }
    return bound;
  });

  /**
   * A lease for `account`: renewed if one for it still holds, else a fresh generation. It ends by
   * `bindingExpiresAt`, when the binding that authorizes it runs out. Null, and nothing changed,
   * when `KevBinding` told of a write of the binding since `writes` was counted (when the check that
   * asked began): that answer may be for a binding that is no longer the one.
   */
  const grant = Effect.fn("AddonLoader.grant")(function* (
    account: string,
    writes: number,
    bindingExpiresAt: number | null | undefined,
  ) {
    const at = yield* Clock.currentTimeMillis;
    const expiresAt = Math.min(at + leaseTtl, bindingExpiresAt ?? Number.POSITIVE_INFINITY);
    const granted = yield* Ref.modify(authorization, (now) => {
      if (bindingWrites !== writes) return [null, now] as const;
      const live = liveLease(now, at);
      if (live !== null && live.account === account) {
        const renewed: Lease = { ...live, expiresAt };
        return [
          { lease: renewed, shut: undefined },
          { ...now, lease: renewed },
        ] as const;
      }
      const fresh: Lease = { account, generation: now.epoch + 1, expiresAt };
      return [
        { lease: fresh, shut: now.serving?.shut },
        { ...now, lease: fresh, serving: null, epoch: fresh.generation },
      ] as const;
    });
    if (granted === null) return null;
    const { lease, shut } = granted;
    yield* signal(shut);
    yield* endsAt(lease, at);
    return lease;
  });

  // A lease runs out on its own: the gate compares the clock at every call, and this tells the host.
  const endsAt = (lease: Lease, at: number) =>
    supervise(
      Effect.sleep(Duration.millis(Math.max(0, lease.expiresAt - at))).pipe(
        Effect.andThen(Ref.get(authorization)),
        Effect.flatMap((now) =>
          now.lease?.generation === lease.generation && now.lease.expiresAt === lease.expiresAt
            ? revoke("the lease ran out without a fresh decision")
            : Effect.void,
        ),
      ),
    );

  /** Ends `lease` by `expiresAt` if it would outlast it. */
  const shorten = Effect.fn("AddonLoader.shorten")(function* (lease: Lease, expiresAt: number) {
    const at = yield* Clock.currentTimeMillis;
    const shortened = yield* Ref.modify(authorization, (now) => {
      if (now.lease?.generation !== lease.generation || now.lease.expiresAt <= expiresAt) {
        return [null, now] as const;
      }
      const next: Lease = { ...now.lease, expiresAt };
      return [next, { ...now, lease: next }] as const;
    });
    if (shortened !== null) yield* endsAt(shortened, at);
  });

  /**
   * Opens the gate for `lease`, in one step that checks the lease is still that generation, for
   * that account, not run out, and that no late switch end came since `switches` was read (when
   * the host was asked): any change meanwhile voids the opening. The binding is read just before,
   * within its deadline; another account, or no answer, revokes. Whether it opened.
   */
  const openGate = Effect.fn("AddonLoader.openGate")(function* (lease: Lease, switches: number) {
    const bound = yield* observeBinding;
    if (Option.isNone(bound)) return false;
    if (!sameAccount(bound.value.account, Option.some(lease.account))) {
      yield* revoke("another account is bound");
      return false;
    }
    const at = yield* Clock.currentTimeMillis;
    const shut = yield* Deferred.make<void>();
    const opened = yield* Ref.modify(
      authorization,
      (now): readonly [false | "already" | "opened", Authorization] => {
        const live = liveLease(now, at);
        if (
          live === null ||
          live.generation !== lease.generation ||
          live.account !== lease.account ||
          now.switches !== switches
        ) {
          return [false, now] as const;
        }
        if (now.serving?.generation === lease.generation) return ["already", now] as const;
        return ["opened", { ...now, serving: { generation: lease.generation, shut } }] as const;
      },
    );
    if (opened === false) {
      yield* Effect.logInfo("the authorization or the host changed as it switched; it stays off");
      return false;
    }
    // A socket that connected while the host registered the add-on saw it off: tell it.
    if (opened === "opened") yield* host.announce;
    return true;
  });

  // ── Supply: the cache and the download ──────────────────────────────────────────────────────
  // They make the add-on available to run, never keep it on: a stall here only delays it.
  const services = yield* Effect.context<
    | WorkUpdateToken.WorkUpdateToken
    | HttpClient.HttpClient
    | FileSystem.FileSystem
    | Path.Path
    | ServerExtensionHost.ServerExtensionHost
  >();
  const root = path.join(config.stateDir, "addons", expected.id);
  // One decision at a time.
  const checkLock = yield* Semaphore.make(1);
  // The cache's own lock: a refusal moves the cache aside under it, so a removal that outlived
  // the check that started it never meets a fresh download. A stalled disk can hold it for good,
  // so it is waited for at most `cacheLockDeadline` (see `withCacheLock`).
  const cacheLock = yield* Semaphore.make(1);
  // Node cannot stop a filesystem call it began: interrupted, Effect's call ends at once while
  // Node's goes on. Under the cache's lock, the calls that change the cache run uninterruptibly,
  // so a holder cut short keeps the lock until Node's call has settled; the caller's wait is
  // bounded apart (`within`), never by stopping the holder.
  const realFs = Context.get(services, FileSystem.FileSystem);
  const settledFs: FileSystem.FileSystem = {
    ...realFs,
    rename: (from, to) => Effect.uninterruptible(realFs.rename(from, to)),
    remove: (file, removeOptions) => Effect.uninterruptible(realFs.remove(file, removeOptions)),
    writeFile: (file, data, writeOptions) =>
      Effect.uninterruptible(realFs.writeFile(file, data, writeOptions)),
    makeDirectory: (dir, makeOptions) =>
      Effect.uninterruptible(realFs.makeDirectory(dir, makeOptions)),
  };
  const withCacheLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Taken on a fiber of its own, so giving up never leaves a permit taken at that moment.
        // Started at once: a free lock is taken before any deadline can pass.
        const taking = yield* restore(
          Effect.forkDetach(cacheLock.take(1), { startImmediately: true }),
        );
        const taken = yield* restore(
          Fiber.await(taking).pipe(Effect.timeoutOption(cacheLockDeadline)),
        ).pipe(Effect.exit);
        if (
          Exit.isSuccess(taken) &&
          Option.isSome(taken.value) &&
          Exit.isSuccess(taken.value.value)
        ) {
          return yield* restore(
            Effect.provideService(effect, FileSystem.FileSystem, settledFs),
          ).pipe(Effect.ensuring(cacheLock.release(1)));
        }
        taking.interruptUnsafe();
        yield* Effect.forkDetach(
          Fiber.await(taking).pipe(
            Effect.flatMap((exit) => (Exit.isSuccess(exit) ? cacheLock.release(1) : Effect.void)),
          ),
        );
        if (Exit.isFailure(taken)) return yield* Effect.failCause(taken.cause);
        return yield* cacheError("the add-on cache is still held by a stalled operation");
      }),
    );

  // What refusals still owe moving aside: everything (a refusal not yet carried out), and each
  // name an attempt could not move. Kept per entry until moved, whatever is granted since; only
  // the app version a live lease granted again (and the state file's account) is left out.
  let owed: { readonly all: boolean; readonly entries: ReadonlySet<string> } = {
    all: false,
    entries: new Set(),
  };
  let oweRound = 0;
  const oweAll = Effect.sync(() => {
    owed = { all: true, entries: owed.entries };
    oweRound += 1;
  });
  /**
   * A refusal's step under the cache's lock: what is owed moved aside (see
   * `quarantineAddonCache`), on its own fiber, stopped at `cacheCleanupDeadline` and never waited
   * on past it. Cancelling the check stops neither the step nor its deadline.
   */
  const quarantine = Effect.gen(function* () {
    if (!owed.all && owed.entries.size === 0) return;
    const round = oweRound;
    const { lease } = yield* current;
    const scope: QuarantineScope = {
      entries: owed.all ? "all" : owed.entries,
      ...(lease === null ? {} : { keep: expected.truhubVersion }),
      clearAccount: lease === null,
    };
    const exit = yield* detachedWithin(
      withCacheLock(quarantineAddonCache(root, scope)).pipe(Effect.provideContext(services)),
      cacheCleanupDeadline,
    );
    if (Option.isSome(exit) && Exit.isSuccess(exit.value)) {
      const failed = exit.value.value;
      owed =
        round === oweRound
          ? { all: false, entries: new Set(failed) }
          : { all: true, entries: new Set([...owed.entries, ...failed]) };
      if (failed.length === 0) return;
      return yield* Effect.logError("part of the refused cache could not be moved aside; owed", {
        entries: failed,
      });
    }
    yield* Effect.logError("the add-on's cache could not be moved aside; it stays off", {
      cause: Option.match(exit, {
        onNone: () => "ran out of time",
        onSome: (ended) => (Exit.isFailure(ended) ? Cause.pretty(ended.cause) : ""),
      }),
    });
  });

  /**
   * Deletes what refusals moved aside, at every check until none is left, whatever was granted
   * since: a deletion that keeps failing is never forgotten. One at a time, on its own fiber with
   * `cacheCleanupDeadline`; a check while one still runs leaves it to finish.
   */
  let purging = false;
  const purge = Effect.gen(function* () {
    if (purging) return;
    purging = true;
    const exit = yield* detachedWithin(
      purgeRevoked(root).pipe(
        Effect.provideContext(services),
        Effect.ensuring(Effect.sync(() => (purging = false))),
      ),
      cacheCleanupDeadline,
    );
    if (Option.isSome(exit) && Exit.isSuccess(exit.value)) return;
    yield* Effect.logError("what a refusal moved aside could not be deleted; tried again later", {
      cause: Option.match(exit, {
        onNone: () => "ran out of time",
        onSome: (ended) => (Exit.isFailure(ended) ? Cause.pretty(ended.cause) : ""),
      }),
    });
  });

  /** A refusal: the lease ends at once; the host and the cache follow, side by side. */
  const refuse = (reason: string) =>
    Effect.uninterruptible(revoke(reason, false).pipe(Effect.andThen(oweAll))).pipe(
      Effect.andThen(
        Effect.all([reconcile, quarantine.pipe(Effect.andThen(purge))], {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    );

  /**
   * TruSphere's decision for `account`, bounded by `decisionDeadline`. The feed token, and any token
   * asked for again later, is signed only as `account` (`SignedHttpClient.SigningAccount`): with
   * anyone else bound by then, the credential signs nothing and the answer is "unbound".
   */
  const decide = Effect.fn("AddonLoader.decide")(function* (account: string) {
    const ended = yield* within(
      liveChannel(expected.truhubVersion).pipe(
        Effect.flatMap((fetch) =>
          fetch(ADDON_MANIFEST_FILE).pipe(
            Effect.map((manifest): Decision => ({
              _tag: "Granted",
              fetch,
              manifest: Option.some(manifest),
            })),
            // Nothing published for this version is no refusal: the grant stands, and the cache
            // may supply it.
            Effect.catchIf(
              (failure) => failure.kind === "not-published",
              () => Effect.succeed<Decision>({ _tag: "Granted", fetch, manifest: Option.none() }),
            ),
          ),
        ),
        Effect.catch((failure) =>
          Effect.succeed<Decision>(
            failure.kind === "denied"
              ? { _tag: "Denied", detail: failure.detail }
              : failure.kind === "unbound"
                ? { _tag: "Unbound" }
                : { _tag: "Offline", detail: failure.detail },
          ),
        ),
        Effect.provideContext(services),
        Effect.provideService(SignedHttpClient.SigningAccount, account),
      ),
      decisionDeadline,
    );
    if (Option.isNone(ended)) return { _tag: "NoAnswer" } as Decision;
    if (Exit.isFailure(ended.value))
      return { _tag: "Broken", cause: ended.value.cause } as Decision;
    return ended.value.value;
  });

  /**
   * Makes the add-on available for `account`'s live lease: the channel's copy through the
   * decision's grant (cached for next time), else the cache's. Bounded by `resolveDeadline` on a
   * fiber of its own, one at a time: a supply still stalled leaves the next to wait its turn.
   * Installs it the first time. Never turns anything on itself: `reconcile` does, from the lease.
   */
  let supplying = false;
  /**
   * The first install, one at a time. One given up on that the host still completes is not
   * trusted: recorded, the host's state unknown, `reconcile` asks it off, then on. The host's
   * `installedLater` says it installed: the interrupted install's own fiber ends interrupted.
   */
  interface InstallAttempt {
    abandoned: boolean;
    installed: boolean;
    readonly record: Effect.Effect<void>;
  }
  let installing = false;
  let installAttempt: InstallAttempt | null = null;
  const lateInstall = (attempt: InstallAttempt) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (installAttempt !== attempt) return;
        installAttempt = null;
        yield* attempt.record;
        yield* Ref.set(hostState, "unknown");
        recoverSoon = true;
        yield* Effect.logWarning(
          "the add-on's first install ended after its deadline; asking again",
        );
        yield* detachSoon;
      }),
    );
  let watchingInstall = false;
  const watchInstalls = Effect.suspend(() => {
    if (watchingInstall) return Effect.void;
    watchingInstall = true;
    return supervise(
      host.installedLater.pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const attempt = installAttempt;
            if (attempt === null) return Effect.void;
            attempt.installed = true;
            return attempt.abandoned ? lateInstall(attempt) : Effect.void;
          }),
        ),
      ),
    ).pipe(Effect.asVoid);
  });
  const supply = Effect.fn("AddonLoader.supply")(function* (
    account: string,
    decision: Extract<Decision, { readonly _tag: "Granted" | "Offline" }>,
  ) {
    const { lease } = yield* current;
    if (lease === null || lease.account !== account) return;
    // An outage only matters to an add-on not yet running, which the cache may then supply.
    if (decision._tag === "Offline" && Option.isSome(yield* Ref.get(running))) return;
    if (supplying) {
      return yield* Effect.logInfo("the add-on is still being supplied; not again meanwhile");
    }
    supplying = true;
    const channel =
      decision._tag === "Granted"
        ? Effect.succeed<AddonFetch>((file) =>
            file === ADDON_MANIFEST_FILE && Option.isSome(decision.manifest)
              ? Effect.succeed(decision.manifest.value)
              : decision.fetch(file),
          )
        : Effect.fail(new AddonFetchFailure({ kind: "offline", detail: decision.detail }));
    const resolved = yield* within(
      withCacheLock(
        resolveAddon({
          expected,
          root,
          account: Option.some(account),
          channel,
          // An answer is for the binding it was asked with; a change meanwhile voids it.
          stillBound: Effect.map(
            observeBinding,
            (now) => Option.isSome(now) && sameAccount(now.value.account, Option.some(account)),
          ),
        }),
      ).pipe(
        Effect.provideContext(services),
        Effect.ensuring(
          Effect.sync(() => {
            supplying = false;
          }),
        ),
      ),
      resolveDeadline,
    );
    // A supply that fails or runs out of time ends the check: nothing more changes until the next.
    if (Option.isNone(resolved)) return yield* cacheError("supplying the add-on ran out of time");
    if (Exit.isFailure(resolved.value)) return yield* Effect.failCause(resolved.value.cause);
    const resolution = resolved.value.value;
    switch (resolution._tag) {
      case "Denied":
        return yield* refuse("TruSphere refused a file of the add-on");
      case "Unbound":
        return yield* revoke("TruSphere does not know this server's account");
      case "None":
        return;
      case "Loaded":
        break;
    }
    const { addon, source } = resolution;
    const installed = yield* Ref.get(running);
    if (Option.isSome(installed)) {
      if (installed.value.manifestSha256 !== addon.manifestSha256) {
        yield* Effect.logInfo("a newer add-on is cached; it runs from the next start", {
          addonVersion: addon.manifest.addonVersion,
        });
      }
      return;
    }
    // The first install, for the lease that holds now; the gate opens only in `reconcile`.
    const now = (yield* current).lease;
    if (now === null || now.account !== account) return;
    if (installing) {
      return yield* Effect.logInfo("the add-on's first install is still under way");
    }
    const switches = (yield* Ref.get(authorization)).switches;
    registeringFor = now.generation;
    if (!gatesRegistry) {
      gatesRegistry = true;
      setExtensionAvailabilityGate(openNow);
    }
    const file = (name: string) => addon.files.get(name) ?? new Uint8Array();
    const record = Ref.set(
      running,
      Option.some({
        manifest: addon.manifest,
        source,
        manifestSha256: addon.manifestSha256,
        webFiles: {
          [ADDON_MANIFEST_FILE]: addon.manifestBytes,
          [ADDON_SIGNATURE_FILE]: addon.signature,
          "web.js": file("web.js"),
          "web.css": file("web.css"),
        },
      }),
    );
    // The install runs on a fiber of its own and is waited for only `installDeadline`: a
    // registration stuck on a write nothing can cut short holds neither this check nor shutdown.
    const attempt: InstallAttempt = { abandoned: false, installed: false, record };
    installAttempt = attempt;
    yield* watchInstalls;
    installing = true;
    const ended = yield* within(
      activateAddon(addon, gate).pipe(
        Effect.provideContext(services),
        Effect.ensuring(
          Effect.sync(() => {
            installing = false;
          }),
        ),
      ),
      installDeadline,
    );
    if (Option.isNone(ended) || Exit.isFailure(ended.value) || !ended.value.value) {
      attempt.abandoned = true;
      // The host may have installed it as the wait ended.
      if (attempt.installed) return yield* lateInstall(attempt);
      if (Option.isSome(ended) && Exit.isFailure(ended.value)) {
        return yield* Effect.failCause(ended.value.cause);
      }
      if (Option.isSome(ended)) return;
      return yield* Effect.logError("the add-on's first install did not end in time; it stays off");
    }
    installAttempt = null;
    yield* Ref.set(hostState, "on");
    hostGeneration = now.generation;
    confirmedSwitches = switches;
    yield* record;
    yield* Effect.logInfo("the add-on is installed", {
      extension: addon.manifest.id,
      addonVersion: addon.manifest.addonVersion,
      source,
    });
  });

  // ── Checks ──────────────────────────────────────────────────────────────────────────────────

  /**
   * One check: the binding and TruSphere's decision (no cache lock, each with a deadline) set the
   * lease; owed cache cleanup runs; then supply, then `reconcile` makes the host and gate match.
   */
  const check = Effect.gen(function* () {
    if (isBuildExtension()) return;
    if (expected.publicKey === "") {
      yield* Effect.logDebug("this build has no add-on key; it runs without an add-on");
      return;
    }
    const decided = yield* checkLock.withPermit(
      Effect.gen(function* () {
        // Another person, none, or no answer: off before asking again (`observeBinding`), so
        // nothing runs for the wrong person. This check is the one a change asks for.
        // Counted before the binding is read: a write told of after this voids the answer.
        const writes = bindingWrites;
        const bound = yield* observeBinding;
        rebound = false;
        const at = yield* Clock.currentTimeMillis;
        if (Option.isNone(bound)) {
          nextDecisionAt = at + retryEvery;
          return null;
        }
        const account = bound.value.account;
        const generation = bound.value.generation;
        checkedFor = account;
        // A switch the host never confirmed is asked again first.
        if ((yield* Ref.get(hostState)) === "unknown") yield* reconcile;
        yield* quarantine;
        yield* purge;
        if (Option.isNone(account)) {
          nextDecisionAt = at + millis(RECHECK_EVERY);
          yield* Effect.logInfo("no add-on: this server is not bound to a TruSphere account");
          yield* revoke("no account is bound");
          return null;
        }
        const decision = yield* decide(account.value);
        // A write told of while it was asked keeps a check due, whatever the answer was.
        const due = (later: number) => (bindingWrites === writes ? later : at);
        switch (decision._tag) {
          case "Granted": {
            // An answer is for the binding it was asked with: any write of it meanwhile (its
            // generation moved on) voids the answer, even one that bound the same account again.
            const still = yield* observeBinding;
            rebound = false;
            if (!(Option.isSome(still) && sameAccount(still.value.account, account))) {
              nextDecisionAt = Option.isNone(still) ? at + retryEvery : at;
              yield* revoke("the binding changed while TruSphere was asked");
              return null;
            }
            // The same account, written again meanwhile: no grant from this answer. A lease that
            // holds for it stays (a write for anyone else revoked it as it was told); the next
            // tick asks again.
            const granted =
              still.value.generation === generation
                ? yield* grant(account.value, writes, still.value.expiresAt)
                : null;
            if (granted === null) {
              nextDecisionAt = at;
              yield* Effect.logInfo(
                "the binding was written while TruSphere was asked; asking again",
              );
              return null;
            }
            // A lease that ends with its binding is asked for again as it ends.
            nextDecisionAt = Math.min(at + renewEvery, granted.expiresAt);
            return { account: account.value, decision };
          }
          case "Denied":
            nextDecisionAt = due(at + millis(RECHECK_EVERY));
            yield* Effect.logInfo("no add-on: this person has no access to it", {
              detail: decision.detail,
            });
            yield* refuse("TruSphere refused access");
            return "settled" as const;
          case "Unbound":
            nextDecisionAt = due(at + millis(RECHECK_EVERY));
            yield* revoke("TruSphere does not know this server's account");
            return null;
          case "Offline":
            // No renewal: a lease that holds runs out unless a later check gets a decision.
            nextDecisionAt = due(at + retryEvery);
            yield* Effect.logInfo("TruSphere could not be asked; the lease is not renewed", {
              detail: decision.detail,
            });
            return { account: account.value, decision };
          case "NoAnswer":
            nextDecisionAt = due(at + retryEvery);
            yield* revoke("TruSphere gave no answer in time");
            return null;
          case "Broken":
            nextDecisionAt = due(at + retryEvery);
            yield* revoke("asking TruSphere broke");
            return yield* Effect.failCause(decision.cause);
        }
      }),
    );
    if (decided === "settled") return;
    if (decided !== null) yield* supply(decided.account, decided.decision);
    yield* reconcile;
  }).pipe(
    Effect.provideContext(services),
    recoverUnlessInterrupted((cause) =>
      Effect.logError("the add-on could not be checked; nothing changed", { cause }),
    ),
  );

  // Startup tidying, on the same terms as a removal: a stalled disk never holds the first check.
  const first = checkLock
    .withPermit(
      within(
        withCacheLock(pruneCache(root)).pipe(
          Effect.andThen(purgeRevoked(root)),
          Effect.provideContext(services),
        ),
        cacheCleanupDeadline,
      ),
    )
    .pipe(Effect.andThen(check));
  const fiber = yield* Effect.forkScoped(first);

  // Each minute: a check when one is due, or the binding changed; else the host is put right
  // after a late switch end, asked off again while the lease is gone and it is not off, or asked
  // on again while a lease holds for an installed add-on that is not serving (a switch on that did
  // not take is retried here, not at the next decision).
  const tick = Effect.gen(function* () {
    const bound = yield* observeBinding;
    const at = yield* Clock.currentTimeMillis;
    const changed =
      rebound || (Option.isSome(bound) && !sameAccount(bound.value.account, checkedFor));
    if (changed || at >= nextDecisionAt) {
      rebound = false;
      return yield* check;
    }
    const { lease } = yield* current;
    const installed = Option.isSome(yield* Ref.get(running));
    if (
      recoverSoon ||
      (lease === null && (yield* Ref.get(hostState)) !== "off") ||
      (lease !== null && installed && !(yield* isOpen))
    ) {
      yield* reconcile;
    }
  });
  // Each runs on a child fiber, so whatever ends one (an interruption raised inside it included)
  // ends that check only; interrupting this loop, as shutdown does, stops it and the child.
  const supervisedTick = Effect.forkChild(tick).pipe(
    Effect.flatMap(Fiber.await),
    Effect.flatMap((exit) =>
      Exit.isFailure(exit)
        ? Effect.logWarning("an add-on check ended early; the checks go on", {
            cause: exit.cause,
          })
        : Effect.void,
    ),
  );
  yield* Fiber.await(fiber).pipe(
    Effect.andThen(supervisedTick.pipe(Effect.repeat(Schedule.spaced(BINDING_POLL)))),
    Effect.forkScoped,
  );

  // The binding is also watched apart from the checks, which a stalled host or disk can hold: a
  // binding that cannot be read in time, or names another account than the lease's, revokes at
  // the next poll whatever any check is doing. Only a check for the new account grants again.
  const watch = Effect.asVoid(observeBinding);
  yield* watch.pipe(Effect.repeat(Schedule.spaced(BINDING_POLL)), Effect.forkScoped);

  // And as it is written: a binding stored for another account, forgotten, or written with an
  // outcome not known (a write that failed partway, another TruSphere URL) revokes the lease before
  // the write returns, with no poll between. Every write voids an answer still being asked for.
  yield* binding.onAccountChange((next, expiresAt) =>
    Effect.gen(function* () {
      bindingWrites += 1;
      const { lease } = yield* current;
      if (lease === null) {
        // No lease: any write, even of the account last checked (a reconnect after a transient
        // "unbound"), asks again at the next tick instead of at the next decision, hours away.
        // `checkedFor` is cleared too, so no stale account can hold that check back.
        rebound = true;
        checkedFor = Option.none();
        return;
      }
      if (next === "unknown") {
        rebound = true;
        return yield* revoke("the binding was written and what it holds now is not known");
      }
      if (!sameAccount(next, Option.some(lease.account))) {
        rebound = true;
        return yield* revoke("another account was bound");
      }
      // The same account, renewed: the lease ends by the new binding's expiry now, and the next tick
      // grants again for the binding as it is.
      nextDecisionAt = 0;
      if (expiresAt !== null) yield* shorten(lease, expiresAt);
    }),
  );

  return AddonLoader.of({
    running: Effect.zipWith(Ref.get(running), isOpen, (installed, available) =>
      Option.map(installed, (addon) => ({ ...addon, available })),
    ),
    settled: Fiber.await(fiber).pipe(Effect.asVoid),
    recheck: check,
  });
});

/** The loader, started with the server, for this build's add-on. */
export const layer = Layer.effect(
  AddonLoader,
  makeLoader({
    id: ADDON_ID,
    truhubVersion: packageJson.version,
    apiVersion: EXTENSION_API_VERSION,
    publicKey: BUILD_ADDON_PUBLIC_KEY,
  }),
);

// ── The web route ───────────────────────────────────────────────────────────────────────────────

const NO_STORE = { "cache-control": "no-store" };
const CONTENT_TYPES: Readonly<Record<AddonWebFile, string>> = {
  [ADDON_MANIFEST_FILE]: "application/json",
  [ADDON_SIGNATURE_FILE]: "text/plain; charset=utf-8",
  "web.js": "text/javascript; charset=utf-8",
  "web.css": "text/css; charset=utf-8",
};
const isWebFile = (file: string): file is AddonWebFile =>
  (ADDON_WEB_FILES as ReadonlyArray<string>).includes(file);

/**
 * The add-on acts as the TruSphere person bound to this server, so only a session that could bind
 * that person itself gets its files: never a guest or a narrowed client.
 */
const REQUIRED_SCOPES = [AuthOrchestrationReadScope, AuthSettingsWriteScope] as const;

const serveWebFile = Effect.fn("AddonLoader.serveWebFile")(function* (
  loader: AddonLoader["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "unauthorized" },
      { status: 401, headers: NO_STORE },
    );
  }
  if (!REQUIRED_SCOPES.every((scope) => session.value.scopes.includes(scope))) {
    return HttpServerResponse.jsonUnsafe(
      { error: "scope_required" },
      { status: 403, headers: NO_STORE },
    );
  }
  const params = yield* HttpRouter.params;
  const file = String(params.file ?? "");
  const addon = yield* loader.running;
  if (
    Option.isNone(addon) ||
    !addon.value.available ||
    params.digest !== addon.value.manifestSha256 ||
    !isWebFile(file)
  ) {
    return HttpServerResponse.jsonUnsafe({ error: "no_addon" }, { status: 404, headers: NO_STORE });
  }
  // The bytes verified when the add-on was installed, never a re-read of the cache.
  return HttpServerResponse.uint8Array(addon.value.webFiles[file], {
    contentType: CONTENT_TYPES[file],
    headers: {
      ...NO_STORE,
      "x-content-type-options": "nosniff",
      "x-truhub-addon-version": addon.value.manifest.addonVersion,
    },
  });
});

/** Serves the running add-on's verified web files to this server's own signed-in owner clients. */
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const loader = yield* AddonLoader;
    return HttpRouter.add("GET", `${ADDON_WEB_ROUTE_PREFIX}:digest/:file`, serveWebFile(loader));
  }),
);
