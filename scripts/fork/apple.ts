import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import islandSources from "../../native/notch-island/sources.json" with { type: "json" };
import { ReleaseError, run } from "./run.ts";

type Arch = "arm64" | "x64";
interface Input {
  readonly root: string;
  readonly arch: Arch;
  readonly scratch: string;
  readonly log: string;
  readonly requireSdk?: boolean;
}

const helpers = ["t3-resource-monitor", "t3-apple-speech"] as const;
const source = "5c1bd2fc787472fcdf96be3a9b58a4447d354530";
const version = "0.1.18-fork.1";
const images = {
  arm64: "d2ebabf1e63c97e0c7aebea6789c76c5a8785dbbd56d6ace253b621f29c018bb",
  x64: "f4ab41cedfebaf7d5e4dc92188af49019d69225af76caf3fc216e4a2501d5cf5",
};

// Apple's lipo wraps even a single Speech slice. Check the inner executable and its
// platform too, since iOS and macOS can share a CPU type.
function macExecutable(bytes: Uint8Array, arch: Arch): boolean {
  const cpu = arch === "arm64" ? 0x0100000c : 0x01000007;
  const thin = (view: DataView) => {
    const u32 = (offset: number) => view.getUint32(offset, true);
    if (view.byteLength < 32 || u32(0) !== 0xfeedfacf || u32(4) !== cpu || u32(12) !== 2)
      return false;
    const end = 32 + u32(20);
    if (end > view.byteLength) return false;
    let offset = 32;
    let macOS = false;
    let main = false;
    for (let i = 0; i < u32(16); i++) {
      if (offset + 8 > end) return false;
      const command = u32(offset);
      const size = u32(offset + 4);
      if (size < 8 || offset + size > end) return false;
      if (command === 0x32 && size >= 24) macOS = u32(offset + 8) === 1;
      if (command === 0x24 && size >= 16) macOS = true;
      if (command === 0x80000028 && size >= 24) main = true;
      offset += size;
    }
    return macOS && main && offset === end;
  };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 8 || view.getUint32(0) !== 0xcafebabe) return thin(view);
  const count = view.getUint32(4);
  if (8 + 20 * count > bytes.byteLength) return false;
  for (let i = 0; i < count; i++) {
    const entry = 8 + 20 * i;
    if (view.getUint32(entry) !== cpu) continue;
    const offset = view.getUint32(entry + 8);
    const size = view.getUint32(entry + 12);
    return (
      offset + size <= bytes.byteLength &&
      thin(new DataView(bytes.buffer, bytes.byteOffset + offset, size))
    );
  }
  return false;
}

const decodeSdk = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      Version: Schema.String,
      CanonicalName: Schema.optionalKey(Schema.String),
    }),
  ),
);
const decodeSwiftSdk = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      targetTriples: Schema.Record(
        Schema.String,
        Schema.Struct({
          sdkRootPath: Schema.String,
          swiftResourcesPath: Schema.String,
        }),
      ),
    }),
  ),
);

const macSdk = Effect.fn("release.macSdk")(function* (sdk: string, swiftResources?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = path.join(sdk, "SDKSettings.json");
  if (!(yield* fs.exists(settings))) return undefined;
  const metadata = Option.getOrUndefined(decodeSdk(yield* fs.readFileString(settings)));
  if (
    !metadata ||
    !/^\d+(?:\.\d+)*$/.test(metadata.Version) ||
    Number.parseInt(metadata.Version, 10) < 26 ||
    (metadata.CanonicalName && !metadata.CanonicalName.startsWith("macosx")) ||
    !(yield* fs.exists(path.join(sdk, "usr/include/libproc.h"))) ||
    !(yield* fs.exists(path.join(sdk, "System/Library/Frameworks/Speech.framework")))
  )
    return undefined;
  const resources =
    swiftResources ??
    path.resolve(sdk, "../../../../..", "Toolchains/XcodeDefault.xctoolchain/usr/lib/swift");
  const hasResources = yield* fs.exists(path.join(resources, "macosx"));
  if (swiftResources && !hasResources) return undefined;
  return { root: sdk, version: metadata.Version, resources: hasResources ? resources : undefined };
});

