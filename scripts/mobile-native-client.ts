import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export type NativePlatform = "ios" | "android";
const NativeClientRecord = Schema.Struct({ fingerprint: Schema.String, binary: Schema.String });
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(NativeClientRecord));
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(NativeClientRecord));
const encodeOutput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSimulators = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      devices: Schema.Record(
        Schema.String,
        Schema.Array(
          Schema.Struct({ udid: Schema.String, name: Schema.String, state: Schema.String }),
        ),
      ),
    }),
  ),
);
export type NativeClientRecord = typeof NativeClientRecord.Type;
export type NativeClientStatus = "compatible" | "missing" | "unknown" | "stale";
export class NativeClientError extends Schema.TaggedError<NativeClientError>()(
  "NativeClientError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export function clientStatus(
  fingerprint: string,
  binary: string | null,
  record: NativeClientRecord | null,
): NativeClientStatus {
  if (binary === null) return "missing";
  if (!record || record.binary !== binary) return "unknown";
  return record.fingerprint === fingerprint ? "compatible" : "stale";
}

export type ArtifactSource = "local" | "remote" | "build";

/** Keep native sources stable during ensure, as with a normal build; endpoint checks reject detected edits. */
export const ensureClient = Effect.fn("ensureClient")(function* <E, R, E2, R2>(operations: {
  fingerprint: Effect.Effect<string, E, R>;
  installedBinary: Effect.Effect<string | null, E, R>;
  readRecord: Effect.Effect<NativeClientRecord | null, E, R>;
  install: (fingerprint: string) => Effect.Effect<ArtifactSource, E, R>;
  saveRecord: (record: NativeClientRecord) => Effect.Effect<void, E2, R2>;
}) {
  const fingerprint = yield* operations.fingerprint;
  const status = clientStatus(
    fingerprint,
    yield* operations.installedBinary,
    yield* operations.readRecord,
  );
  if (status === "compatible") {
    return { status, installed: false, fingerprint };
  }
  const source = yield* operations.install(fingerprint);
  const binary = yield* operations.installedBinary;
  if (binary === null)
    return yield* new NativeClientError({
      message: "Install finished but the development client is not on the device.",
    });
  yield* operations.saveRecord({ fingerprint, binary });
  return { status: "compatible" as const, installed: true, source, fingerprint };
});

const digest = Effect.fn("nativeClient.digest")(function* (value: string | Uint8Array) {
  const crypto = yield* Digest.Digest;
  const bytes = yield* crypto.digest(
    Digest.sha256,
    typeof value === "string" ? new TextEncoder().encode(value) : value,
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
});

/** Hash fixed-size chunks to bound memory, including resources and symlink targets. */
export const hashBundle = Effect.fn("hashBundle")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: string[] = [];
  const visit = Effect.fn("mobile-native-client.visit")(function* (
    relative: string,
  ): Effect.fn.Return<void, FileSystemError, FileSystem.FileSystem | Digest.Digest> {
    const children = (yield* fs.readDirectoryEntries(path.join(root, relative))).toSorted((a, b) =>
      a.name.localeCompare(b.name, "en"),
    );
    for (const { name, type } of children) {
      const key = path.join(relative, name);
      const absolute = path.join(root, key);
      const kind = type === "Unknown" ? (yield* fs.lstat(absolute)).type : type;
      if (kind === "SymbolicLink") {
        const link = yield* fs.readLink(absolute);
        entries.push(`link:${key}:${link}`);
        continue;
      }
      if (kind === "Directory") {
        entries.push(`directory:${key}`);
        yield* visit(key);
      } else {
        const chunks = yield* fs.stream(absolute, { chunkSize: 65536 }).pipe(
          Stream.mapEffect((chunk) => digest(chunk)),
          Stream.runCollect,
        );
        entries.push(`file:${key}:${yield* digest(chunks.join("\n"))}`);
      }
    }
  });
  yield* visit("");
  return yield* digest(entries.map((entry) => `${entry.length}:${entry}`).join(""));
});
type FileSystemError = import("effect/PlatformError").PlatformError;

/** The two mobile clients differ in where they live, what they build, and how they find Metro. */
interface ClientApp {
  readonly name: "expo" | "nitro";
  readonly directory: string;
  readonly packageName: string;
  readonly bundleId: Record<NativePlatform, string>;
  readonly artifactNames: Record<NativePlatform, string>;
  /** Cache key segment; the fingerprint follows it. */
  readonly variant: string;
  readonly install: string;
  readonly next: string;
}
const clientApps = {
  expo: {
    name: "expo",
    directory: "apps/mobile",
    packageName: "@t3tools/mobile",
    bundleId: { ios: "com.t3tools.t3code.dev", android: "com.t3tools.t3code.dev" },
    artifactNames: { ios: "T3CodeDev.app", android: "app-debug.apk" },
    variant: "development",
    install: "vp run mobile:install",
    next: "start Metro with vp run dev:client",
  },
  nitro: {
    name: "nitro",
    directory: "apps/mobile-nitro",
    packageName: "@t3tools/mobile-nitro",
    bundleId: { ios: "com.t3tools.nitrotrial.dev", android: "com.t3tools.nitrotrial" },
    artifactNames: { ios: "ReactNitro.app", android: "app-debug.apk" },
    variant: "nitro-development",
    install: "vp run mobile:install --app nitro",
    next: "run vp run start in apps/mobile-nitro and launch the app with -NitroUIDevServerURL http://localhost:8081 (Android: --es NitroUIDevServerURL)",
  },
} as const satisfies Record<string, ClientApp>;
const ClientApp = Context.Reference<ClientApp>("nativeClient/App", {
  defaultValue: () => clientApps.expo,
});

const roots = Effect.gen(function* () {
  const path = yield* Path.Path;
  const repo = yield* path.fromFileUrl(new URL("../", import.meta.url));
  return { repo, app: path.join(repo, (yield* ClientApp).directory) };
});
/** The savings dashboard groups by task, so each app's clients report under their own name. */
const telemetryTask = (app: ClientApp, platform: NativePlatform, abi: string | null) =>
  `native-client:${app.name === "expo" ? "" : `${app.name}-`}${abi ? `android-${abi}` : platform}`;
const clientKey = (app: ClientApp, platform: NativePlatform, abi: string | null, hash: string) =>
  `${platform}/${app.variant}${abi ? `-${abi}` : ""}/${hash}`;
const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (a, b) => a + b,
    ),
  );
/** Gradle needs the SDK location; fall back to Android Studio's default install like the device host does. */
export const androidSdk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const home = environment.HOME ?? environment.USERPROFILE ?? "";
  const candidates = [
    environment.ANDROID_HOME?.trim(),
    environment.ANDROID_SDK_ROOT?.trim(),
    path.join(home, "Library", "Android", "sdk"),
    path.join(home, "Android", "Sdk"),
    path.join(environment.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Android", "Sdk"),
  ];
  for (const sdk of candidates) {
    if (!sdk) continue;
    const platformTools = path.join(sdk, "platform-tools");
    if (yield* fs.exists(platformTools).pipe(Effect.orElseSucceed(() => false))) return sdk;
  }
  return undefined;
});

export const resolveAdb = Effect.gen(function* () {
  if (yield* isCommandAvailable("adb")) return "adb";
  const path = yield* Path.Path;
  const executable = (yield* HostProcess.Platform) === "win32" ? "adb.exe" : "adb";
  const sdk = yield* androidSdk;
  if (sdk) {
    const candidate = path.join(sdk, "platform-tools", executable);
    if (yield* isCommandAvailable(candidate)) return candidate;
  }
  return yield* new NativeClientError({
    message:
      "adb was not found on PATH, in ANDROID_HOME/ANDROID_SDK_ROOT, or in Android Studio's default SDK location. Install Android SDK platform-tools.",
  });
});

/** Build tool output goes to this file instead of the caller's terminal; null streams it. */
const BuildLog = Context.Reference<string | null>("nativeClient/BuildLog", {
  defaultValue: () => null,
});

const command = Effect.fn("nativeClient.command")(function* (
  program: string,
  args: string[],
  inherit = false,
  cwd?: string,
  withoutEnvironment: ReadonlyArray<string> = [],
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = Object.fromEntries(
    Object.entries(yield* HostProcess.Environment).filter(
      ([name]) => !withoutEnvironment.includes(name),
    ),
  );
  const log = inherit ? yield* BuildLog : null;
  const spawn = yield* resolveSpawnCommand(program === "adb" ? yield* resolveAdb : program, args);
  const sdk = yield* androidSdk;
  const child = yield* spawner.spawn(
    ChildProcess.make(spawn.command, spawn.args, {
      shell: spawn.shell,
      cwd: cwd ?? (yield* roots).app,
      env: {
        ...environment,
        ...(sdk ? { ANDROID_HOME: sdk } : {}),
        APP_VARIANT: "development",
        MOBILE_VERSION_POLICY: "appVersion",
        T3CODE_IOS_PERSONAL_TEAM: "0",
        CI: "1",
        EXPO_NO_GIT_STATUS: "1",
        // macOS tar otherwise adds AppleDouble entries that change the extracted bundle.
        COPYFILE_DISABLE: "1",
      },
      stdin: "ignore",
      stdout: inherit && !log ? "inherit" : "pipe",
      stderr: inherit && !log ? "inherit" : "pipe",
    }),
  );
  if (log) {
    const fs = yield* FileSystem.FileSystem;
    const append = <E>(stream: Stream.Stream<Uint8Array, E>) =>
      stream.pipe(Stream.run(fs.sink(log, { flag: "a" })));
    const [, , code] = yield* Effect.all(
      [append(child.stdout), append(child.stderr), child.exitCode],
      { concurrency: "unbounded" },
    );
    if (code === 0) return "";
    const tail = (yield* fs.readFileString(log)).trimEnd().split("\n").slice(-40).join("\n");
    return yield* new NativeClientError({
      message: `${program} ${args[0]} failed (${code}). Last lines:\n${tail}\nFull log: ${log}`,
    });
  }
  const [stdout, stderr, code] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (code !== 0)
    return yield* new NativeClientError({
      message: `${program} ${args[0]} failed (${code}): ${stderr || "see build output"}`,
    });
  return stdout.trim();
}, Effect.scoped);

const fingerprint = Effect.fn("nativeClient.fingerprint")(function* (platform: NativePlatform) {
  if ((yield* ClientApp).name === "nitro") {
    const hash = yield* command(yield* HostProcess.ExecutablePath, [
      "scripts/native-fingerprint.ts",
      platform,
    ]);
    if (!/^[a-f0-9]{64}$/.test(hash))
      return yield* new NativeClientError({
        message: "Nitro did not return a native fingerprint.",
      });
    return hash;
  }
  const output = yield* command(yield* HostProcess.ExecutablePath, [
    "--eval",
    // Same hash on every machine: generated native projects and the config's `extra` (env-specific
    // values a dev client reads from Metro) stay out, so a Mac and a Linux VM share builds.
    `const f = require('expo/fingerprint'); f.createFingerprintAsync(process.cwd(), { platforms: [process.argv[1]], silent: true, ignorePaths: ['android/**', 'ios/**'], sourceSkips: f.DEFAULT_SOURCE_SKIPS | f.SourceSkips.ExpoConfigExtraSection }).then(fp => console.log('T3_NATIVE_FINGERPRINT=' + fp.hash)).catch(e => { console.error(e); process.exitCode = 1; });`,
    platform,
  ]);
  const hash = output
    .split("\n")
    .find((line) => line.startsWith("T3_NATIVE_FINGERPRINT="))
    ?.split("=")[1];
  if (!hash || !/^[a-f0-9]{40,64}$/.test(hash))
    return yield* new NativeClientError({ message: "Expo did not return a native fingerprint." });
  return hash;
});

const runtimeName = (runtime: string) =>
  runtime
    .replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, "")
    .replace(/-(\d+)-(\d+)$/, " $1.$2");

/** Validate the named device, or pick the only booted one; otherwise list exact commands to choose from. */
const resolveDevice = Effect.fn("nativeClient.resolveDevice")(function* (
  platform: NativePlatform,
  requested: string | undefined,
) {
  const hint = (yield* ClientApp).install;
  const choose = (candidates: ReadonlyArray<{ id: string; label: string }>, problem: string) =>
    new NativeClientError({
      message: [
        problem,
        ...candidates.map(({ id, label }) => `  ${hint} ${platform} ${id}   # ${label}`),
      ].join("\n"),
    });
  if (platform === "ios") {
    if ((yield* HostProcess.Platform) !== "darwin")
      return yield* new NativeClientError({
        message: "Run iOS installs on the Mac that hosts the simulator.",
      });
    // The shared iOS client is an arm64 simulator build; Intel simulators cannot run it.
    if ((yield* HostProcess.Architecture) !== "arm64")
      return yield* new NativeClientError({
        message: "mobile:install needs an Apple silicon Mac. Use vp run ios:dev on Intel Macs.",
      });
    const listing = yield* decodeSimulators(
      yield* command("xcrun", ["simctl", "list", "devices", "available", "--json"]),
    );
    const simulators = Object.entries(listing.devices).flatMap(([runtime, devices]) =>
      devices.map((device) => ({ ...device, label: `${device.name} (${runtimeName(runtime)})` })),
    );
    const booted = simulators
      .filter((simulator) => simulator.state === "Booted")
      .map(({ udid, label }) => ({ id: udid, label }));
    if (requested === undefined) {
      if (booted.length === 1) return booted[0]!;
      return yield* booted.length === 0
        ? new NativeClientError({
            message:
              "No iOS simulator is booted. Open one with device_open, or boot one: xcrun simctl boot <udid>",
          })
        : choose(booted, "Several iOS simulators are booted. Pick one:");
    }
    const simulator = simulators.find((entry) => entry.udid === requested);
    if (!simulator)
      return yield* choose(booted, `No available iOS simulator with UDID ${requested}. Booted:`);
    if (simulator.state !== "Booted")
      return yield* new NativeClientError({
        message: `Boot the selected simulator first: xcrun simctl boot ${requested}`,
      });
    return { id: simulator.udid, label: simulator.label };
  }
  const attached = (yield* command("adb", ["devices", "-l"]))
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2)
    .map(([id, state, ...details]) => ({
      id: id!,
      state: state!,
      label: details.find((detail) => detail.startsWith("model:"))?.slice(6) ?? id!,
    }));
  const ready = attached.filter((device) => device.state === "device");
  const device =
    requested === undefined ? ready : attached.filter((entry) => entry.id === requested);
  if (requested === undefined && ready.length !== 1)
    return yield* ready.length === 0
      ? new NativeClientError({
          message:
            "No Android emulator or phone is connected. Open one with device_open, or start an emulator.",
        })
      : choose(ready, "Several Android devices are connected. Pick one:");
  const selected = device[0];
  if (!selected)
    return yield* choose(ready, `Android device ${requested} is not connected. Ready:`);
  if (selected.state === "unauthorized")
    return yield* new NativeClientError({
      message: `Unlock ${selected.label} and accept the USB debugging prompt, then run this again.`,
    });
  if (selected.state !== "device")
    return yield* new NativeClientError({
      message: `Android device ${selected.id} is ${selected.state}, not ready.`,
    });
  // Emulators report a generic model; their AVD name is what users recognize.
  const avd = selected.id.startsWith("emulator-")
    ? yield* command("adb", ["-s", selected.id, "emu", "avd", "name"]).pipe(
        Effect.map((output) => output.split("\n")[0]?.trim()),
        Effect.orElseSucceed(() => undefined),
      )
    : undefined;
  return { id: selected.id, label: avd || selected.label };
});