const xtoolSdk = Effect.fn("release.xtoolSdk")(function* (arch: Arch) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  if (env.XDG_CONFIG_HOME && !path.isAbsolute(env.XDG_CONFIG_HOME)) return undefined;
  const swiftPM = env.XDG_CONFIG_HOME
    ? path.join(env.XDG_CONFIG_HOME, "swiftpm")
    : path.join(home, ".swiftpm");
  const bundle = path.join(swiftPM, "swift-sdks/darwin.artifactbundle");
  const manifest = path.join(bundle, "swift-sdk.json");
  if (!(yield* fs.exists(manifest))) return undefined;
  const triples = Option.getOrUndefined(
    decodeSwiftSdk(yield* fs.readFileString(manifest)),
  )?.targetTriples;
  const target = triples?.[arch === "arm64" ? "arm64-apple-macosx" : "x86_64-apple-macosx"];
  if (!target) return undefined;
  return yield* macSdk(
    path.resolve(bundle, target.sdkRootPath),
    path.resolve(bundle, target.swiftResourcesPath),
  );
});

const compile = Effect.fn("release.compileAppleHelpers")(function* (
  input: Input,
  sdk: NonNullable<Effect.Success<ReturnType<typeof macSdk>>>,
  work: string,
) {
  const { root, arch, log } = input;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const cpu = arch === "arm64" ? "arm64" : "x86_64";
  const rust = arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  const target = rust.replaceAll("-", "_");
  const deployment = "12.0";
  const options = {
    cwd: root,
    log,
    env: {
      SDKROOT: sdk.root,
      MACOSX_DEPLOYMENT_TARGET: deployment,
      [`CC_${target}`]: "clang",
      [`AR_${target}`]: "llvm-ar",
      [`CARGO_TARGET_${target.toUpperCase()}_LINKER`]: "clang",
      [`CARGO_TARGET_${target.toUpperCase()}_RUSTFLAGS`]: `-Clink-arg=--target=${cpu}-apple-macos${deployment} -Clink-arg=-fuse-ld=lld`,
    },
  };
  for (const [binary, deploymentTarget, sources] of [
    [
      "t3-apple-speech",
      "26.0",
      [
        "-parse-as-library",
        "native/apple-speech/AppleSpeech.swift",
        "native/apple-speech/AppleSpeechEngine.swift",
      ],
    ],
    [
      "ak-notch-island",
      "13.0",
      islandSources.map((name) => path.join(root, "native/notch-island", name)),
    ],
  ] as const) {
    yield* run(
      "swiftc",
      [
        "-O",
        "-swift-version",
        "5",
        "-target",
        `${cpu}-apple-macos${deploymentTarget}`,
        "-sdk",
        sdk.root,
        "-Xfrontend",
        "-enable-cross-import-overlays",
        "-use-ld=lld",
        "-module-cache-path",
        path.join(work, "modules"),
        ...(sdk.resources ? ["-resource-dir", sdk.resources] : []),
        ...sources,
        "-o",
        path.join(work, binary),
      ],
      options,
    );
  }
  yield* run(
    "clang",
    [
      "-std=c11",
      "-O2",
      "-target",
      `${cpu}-apple-macos${deployment}`,
      "-isysroot",
      sdk.root,
      "-fuse-ld=lld",
      "native/mac-modifier-pair/main.c",
      "-framework",
      "ApplicationServices",
      "-framework",
      "CoreFoundation",
      "-framework",
      "CoreGraphics",
      "-o",
      path.join(work, "t3-mac-modifier-pair"),
    ],
    options,
  );
  yield* run(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--jobs",
      "30",
      "--target",
      rust,
      "--manifest-path",
      "native/resource-monitor/Cargo.toml",
      "--target-dir",
      work,
    ],
    options,
  );
  yield* fs.rename(
    path.join(work, rust, "release/t3-resource-monitor"),
    path.join(work, "t3-resource-monitor"),
  );
  return `source build using macOS SDK ${sdk.version} at ${sdk.root} (monitor target ${deployment}, speech target 26.0, notch target 13.0)`;
});