export const installedBinary = Effect.fn("installedBinary")(function* (
  platform: NativePlatform,
  device: string,
  run: typeof command = command,
) {
  const bundleId = (yield* ClientApp).bundleId[platform];
  if (platform === "ios") {
    const apps = yield* run("xcrun", ["simctl", "listapps", device]);
    if (!apps.includes(`"${bundleId}"`)) return null;
    return yield* hashBundle(
      yield* run("xcrun", ["simctl", "get_app_container", device, bundleId, "app"]),
    );
  }
  const installed = yield* run("adb", ["-s", device, "shell", "pm", "list", "packages", bundleId]);
  if (!installed.split("\n").some((line) => line.trim() === `package:${bundleId}`)) return null;
  const packages = yield* run("adb", ["-s", device, "shell", "pm", "path", bundleId]);
  const apks = packages
    .split("\n")
    .filter((line) => line.startsWith("package:"))
    .map((line) => line.slice(8).trim())
    .sort();
  if (apks.length === 0) return null;
  const hashes = yield* Effect.forEach(apks, (apk) =>
    Effect.gen(function* () {
      if (!/^\/[\w/+=.~-]+\.apk$/.test(apk))
        return yield* new NativeClientError({ message: "Unexpected installed APK path." });
      const hash = (yield* run("adb", ["-s", device, "shell", "sha256sum", apk])).split(/\s/)[0];
      if (!hash || !/^[a-f0-9]{64}$/.test(hash))
        return yield* new NativeClientError({ message: "Could not hash installed APK." });
      return hash;
    }),
  );
  return yield* digest(hashes.sort().join("\n"));
});

/** Preserve input-invalidated Gradle/.cxx caches; exclude app/build because its tasks omit inputs. Ignore cache failures. */
export const prebuildAndroid = Effect.fn("nativeClient.prebuildAndroid")(function* <E, R>(
  mobile: string,
  prebuild: Effect.Effect<void, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const android = path.join(mobile, "android");
  // Sibling renames stay on one filesystem; interrupted runs leave this gitignored cache for next-run cleanup.
  const saved = path.join(mobile, ".android-cache");
  const caches = [".gradle", "app/.cxx"];
  const clear = fs.remove(saved, { recursive: true, force: true }).pipe(Effect.ignore);
  const move = (from: string, to: string) =>
    Effect.forEach(
      caches,
      (cache) =>
        Effect.gen(function* () {
          const source = path.join(from, cache);
          const target = path.join(to, cache);
          if (!(yield* fs.exists(source)) || (yield* fs.exists(target))) return;
          yield* fs.makeDirectory(path.dirname(target), { recursive: true });
          yield* fs.rename(source, target);
        }).pipe(Effect.ignore),
      { discard: true },
    );
  yield* Effect.acquireUseRelease(
    clear.pipe(Effect.andThen(move(android, saved))),
    () => prebuild,
    () => move(saved, android).pipe(Effect.andThen(clear)),
  );
});

// R2 requires equal-sized parts and Workers cap request bodies at 100 MB.
const partSize = 64 * 1024 * 1024;
const RemoteCredentials = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Struct({ name: Schema.String, token: Schema.String })),
);
const decodeCredentials = Schema.decodeUnknownEffect(RemoteCredentials);
const decodeEndpoint = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ endpoint: Schema.String })),
);
const decodeUpload = Schema.decodeUnknownEffect(
  Schema.Union([
    Schema.Struct({ exists: Schema.Literal(true) }),
    Schema.Struct({ uploadId: Schema.String }),
  ]),
);
const decodePart = Schema.decodeUnknownEffect(Schema.Struct({ etag: Schema.String }));
const decodeEasBuilds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ artifacts: Schema.Struct({ buildUrl: Schema.String }) })),
  ),
);

interface RemoteCache {
  readonly url: string;
  readonly telemetry: string;
  readonly name: string;
  readonly token: string;
}

/** The shared task-cache login (infra/task-cache/install.sh) also authorizes native clients. */
const remoteCache = Effect.fn("nativeClient.remoteCache")(
  function* (home: string) {
    const environment = yield* HostProcess.Environment;
    if (environment.T3_NATIVE_CLIENT_CACHE === "off") return null;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { endpoint } = yield* decodeEndpoint(
      yield* fs.readFileString(path.join((yield* roots).repo, ".task-cache.json")),
    );
    const credentials = yield* decodeCredentials(
      yield* fs.readFileString(path.join(home, ".config/t3-task-cache/credentials.json")),
    );
    const login = credentials[endpoint];
    if (!login) return null;
    const base = endpoint.replace(/\/$/, "");
    return {
      url: `${base}/native-clients`,
      telemetry: `${base}/telemetry`,
      ...login,
    } satisfies RemoteCache;
  },
  Effect.orElseSucceed(() => null),
);

const ReaderLogin = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, token: Schema.String }),
);

/**
 * A URL another machine can download `key` from. The header goes to that machine, so only a
 * read-only login (`ci-reader`) is ever handed out, never a developer's writer token.
 */
const sharedSource = Effect.fn("nativeClient.sharedSource")(
  function* (home: string, key: string) {
    const remote = yield* remoteCache(home);
    if (!remote) return null;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const reader =
      remote.name === "ci-reader"
        ? remote
        : yield* fs
            .readFileString(path.join(home, ".config/t3-task-cache/ci-reader.json"))
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(ReaderLogin)));
    const basic = Buffer.from(`${reader.name}:${reader.token}`).toString("base64");
    return { url: `${remote.url}/${key}`, header: `authorization:Basic ${basic}` };
  },
  Effect.orElseSucceed(() => null),
);

const authorized = (remote: RemoteCache, request: HttpClientRequest.HttpClientRequest) =>
  request.pipe(HttpClientRequest.basicAuth(remote.name, remote.token));

// Build duration lives beside the artifact so hits can report the time they saved.
const sidecar = (directory: string) => `${directory}.json`;
const decodeSidecar = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ buildMs: Schema.Number })),
);
const readBuildMs = (directory: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(sidecar(directory))),
    Effect.flatMap(decodeSidecar),
    Effect.map(({ buildMs }) => buildMs),
    Effect.orElseSucceed(() => 0),
  );
const writeBuildMs = (directory: string, buildMs: number) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.writeFileString(sidecar(directory), JSON.stringify({ buildMs }))),
    Effect.ignore,
  );