const extract = Effect.fn("release.extractAppleHelpers")(function* (input: Input, work: string) {
  const { root, arch, log } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const image = `T3-Code-${version}-${arch}.dmg`;
  const release = path.join(root, "release", `personal-${version}`);
  const instructions = `Provide T3_FORK_MACOS_SDK or T3_FORK_MACOS_HELPERS_${arch.toUpperCase()}.`;
  if (!(yield* fs.exists(path.join(release, image)))) {
    return yield* new ReleaseError({ message: `Missing ${release}/${image}. ${instructions}` });
  }
  yield* run(
    "git",
    [
      "diff",
      "--quiet",
      "--no-ext-diff",
      "--no-textconv",
      source,
      "--",
      "native/apple-speech",
      "native/resource-monitor",
    ],
    { cwd: root, log, env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" } },
  ).pipe(
    Effect.tapError((cause) =>
      Effect.logError(`Cannot verify helper sources against ${source}. ${instructions}`, cause),
    ),
  );
  const manifest = path.join(work, "SHA256SUMS");
  yield* fs.writeFileString(manifest, `${images[arch]}  ${image}\n`);
  yield* run("sha256sum", ["--check", "--strict", manifest], { cwd: release, log });
  const cached = path.join(
    env.XDG_CACHE_HOME || path.join(home, ".cache"),
    "t3code/release/tools/bin/7z",
  );
  const sevenZip =
    env.T3_FORK_7Z || ((yield* fs.exists(cached)) ? cached : yield* resolveCommandPath("7zz"));
  yield* run(
    sevenZip ?? "7z",
    ["e", "-mmt=2", "-sns-", "-y", "-r", path.join(release, image), ...helpers],
    { cwd: work, log },
  ).pipe(
    Effect.tapError((cause) =>
      Effect.logError(
        `Cannot extract ${image}. Install 7-Zip with DMG and HFS support or set T3_FORK_7Z. See ${log}`,
        cause,
      ),
    ),
  );
  return `verified ${image} (SHA-256 ${images[arch]}) with helper sources matching ${source}`;
});

export const prepareApple = Effect.fn("release.prepareApple")(function* (input: Input) {
  const { arch, scratch, log } = input;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  const directory = path.resolve(scratch);
  const work = yield* fs.makeTempDirectoryScoped({ directory, prefix: `macos-build-${arch}-` });
  const explicit = input.requireSdk
    ? undefined
    : env[`T3_FORK_MACOS_HELPERS_${arch.toUpperCase()}`];
  let provenance: string;
  let hasIsland = false;
  if (explicit) {
    hasIsland = yield* fs.exists(path.join(explicit, "ak-notch-island"));
    provenance = `explicit helper directory ${path.resolve(explicit)}`;
  } else {
    const configured = input.requireSdk ? undefined : env.T3_FORK_MACOS_SDK || env.SDKROOT;
    const sdk = configured ? yield* macSdk(path.resolve(configured)) : yield* xtoolSdk(arch);
    if (!sdk && input.requireSdk) {
      return yield* new ReleaseError({
        message: `--xtool-sdk did not provide a usable macOS 26+ SDK for ${arch}. Check darwin.artifactbundle/swift-sdk.json, Swift resources, libproc.h and Speech.framework.`,
      });
    }
    if (!sdk && configured) {
      return yield* new ReleaseError({
        message: `Expected a macOS 26 or newer SDK at ${configured}. Check T3_FORK_MACOS_SDK and SDKROOT.`,
      });
    }
    if (!sdk) {
      provenance = yield* extract(input, work);
    } else {
      const selection = configured ? "configured" : "xtool";
      yield* fs.writeFileString(
        log,
        `[macOS ${arch}] Compiling against ${selection} SDK ${sdk.version} at ${sdk.root}\n`,
        { flag: "a", mode: 0o600 },
      );
      provenance = yield* compile(input, sdk, work).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            hasIsland = true;
          }),
        ),
        Effect.catch((cause) => {
          if (configured || input.requireSdk)
            return Effect.logError(
              `Could not compile macOS ${arch} helpers using ${selection} SDK ${sdk.version}. Check the Swift toolchain, ld64.lld and Rust Darwin target. See ${log}.`,
              cause,
            ).pipe(Effect.andThen(Effect.fail(cause)));
          return Effect.logWarning(
            `Could not use the installed Darwin SDK. See ${log}. Trying the verified ${version} helpers.`,
            cause,
          ).pipe(Effect.andThen(extract(input, work)));
        }),
      );
    }
  }
  const output = yield* fs.makeTempDirectory({ directory, prefix: `macos-helpers-${arch}-` });
  const hasModifierPair = explicit
    ? yield* fs.exists(path.join(explicit, "t3-mac-modifier-pair"))
    : hasIsland;
  const names = [
    ...helpers,
    ...(hasIsland ? ["ak-notch-island"] : []),
    ...(hasModifierPair ? ["t3-mac-modifier-pair"] : []),
  ];
  if (!hasIsland) {
    yield* Effect.logWarning(
      "Legacy macOS helpers omit the notch island. Supply a macOS SDK or include ak-notch-island in the helper directory to enable it.",
    );
  }
  for (const name of names) {
    const file = path.join(explicit || work, name);
    const data = yield* fs.readFile(file);
    if (!macExecutable(data, arch)) {
      return yield* new ReleaseError({
        message: `Expected a macOS ${arch} executable at ${file}.`,
      });
    }
    yield* fs.writeFile(path.join(output, name), data, { mode: 0o755 });
  }
  yield* fs.writeFileString(
    log,
    `[macOS ${arch}] Validated ${names.join(" and ")} from ${provenance}\n`,
    { flag: "a", mode: 0o600 },
  );
  return output;
}, Effect.scoped);