/** Download into a sibling staging directory and publish only after the digest matches. */
const download = Effect.fn("nativeClient.download")(function* (
  remote: RemoteCache,
  platform: NativePlatform,
  key: string,
  target: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* HttpClient.HttpClient;
  const { artifactNames } = yield* ClientApp;
  const response = yield* client.execute(
    authorized(remote, HttpClientRequest.get(`${remote.url}/${key}`)),
  );
  if (response.status === 404) return false;
  yield* HttpClientResponse.filterStatusOk(response);
  const expected = response.headers["x-t3-digest"] ?? "";
  if (!/^[a-f0-9]{64}$/.test(expected))
    return yield* new NativeClientError({ message: "Cached native client has no digest." });
  yield* Console.error(`Downloading native client ${key} from the shared cache...`);
  const staging = yield* fs.makeTempDirectory({
    directory: path.dirname(target),
    prefix: ".download-",
  });
  return yield* Effect.gen(function* () {
    if (platform === "ios") {
      const archive = `${staging}.tgz`;
      yield* response.stream.pipe(
        Stream.run(fs.sink(archive)),
        Effect.andThen(command("tar", ["-xzf", archive, "-C", staging])),
        Effect.ensuring(fs.remove(archive, { force: true }).pipe(Effect.ignore)),
      );
    } else {
      yield* response.stream.pipe(Stream.run(fs.sink(path.join(staging, artifactNames.android))));
    }
    if ((yield* hashBundle(staging)) !== expected)
      return yield* new NativeClientError({ message: "Cached native client failed verification." });
    yield* publish(staging, target);
    const buildMs = Number(response.headers["x-t3-build-ms"] ?? 0);
    yield* writeBuildMs(target, Number.isSafeInteger(buildMs) ? buildMs : 0);
    return true;
  }).pipe(
    Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

/** Upload in fixed-size parts; any failure aborts the upload and leaves the cache unchanged. */
const upload = Effect.fn("nativeClient.upload")(function* (
  remote: RemoteCache,
  platform: NativePlatform,
  key: string,
  artifact: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const { artifactNames } = yield* ClientApp;
  const created = yield* client
    .execute(
      authorized(remote, HttpClientRequest.post(`${remote.url}/${key}/uploads`)).pipe(
        HttpClientRequest.setHeader("x-t3-digest", yield* hashBundle(artifact)),
        HttpClientRequest.setHeader("x-t3-build-ms", String(yield* readBuildMs(artifact))),
      ),
    )
    .pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(decodeUpload),
    );
  if ("exists" in created) return;
  const uploadUrl = `${remote.url}/${key}/uploads/${encodeURIComponent(created.uploadId)}`;
  yield* Console.error(`Uploading native client ${key} to the shared cache...`);
  yield* Effect.gen(function* () {
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-upload-" });
    const file =
      platform === "ios"
        ? path.join(directory, "client.tgz")
        : path.join(artifact, artifactNames.android);
    if (platform === "ios")
      yield* command("tar", ["-czf", file, "-C", artifact, artifactNames.ios]);
    const handle = yield* fs.open(file);
    const parts: Array<{ partNumber: number; etag: string }> = [];
    for (let partNumber = 1; ; partNumber++) {
      const buffer = new Uint8Array(partSize);
      let filled = 0;
      while (filled < partSize) {
        const read = Number(yield* handle.read(buffer.subarray(filled)));
        if (read === 0) break;
        filled += read;
      }
      if (filled === 0) break;
      const { etag } = yield* client
        .execute(
          authorized(remote, HttpClientRequest.put(`${uploadUrl}/${partNumber}`)).pipe(
            HttpClientRequest.bodyUint8Array(buffer.subarray(0, filled)),
          ),
        )
        .pipe(
          Effect.flatMap((response) => response.json),
          Effect.flatMap(decodePart),
        );
      parts.push({ partNumber, etag });
      if (filled < partSize) break;
    }
    yield* client.execute(
      authorized(remote, HttpClientRequest.post(`${uploadUrl}/complete`)).pipe(
        HttpClientRequest.bodyJsonUnsafe({ parts }),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.onError(() =>
      client.execute(authorized(remote, HttpClientRequest.delete(uploadUrl))).pipe(Effect.ignore),
    ),
  );
});

const publish = Effect.fn("nativeClient.publish")(function* (staging: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  // A concurrent ensure may have published the same fingerprint first; either copy is valid.
  if (yield* fs.exists(target)) return;
  yield* fs.rename(staging, target);
});

const easCli = "eas-cli@25.3.0";

/** Xcode builds iOS locally; without it (Linux, or a Mac with no Xcode) EAS builds in the cloud. */
const hasXcode = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "darwin") return false;
  return yield* command("xcrun", ["--find", "xcodebuild"]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

/** Without Xcode, EAS builds the same simulator client from this checkout. */
const buildIosOnEas = Effect.fn("nativeClient.buildIosOnEas")(function* (staging: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Fail before any work when neither builder is available.
  yield* command("npx", ["-y", easCli, "whoami"]).pipe(
    Effect.mapError(
      (cause) =>
        new NativeClientError({
          message:
            "iOS builds need Xcode on macOS, or an EAS login (`npx eas-cli login`, or EXPO_TOKEN) to build in the cloud.",
          cause,
        }),
    ),
  );
  yield* Console.error("No Xcode here; building the iOS simulator client on EAS (10-30 min).");
  const [build] = yield* decodeEasBuilds(
    yield* command("npx", [
      "-y",
      easCli,
      "build",
      "--platform",
      "ios",
      "--profile",
      "development-simulator",
      "--non-interactive",
      "--wait",
      "--json",
    ]),
  );
  if (!build) return yield* new NativeClientError({ message: "EAS returned no build." });
  const archive = path.join(staging, "eas-build.tar.gz");
  yield* command("curl", ["-fsSL", "--retry", "3", "-o", archive, build.artifacts.buildUrl]);
  yield* command("tar", ["-xzf", archive, "-C", staging]);
  yield* fs.remove(archive);
  const app = (yield* fs.readDirectory(staging)).find((name) => name.endsWith(".app"));
  if (!app) return yield* new NativeClientError({ message: "The EAS build archive has no .app." });
  const { ios } = (yield* ClientApp).artifactNames;
  if (app !== ios) yield* fs.rename(path.join(staging, app), path.join(staging, ios));
});

const simulatorBuild = [
  "-configuration",
  "Debug",
  "-destination",
  "generic/platform=iOS Simulator",
];

const buildExpo = Effect.fn("nativeClient.buildExpo")(function* (
  platform: NativePlatform,
  abi: string | null,
  staging: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repo, app } = yield* roots;
  const { artifactNames } = yield* ClientApp;
  const tracked = yield* command("git", ["ls-files", `apps/mobile/${platform}`], false, repo);
  if (tracked)
    return yield* new NativeClientError({
      message: "Native directory contains tracked files; clean prebuild would overwrite them.",
    });
  const prebuild = command(
    "vp",
    ["exec", "expo", "prebuild", "--clean", "--platform", platform, "--no-install"],
    true,
  ).pipe(Effect.asVoid);
  if (platform === "ios" && !(yield* hasXcode)) return yield* buildIosOnEas(staging);
  if (platform === "android") {
    yield* prebuildAndroid(app, prebuild);
    const android = path.join(app, "android");
    yield* command(
      path.join(android, (yield* HostProcess.Platform) === "win32" ? "gradlew.bat" : "gradlew"),
      ["app:assembleDebug", `-PreactNativeArchitectures=${abi}`],
      true,
      android,
    );
    return yield* fs.copyFile(
      path.join(android, "app/build/outputs/apk/debug", artifactNames.android),
      path.join(staging, artifactNames.android),
    );
  }
  yield* prebuild;
  const output = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-client-" });
  yield* command("pod", ["install"], true, path.join(app, "ios"));
  // One device-independent arm64 simulator build installs on every iPhone and iPad simulator.
  yield* command(
    "xcrun",
    [
      "xcodebuild",
      "-workspace",
      path.join(app, "ios/T3CodeDev.xcworkspace"),
      "-scheme",
      "T3CodeDev",
      ...simulatorBuild,
      "-derivedDataPath",
      output,
      "ARCHS=arm64",
      "ONLY_ACTIVE_ARCH=NO",
      "build",
    ],
    true,
  );
  yield* command("ditto", [
    path.join(output, "Build/Products/Debug-iphonesimulator", artifactNames.ios),
    path.join(staging, artifactNames.ios),
  ]);
});

/** The native projects are checked in, so there is no prebuild: prepare, then build what is there. */
const buildNitro = Effect.fn("nativeClient.buildNitro")(function* (
  platform: NativePlatform,
  abi: string | null,
  staging: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { app } = yield* roots;
  const { artifactNames } = yield* ClientApp;
  if (platform === "ios" && !(yield* hasXcode))
    return yield* new NativeClientError({
      message: "The Nitro iOS client builds with Xcode 27 on an Apple silicon Mac.",
    });
  yield* command("vp", ["run", "prepare:native"], true);
  if (platform === "android") {
    const android = path.join(app, "android");
    yield* command(
      path.join(android, (yield* HostProcess.Platform) === "win32" ? "gradlew.bat" : "gradlew"),
      [":app:assembleDebug", `-PnitroUIAbis=${abi}`],
      true,
      android,
    );
    return yield* fs.copyFile(
      path.join(android, "app/build/outputs/apk/debug", artifactNames.android),
      path.join(staging, artifactNames.android),
    );
  }
  // The CLI's own DerivedData, so a rebuild after a native edit is incremental.
  const output = path.join(app, ".nitro/build");
  yield* command(
    "xcrun",
    [
      "xcodebuild",
      "-project",
      path.join(app, "ios/ReactNitro.xcodeproj"),
      "-scheme",
      "ReactNitro",
      ...simulatorBuild,
      "-derivedDataPath",
      output,
      // Ad-hoc signing keeps the entitlements; without them Keychain reads fail with -34018.
      "CODE_SIGN_IDENTITY=-",
      "CODE_SIGNING_REQUIRED=NO",
      "build",
    ],
    true,
  );
  yield* command("ditto", [
    path.join(output, "Build/Products/Debug-iphonesimulator", artifactNames.ios),
    path.join(staging, artifactNames.ios),
  ]);
});

const build = Effect.fn("nativeClient.build")(function* (
  platform: NativePlatform,
  abi: string | null,
  target: string,
  expected: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const staging = yield* fs.makeTempDirectory({
    directory: path.dirname(target),
    prefix: ".build-",
  });
  yield* Effect.gen(function* () {
    yield* ((yield* ClientApp).name === "nitro" ? buildNitro : buildExpo)(platform, abi, staging);
    // Native edits during the build would publish this binary under a fingerprint it doesn't match.
    if ((yield* fingerprint(platform)) !== expected)
      return yield* new NativeClientError({
        message: "Native inputs changed during the build, so it was discarded. Run this again.",
      });
    yield* publish(staging, target);
  }).pipe(
    Effect.scoped,
    Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

/** Keep the newest few fingerprints per platform; each artifact is a few hundred megabytes. */
const prune = Effect.fn("nativeClient.prune")(
  function* (parent: string, keep: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* Effect.forEach(
      (yield* fs.readDirectory(parent)).filter(
        (name) => !name.startsWith(".") && !name.endsWith(".json"),
      ),
      (name) =>
        fs.stat(path.join(parent, name)).pipe(
          Effect.map((info) => ({
            name,
            modified: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
          })),
        ),
    );
    const stale = entries
      .filter(({ name }) => name !== keep)
      .sort((a, b) => b.modified - a.modified)
      .slice(2);
    yield* Effect.forEach(
      stale,
      ({ name }) =>
        fs
          .remove(path.join(parent, name), { recursive: true, force: true })
          .pipe(Effect.andThen(fs.remove(sidecar(path.join(parent, name)), { force: true }))),
      { discard: true },
    );
  },
  (effect) => Effect.ignore(effect),
);

/** Per-user marker (any content) that keeps native builds off this machine, whatever the environment says. */
const remoteOnlyMarker = ".config/t3-task-cache/remote-only";

export type NativeBuildMode = "default" | "local" | "remote";

/**
 * `remote` never builds on this machine: a cache miss goes to Blacksmith or fails. The marker
 * wins over `T3_NATIVE_CLIENT_BUILD=local`, so an agent cannot opt a constrained host back in.
 */
export const nativeBuildMode = Effect.fn("nativeClient.buildMode")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marker = yield* fs
    .exists(path.join(home, remoteOnlyMarker))
    .pipe(Effect.orElseSucceed(() => null));
  if (marker !== false)
    return {
      mode: "remote" as const,
      reason: marker ? `~/${remoteOnlyMarker} exists` : `could not check ~/${remoteOnlyMarker}`,
    };
  const requested = (yield* HostProcess.Environment).T3_NATIVE_CLIENT_BUILD;
  if (requested === "local" || requested === "remote")
    return { mode: requested, reason: `T3_NATIVE_CLIENT_BUILD=${requested}` };
  return { mode: "default" as const, reason: "" };
});

const buildWorkflow = "mobile-dev-client.yml";
const WorkflowRun = Schema.Struct({
  displayTitle: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
const decodeWorkflowRuns = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(WorkflowRun)),
);

/** The workflow names each run after the client it builds, which is how a waiting machine finds it. */
export const buildRunTitle = (
  platform: NativePlatform,
  abi: string | null,
  fingerprint: string,
  app: ClientApp["name"] = "expo",
) =>
  `Dev client ${app === "expo" ? "" : `${app} `}${platform}${abi ? ` ${abi}` : ""} ${fingerprint}`;

export type RemoteBuildState = "none" | "running" | "failed" | "succeeded";

/** The newest run with this title that was created at or after `sinceMs`. */
export const remoteBuildState = (
  runs: ReadonlyArray<typeof WorkflowRun.Type>,
  title: string,
  sinceMs: number,
): RemoteBuildState => {
  const run = runs
    .filter((run) => run.displayTitle === title && Date.parse(run.createdAt) >= sinceMs)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (!run) return "none";
  if (run.status !== "completed") return "running";
  return run.conclusion === "success" ? "succeeded" : "failed";
};

const remoteBuildPollMs = 20_000;
const remoteBuildTimeoutMs = 25 * 60_000;
/** A run this recent for the same client is joined instead of dispatching a second one. */
const remoteBuildJoinMs = 30 * 60_000;

/**
 * Build the client for HEAD in the `mobile-dev-client.yml` workflow (Blacksmith runners with warm
 * Gradle and ccache state) and download it from the shared cache. False means no client: no `gh`,
 * no permission to dispatch, HEAD not on GitHub, native edits that HEAD does not have (the
 * workflow rejects a fingerprint it does not compute), or a failed run.
 */
const buildOnBlacksmith = Effect.fn("nativeClient.buildOnBlacksmith")(
  function* (
    remote: RemoteCache,
    platform: NativePlatform,
    abi: string | null,
    fingerprint: string,
    key: string,
    directory: string,
    mode: NativeBuildMode,
  ) {
    const environment = yield* HostProcess.Environment;
    // The workflow itself runs this script: it must build, never dispatch.
    if (environment.GITHUB_ACTIONS === "true" || mode === "local") return false;
    if (!(yield* isCommandAvailable("gh"))) {
      yield* Console.error("gh is not installed, so Blacksmith cannot build this client.");
      return false;
    }
    const repository = environment.T3_NATIVE_CLIENT_REPOSITORY ?? "pingdotgg/t3code";
    const { repo } = yield* roots;
    const sha = yield* command("git", ["rev-parse", "HEAD"], false, repo);
    const pushed = yield* command(
      "gh",
      ["api", `repos/${repository}/commits/${sha}`, "--jq", ".sha"],
      false,
      repo,
    ).pipe(
      Effect.map((found) => found === sha),
      Effect.orElseSucceed(() => false),
    );
    if (!pushed) {
      yield* Console.error(
        `HEAD ${sha.slice(0, 10)} is not on GitHub yet, so Blacksmith cannot build it.`,
      );
      return false;
    }
    const app = (yield* ClientApp).name;
    const title = buildRunTitle(platform, abi, fingerprint, app);
    const state = (sinceMs: number) =>
      command(
        "gh",
        [
          "run",
          "list",
          "--repo",
          repository,
          "--workflow",
          buildWorkflow,
          "--event",
          "workflow_dispatch",
          "--limit",
          "30",
          "--json",
          "displayTitle,status,conclusion,createdAt",
        ],
        false,
        repo,
      ).pipe(
        Effect.flatMap(decodeWorkflowRuns),
        Effect.map((runs) => remoteBuildState(runs, title, sinceMs)),
        // A failed listing says nothing about the build; keep waiting on the cache.
        Effect.orElseSucceed((): RemoteBuildState => "none"),
      );
    const started = yield* Clock.currentTimeMillis;
    const joined = (yield* state(started - remoteBuildJoinMs)) === "running";
    if (!joined) {
      const dispatched = yield* command(
        "gh",
        [
          "workflow",
          "run",
          buildWorkflow,
          "--repo",
          repository,
          "--ref",
          "main",
          "-f",
          `ref=${sha}`,
          "-f",
          `platform=${platform}`,
          "-f",
          `abi=${abi ?? "x86_64"}`,
          "-f",
          `fingerprint=${fingerprint}`,
          // Omitted for the default so a main without this input still builds the Expo client.
          ...(app === "expo" ? [] : ["-f", `app=${app}`]),
        ],
        false,
        repo,
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!dispatched) {
        yield* Console.error(`gh could not start ${buildWorkflow} on ${repository}.`);
        return false;
      }
    }
    yield* Console.error(
      `${joined ? "A Blacksmith build of" : "Building"} ${key} ${joined ? "is already running" : "on Blacksmith"}; waiting for it in the shared cache...`,
    );
    const since = joined ? started - remoteBuildJoinMs : started - 60_000;
    const fetched = download(remote, platform, key, directory).pipe(
      Effect.orElseSucceed(() => false),
    );
    while ((yield* Clock.currentTimeMillis) - started < remoteBuildTimeoutMs) {
      yield* Effect.sleep(remoteBuildPollMs);
      if (yield* fetched) return true;
      const now = yield* state(since);
      if (now === "failed" || (now === "succeeded" && !(yield* fetched))) {
        yield* Console.error(
          now === "failed"
            ? "The Blacksmith build failed (or HEAD lacks this checkout's native edits)."
            : "The Blacksmith run finished without sharing this client.",
        );
        return false;
      }
    }
    yield* Console.error("The Blacksmith build did not finish in time.");
    return false;
  },
  Effect.orElseSucceed(() => false),
);

/**
 * Local artifact, then the shared cache, then a Blacksmith build when this user can start one,
 * then a build here that is shared back when credentials allow. Remote-only machines stop before
 * the build here.
 */
export const resolveArtifact = Effect.fn("nativeClient.resolveArtifact")(function* (
  home: string,
  platform: NativePlatform,
  abi: string | null,
  fingerprint: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const app = yield* ClientApp;
  const key = clientKey(app, platform, abi, fingerprint);
  const directory = path.join(home, ".cache/t3code/native-clients/artifacts", key);
  const artifact = { directory, file: path.join(directory, app.artifactNames[platform]) };
  if (yield* fs.exists(artifact.file)) {
    yield* Console.error(`Using cached client ${key}.`);
    // Pruning keeps the most recently used, so a client another checkout is installing stays.
    const now = yield* Clock.currentTimeMillis;
    yield* fs.utimes(directory, now / 1000, now / 1000).pipe(Effect.ignore);
    return { ...artifact, source: "local" as const, buildMs: yield* readBuildMs(directory) };
  }
  yield* fs.makeDirectory(path.dirname(directory), { recursive: true });
  const remote = yield* remoteCache(home);
  if (remote) {
    const downloaded = yield* download(remote, platform, key, directory).pipe(
      Effect.catch((error) =>
        Console.error(`Shared native client cache unavailable (${describe(error)}).`).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (downloaded) {
      yield* prune(path.dirname(directory), fingerprint);
      return { ...artifact, source: "remote" as const, buildMs: yield* readBuildMs(directory) };
    }
  }
  const { mode, reason } = yield* nativeBuildMode(home);
  if (
    remote &&
    (yield* buildOnBlacksmith(remote, platform, abi, fingerprint, key, directory, mode))
  ) {
    yield* prune(path.dirname(directory), fingerprint);
    return { ...artifact, source: "remote" as const, buildMs: yield* readBuildMs(directory) };
  }
  if (mode === "remote")
    return yield* new NativeClientError({
      message: [
        `No native client for ${key}, and this machine never builds one (${reason}).`,
        remote
          ? "The shared cache missed and Blacksmith did not build it (see above). Next:"
          : "There is no shared-cache login, so it cannot fetch or request one. Next:",
        ...(remote
          ? []
          : [
              "  - Log in with bash infra/task-cache/install.sh, and do not set T3_NATIVE_CLIENT_CACHE=off",
            ]),
        "  - Push HEAD, including its native changes, to GitHub and run this again",
        `  - Check that gh is logged in and may run ${buildWorkflow} on GitHub`,
        `  - Or build it on a machine that may: ${app.install} ${platform} --prepare${abi ? ` --abi ${abi}` : ""}`,
      ].join("\n"),
    });
  const log = yield* BuildLog;
  yield* Console.error(
    `No cached client for ${key}. Building it here once for every machine (5-15 min)${log ? `. Log: ${log}` : ""}`,
  );
  const started = yield* Clock.currentTimeMillis;
  yield* build(platform, abi, directory, fingerprint);
  yield* writeBuildMs(directory, (yield* Clock.currentTimeMillis) - started);
  yield* prune(path.dirname(directory), fingerprint);
  if (remote && (yield* HostProcess.Environment).T3_NATIVE_CLIENT_CACHE !== "read") {
    // The Blacksmith workflow exists to share the client: there a failed upload fails the run.
    const required = (yield* HostProcess.Environment).T3_NATIVE_CLIENT_SHARE === "required";
    yield* upload(remote, platform, key, directory).pipe(
      Effect.catch((error) =>
        required
          ? Effect.fail(
              new NativeClientError({
                message: `Native client was not shared (${describe(error)}).`,
              }),
            )
          : Console.error(`Native client was not shared (${describe(error)}).`),
      ),
    );
  }
  return { ...artifact, source: "build" as const, buildMs: 0 };
});

const describe = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "message" in error &&
  typeof error.message === "string"
    ? error.message
    : String(error);

const install = Effect.fn("nativeClient.install")(function* (
  platform: NativePlatform,
  device: string,
  file: string,
) {
  if (platform === "ios") {
    yield* command("xcrun", ["simctl", "install", device, file], true);
    return;
  }
  const bundleId = (yield* ClientApp).bundleId.android;
  yield* command("adb", ["-s", device, "install", "-r", "-d", file]).pipe(
    Effect.catchTags({
      NativeClientError: (error) =>
        Effect.fail(
          error.message.includes("INSTALL_FAILED_UPDATE_INCOMPATIBLE")
            ? new NativeClientError({
                message: `The installed client has a different signature. Remove it with adb -s ${device} uninstall ${bundleId} (this clears its pairings), then run ensure again.`,
              })
            : error,
        ),
    }),
  );
  // Emulators reach Metro through 10.0.2.2; a phone on USB needs the port forwarded.
  if ((yield* command("adb", ["-s", device, "shell", "getprop", "ro.kernel.qemu"])) !== "1")
    yield* command("adb", ["-s", device, "reverse", "tcp:8081", "tcp:8081"]).pipe(Effect.ignore);
});

const reportTelemetry = Effect.fn("nativeClient.reportTelemetry")(
  function* (
    home: string,
    task: string,
    source: "local" | "remote" | "executed" | "failed",
    savedMs: number,
  ) {
    const remote = yield* remoteCache(home);
    if (!remote) return;
    const environment = yield* HostProcess.Environment;
    const recordedAt = yield* Clock.currentTimeMillis;
    // Same machine label as Vite task reports (infra/task-cache/src/telemetry.ts).
    const fs = yield* FileSystem.FileSystem;
    const machine = yield* fs.readFileString(`${home}/.agents/MACHINE`).pipe(
      Effect.map((value) => value.trim()),
      Effect.orElseSucceed(() => ""),
    );
    const host =
      environment.T3_TASK_CACHE_HOST ||
      machine ||
      (environment.GITHUB_ACTIONS === "true"
        ? `${environment.RUNNER_ENVIRONMENT || "github"}/${environment.RUNNER_OS}/${environment.RUNNER_ARCH}`
        : yield* HostProcess.Hostname);
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    yield* client.execute(
      authorized(remote, HttpClientRequest.post(remote.telemetry)).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          id: yield* digest(`${host}:${task}:${recordedAt}:${yield* Random.nextInt}`),
          recordedAt,
          host,
          platform: yield* HostProcess.Platform,
          arch: yield* HostProcess.Architecture,
          ci: environment.CI === "true" || environment.CI === "1",
          runId: environment.GITHUB_RUN_ID ?? "",
          tasks: [
            {
              package: (yield* ClientApp).packageName,
              task,
              source,
              savedMs: Math.round(savedMs),
            },
          ],
        }),
      ),
    );
  },
  (effect) => effect.pipe(Effect.timeout("5 seconds"), Effect.ignore),
);

/**
 * Install into an agent-device session the caller already opened (a device pool, a cloud
 * provider, or a local device). A cache miss resolves like a local device (Blacksmith, then a
 * build here unless remote-only): the device only runs the client.
 */
const installIntoSession = Effect.fn("nativeClient.installIntoSession")(function* (
  home: string,
  platform: NativePlatform,
  session: string,
  abi: string,
  metro: string | undefined,
  config: string | undefined,
) {
  const started = yield* Clock.currentTimeMillis;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const agentDevice = path.join(
    (yield* roots).repo,
    "scripts/node_modules/agent-device/bin/agent-device.mjs",
  );
  // agent-device scopes session ownership to the workspace (working directory) it runs in.
  const workspace = yield* HostProcess.WorkingDirectory;
  // A session behind a gateway (a device pool) is reachable only with the config that opened it.
  const target = ["--session", session, ...(config ? ["--config", config] : [])];
  // Daemon variables in the shell (a device-pool login) override the config and authenticate
  // as someone who does not hold this lease; T3 Code's own launcher drops them the same way.
  const agentDeviceEnvironment = config
    ? ["AGENT_DEVICE_DAEMON_BASE_URL", "AGENT_DEVICE_DAEMON_AUTH_TOKEN", "AGENT_DEVICE_CONFIG"]
    : [];
  const deviceAbi = platform === "android" ? abi : null;
  const current = yield* fingerprint(platform);
  const app = yield* ClientApp;
  const task = telemetryTask(app, platform, deviceAbi);
  const bundleId = app.bundleId[platform];
  const key = clientKey(app, platform, deviceAbi, current);
  const source = yield* sharedSource(home, key);
  // The session's host downloads the client itself; uploading a 166 MB APK through a
  // gateway from here takes minutes and can outlast the remote install timeout.
  const downloadOnDevice = source
    ? command(
        node,
        [agentDevice, "install-from-source", source.url, "--header", source.header, ...target],
        true,
        workspace,
        agentDeviceEnvironment,
      ).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Console.error(`The device could not download ${key} (${describe(error)}).`).pipe(
            Effect.as(false),
          ),
        ),
      )
    : Effect.succeed(false);
  const fetched = yield* downloadOnDevice;
  const installLocal = Effect.gen(function* () {
    const local = yield* resolveArtifact(home, platform, deviceAbi, current).pipe(
      Effect.tapError(() => reportTelemetry(home, task, "failed", 0)),
    );
    // A build just shared the client, so the device can fetch it now too.
    if (local.source === "build" && (yield* downloadOnDevice)) return local;
    yield* Console.error(`Installing into agent-device session ${session}...`);
    yield* command(
      node,
      [agentDevice, "install", bundleId, local.file, ...target],
      true,
      workspace,
      agentDeviceEnvironment,
    );
    return local;
  });
  const artifact = fetched ? { source: "remote" as const, buildMs: 0 } : yield* installLocal;
  if (metro) {
    const url = encodeURIComponent(metro);
    // Nitro's dev launcher reads its server from a launch argument, not a link.
    const server =
      platform === "ios" ? ["-NitroUIDevServerURL", metro] : ["--es", "NitroUIDevServerURL", metro];
    yield* command(
      node,
      [
        agentDevice,
        "open",
        bundleId,
        ...(app.name === "nitro"
          ? ["--relaunch", ...server.flatMap((argument) => ["--launch-args", argument])]
          : [
              `t3code-dev://expo-development-client/?url=${url}&disableOnboarding=1&disableFab=1&disableAutoLaunch=1`,
            ]),
        ...target,
      ],
      true,
      workspace,
      agentDeviceEnvironment,
    );
  }
  yield* reportTelemetry(
    home,
    task,
    artifact.source === "build" ? "executed" : artifact.source,
    artifact.buildMs,
  );
  const seconds = Math.round(((yield* Clock.currentTimeMillis) - started) / 1000);
  yield* Console.error(
    `Installed into session ${session} in ${seconds}s (${artifact.source}).${metro ? "" : " Open it with Metro: --metro http://<this-machine>:8081."}`,
  );
  yield* Console.log(
    yield* encodeOutput({
      status: "installed",
      source: artifact.source,
      fingerprint: current,
      session,
      seconds,
    }),
  );
});

/** Whether the shared cache has this checkout's client, from the response headers alone. */
const cachedClient = Effect.fn("nativeClient.cached")(function* (
  home: string,
  platform: NativePlatform,
  abi: string | null,
) {
  const current = yield* fingerprint(platform);
  const remote = yield* remoteCache(home);
  if (!remote) return { status: "missing" as const, fingerprint: current };
  // Scoped so closing the scope aborts the body instead of downloading the whole client.
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const key = clientKey(yield* ClientApp, platform, abi, current);
  const cached = yield* client
    .execute(authorized(remote, HttpClientRequest.get(`${remote.url}/${key}`)))
    .pipe(
      Effect.map(
        (response) =>
          response.status === 200 && /^[a-f0-9]{64}$/.test(response.headers["x-t3-digest"] ?? ""),
      ),
      Effect.scoped,
      Effect.catch((error) =>
        Console.error(`Shared native client cache unavailable (${describe(error)}).`).pipe(
          Effect.as(false),
        ),
      ),
    );
  return { status: cached ? ("cached" as const) : ("missing" as const), fingerprint: current };
});

const main = Command.make(
  "mobile-native-client",
  {
    mode: Argument.Literals("mode", ["check", "ensure", "cached"]),
    platform: Argument.Literals("platform", ["ios", "android"]),
    device: Argument.String("device").pipe(Argument.optional),
    session: Flag.String("session").pipe(
      Flag.withDescription(
        "Install into this already-open agent-device session (a device pool, cloud, or remote host) instead of a local device.",
      ),
      Flag.optional,
    ),
    abi: Flag.Literals("abi", ["x86_64", "arm64-v8a"]).pipe(
      Flag.withDescription("Android ABI of the session's device (default x86_64)."),
      Flag.withDefault("x86_64" as const),
    ),
    metro: Flag.String("metro").pipe(
      Flag.withDescription("With --session, open the dev client against this Metro URL."),
      Flag.optional,
    ),
    config: Flag.String("config").pipe(
      Flag.withDescription(
        "With --session, the agent-device config the session was opened with (T3 Code's device_open returns it in targetArgs). Needed for a device pool behind a gateway.",
      ),
      Flag.optional,
    ),
    prepare: Flag.Boolean("prepare").pipe(
      Flag.withDescription(
        "Fetch or build the client for this checkout without a device (Android: for --abi). Run it before leasing a device: a build can outlast the lease.",
      ),
      Flag.withDefault(false),
    ),
    expectFingerprint: Flag.String("expect-fingerprint").pipe(
      Flag.withDescription(
        "With --prepare, fail before building unless the checkout's native fingerprint is this one.",
      ),
      Flag.optional,
    ),
    app: Flag.Literals("app", ["expo", "nitro"]).pipe(
      Flag.withDescription("Which client: apps/mobile (expo) or apps/mobile-nitro (nitro)."),
      Flag.withDefault("expo" as const),
    ),
  },
  Effect.fn("nativeClient.main")(function* ({
    mode,
    platform,
    device: requested,
    session,
    abi: sessionAbi,
    metro,
    config,
    prepare,
    expectFingerprint,
  }) {
    const started = yield* Clock.currentTimeMillis;
    if (mode === "cached") {
      if (prepare || Option.isSome(requested) || Option.isSome(session))
        return yield* new NativeClientError({
          message: "cached needs no device; use it with no device id, --session, or --prepare.",
        });
      const environment = yield* HostProcess.Environment;
      const home = environment.HOME ?? environment.USERPROFILE;
      if (!home)
        return yield* new NativeClientError({ message: "HOME or USERPROFILE must be set." });
      return yield* Console.log(
        yield* encodeOutput(
          yield* cachedClient(home, platform, platform === "android" ? sessionAbi : null),
        ),
      );
    }
    if (prepare) {
      if (mode !== "ensure" || Option.isSome(requested) || Option.isSome(session))
        return yield* new NativeClientError({
          message: "--prepare needs no device; use it with ensure and no device id or --session.",
        });
      const environment = yield* HostProcess.Environment;
      const home = environment.HOME ?? environment.USERPROFILE;
      if (!home)
        return yield* new NativeClientError({ message: "HOME or USERPROFILE must be set." });
      const current = yield* fingerprint(platform);
      if (Option.isSome(expectFingerprint) && expectFingerprint.value !== current)
        return yield* new NativeClientError({
          message: `This checkout's ${platform} fingerprint is ${current}, not the expected ${expectFingerprint.value}: the caller has native changes this commit does not.`,
        });
      const artifact = yield* resolveArtifact(
        home,
        platform,
        platform === "android" ? sessionAbi : null,
        current,
      );
      yield* Console.error(
        `Client ready for ${platform} (${artifact.source}); lease a device and install.`,
      );
      return yield* Console.log(
        yield* encodeOutput({ status: "ready", source: artifact.source, fingerprint: current }),
      );
    }
    if (Option.isSome(session)) {
      if (mode !== "ensure" || Option.isSome(requested))
        return yield* new NativeClientError({
          message:
            "--session installs into an agent-device session; use it with ensure and no device id.",
        });
      const environment = yield* HostProcess.Environment;
      const home = environment.HOME ?? environment.USERPROFILE;
      if (!home)
        return yield* new NativeClientError({ message: "HOME or USERPROFILE must be set." });
      return yield* installIntoSession(
        home,
        platform,
        session.value,
        sessionAbi,
        Option.getOrUndefined(metro),
        Option.getOrUndefined(config),
      );
    }
    const target = yield* resolveDevice(platform, Option.getOrUndefined(requested));
    const device = target.id;
    yield* Console.error(`Device: ${target.label} (${device})`);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const environment = yield* HostProcess.Environment;
    const home = environment.HOME ?? environment.USERPROFILE;
    if (!home)
      return yield* new NativeClientError({
        message: "HOME or USERPROFILE must be set to store native client records.",
      });
    const cache = path.join(home, ".cache/t3code/native-clients");
    const app = yield* ClientApp;
    const records = app.name === "expo" ? platform : `${app.name}-${platform}`;
    const recordPath = path.join(cache, records, `${yield* digest(device)}.json`);
    // An iOS simulator build is arm64 for every device; an APK carries only the device's own ABI.
    const abi = Effect.gen(function* () {
      if (platform === "ios") return null;
      const value = yield* command("adb", ["-s", device, "shell", "getprop", "ro.product.cpu.abi"]);
      if (value !== "x86_64" && value !== "arm64-v8a")
        return yield* new NativeClientError({ message: `Unsupported Android ABI ${value}.` });
      return value;
    });
    let task = telemetryTask(app, platform, null);
    let savedMs = 0;
    const operations = {
      fingerprint: fingerprint(platform),
      installedBinary: installedBinary(platform, device),
      readRecord: fs.readFileString(recordPath).pipe(
        Effect.flatMap(decodeRecord),
        Effect.catchTags({ SchemaError: () => Effect.succeed(null) }),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      ),
      install: Effect.fn(function* (fingerprint: string) {
        const deviceAbi = yield* abi;
        task = telemetryTask(app, platform, deviceAbi);
        const artifact = yield* resolveArtifact(home, platform, deviceAbi, fingerprint);
        savedMs = artifact.buildMs;
        yield* Console.error(`Installing on ${target.label}...`);
        yield* install(platform, device, artifact.file);
        return artifact.source;
      }),
      saveRecord: Effect.fn(function* (record: NativeClientRecord) {
        yield* fs.makeDirectory(path.dirname(recordPath), { recursive: true });
        yield* fs.writeFileString(recordPath, yield* encodeRecord(record));
      }),
    };
    if (mode === "check") {
      const current = yield* operations.fingerprint;
      const status = clientStatus(
        current,
        yield* operations.installedBinary,
        yield* operations.readRecord,
      );
      yield* Console.log(
        yield* encodeOutput({
          status,
          fingerprint: current,
          device,
          next:
            status === "compatible" ? `Next: ${app.next}` : `${app.install} ${platform} ${device}`,
        }),
      );
      process.exitCode = status === "compatible" ? 0 : 2;
      return;
    }
    const logs = path.join(cache, "logs");
    yield* fs.makeDirectory(logs, { recursive: true });
    yield* prune(logs, "");
    const stamp = DateTime.formatIso(DateTime.makeUnsafe(started)).replaceAll(":", "-");
    const log = path.join(logs, `${stamp}-${platform}.log`);
    const result = yield* ensureClient(operations).pipe(
      Effect.provideService(BuildLog, environment.T3_NATIVE_CLIENT_VERBOSE === "1" ? null : log),
      Effect.tapError(() => reportTelemetry(home, task, "failed", 0)),
    );
    if (result.installed && result.source)
      yield* reportTelemetry(
        home,
        task,
        result.source === "build" ? "executed" : result.source,
        result.source === "build" ? 0 : savedMs,
      );
    const seconds = Math.round(((yield* Clock.currentTimeMillis) - started) / 1000);
    yield* Console.error(
      result.installed
        ? `Installed on ${target.label} in ${seconds}s (${result.source}). Next: ${app.next}.`
        : `${target.label} already has the client for this checkout. Next: ${app.next}.`,
    );
    yield* Console.log(yield* encodeOutput({ ...result, device, seconds }));
  }),
).pipe(Command.provideSync(ClientApp, ({ app }) => clientApps[app]));

if (import.meta.main) {
  Command.run(main, { version: "0.0.0" }).pipe(
    // Expected failures carry their next step; a stack trace only buries it.
    Effect.catchTags({
      NativeClientError: (error) =>
        Console.error(error.message).pipe(
          Effect.andThen(Effect.sync(() => (process.exitCode = 1))),
        ),
    }),
    Effect.scoped,
    Effect.provide([NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer]),
    NodeRuntime.runMain,
  );
}
