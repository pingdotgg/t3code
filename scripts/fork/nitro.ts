import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { prepareAndroid } from "./android.ts";
import { ReleaseError, run } from "./run.ts";

const abis = ["arm64-v8a", "x86_64"] as const;

export const buildNitro = Effect.fn("release.buildNitro")(function* (input: {
  readonly root: string;
  readonly scratch: string;
  readonly output: string;
  readonly version: string;
  readonly log: string;
}) {
  const { version, output } = input;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const host = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const cache = path.join(host.XDG_CACHE_HOME || path.join(home, ".cache"), "t3code/release");
  const cachedSdk = path.join(cache, "nitro-sdk");
  const cachedJava = path.join(cache, "tools/jdk17");
  const java =
    host.T3_FORK_NITRO_JAVA_HOME ||
    ((yield* fs.exists(path.join(cachedJava, "bin/javac"))) ? cachedJava : host.JAVA_HOME);
  const { source, versionCode, sdk, options, inspect, sign } = yield* prepareAndroid({
    ...input,
    flavor: "nitro",
  });
  const androidHome =
    host.T3_FORK_NITRO_ANDROID_SDK || ((yield* fs.exists(cachedSdk)) ? cachedSdk : sdk);
  for (const required of [
    "platforms/android-36/android.jar",
    "ndk/29.0.14206865/source.properties",
    "cmake/3.22.1/bin/ninja",
  ]) {
    if (!(yield* fs.exists(path.join(androidHome, required)))) {
      return yield* new ReleaseError({
        message: `Missing ${androidHome}/${required}. Set T3_FORK_NITRO_ANDROID_SDK to a complete Nitro SDK.`,
      });
    }
  }
  const app = path.join(source, "apps/mobile-nitro");
  const android = path.join(app, "android");
  const ccache = yield* resolveCommandPath("ccache");
  const compileJobs = host.T3_FORK_NITRO_JOBS ?? "16";
  if (!/^(?:[1-9]|[12]\d|3[0-2])$/.test(compileJobs)) {
    return yield* new ReleaseError({
      message: "T3_FORK_NITRO_JOBS must be a number from 1 to 32.",
    });
  }
  const build = {
    ...options,
    env: {
      ...options.env,
      ...(java ? { JAVA_HOME: java, PATH: `${path.join(java, "bin")}:${options.env.PATH}` } : {}),
      ANDROID_HOME: androidHome,
      ANDROID_SDK_ROOT: androidHome,
      CMAKE_BUILD_PARALLEL_LEVEL: compileJobs,
      RAYON_NUM_THREADS: "30",
      GOMAXPROCS: "30",
      ...(ccache
        ? {
            CCACHE_DIR: path.join(cache, "android-nitro/ccache"),
            CCACHE_MAXSIZE: "5G",
            CCACHE_BASEDIR: source,
            CCACHE_COMPILERCHECK: "%compiler% -v",
            CMAKE_C_COMPILER_LAUNCHER: ccache,
            CMAKE_CXX_COMPILER_LAUNCHER: ccache,
          }
        : {}),
    },
  };
  yield* run(
    "pnpm",
    [
      "--filter",
      "@t3tools/mobile-nitro...",
      "--filter",
      "@t3tools/monorepo",
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--package-import-method=copy",
    ],
    build,
  );
  yield* run("pnpm", ["--filter", "@t3tools/mobile-nitro", "run", "prepare:native"], build);

  // The app signs release builds with the debug key by default. Its terminal source set
  // also contributes 32-bit libraries for ABIs with no matching Nitro runtime.
  yield* fs.writeFileString(
    path.join(android, "app/build.gradle.kts"),
    `
android {
  defaultConfig { ndk { abiFilters += listOf("arm64-v8a", "x86_64") } }
  buildTypes.named("release") { signingConfig = null }
}
`,
    { flag: "a" },
  );
  // Gradle invokes Ninja directly. Keep Hermes compilation bounded in the private pnpm copy.
  const cmake = path.join(app, "node_modules/nitro-ui-runtime/android/CMakeLists.txt");
  yield* fs.writeFileString(
    cmake,
    `set_property(GLOBAL PROPERTY JOB_POOLS compile=${compileJobs} link=1)
set(CMAKE_JOB_POOL_COMPILE compile)
set(CMAKE_JOB_POOL_LINK link)
${yield* fs.readFileString(cmake)}`,
  );

  yield* run(
    path.join(android, "gradlew"),
    [
      "--no-daemon",
      "--max-workers=30",
      "--build-cache",
      "--console=plain",
      "-Pkotlin.compiler.execution.strategy=in-process",
      `-PnitroVersionCode=${versionCode}`,
      `-PnitroVersionName=${version}`,
      `-PnitroUIAbis=${abis.join(",")}`,
      ":app:assembleRelease",
    ],
    { ...build, cwd: android },
  );
  const unsigned = path.join(android, "app/build/outputs/apk/release/app-release-unsigned.apk");
  const badging = yield* inspect("aapt", ["dump", "badging", unsigned]);
  const files = new Set((yield* inspect("aapt", ["list", unsigned])).split("\n"));
  if (
    !badging.includes(
      `name='com.akcode.nitro' versionCode='${versionCode}' versionName='${version}'`,
    ) ||
    !badging.includes("application-label:'AK Code'") ||
    badging.includes("application-debuggable") ||
    !badging.includes("native-code: 'arm64-v8a' 'x86_64'") ||
    !files.has("assets/main.js") ||
    !abis.every(
      (abi) =>
        files.has(`lib/${abi}/libNitroUIRuntime.so`) && files.has(`lib/${abi}/libghostty-vt.so`),
    )
  ) {
    return yield* new ReleaseError({
      message: "Nitro APK identity, version, architectures or embedded app check failed.",
    });
  }
  return yield* sign(unsigned, path.resolve(output, `AK-Code-Nitro-${version}-android.apk`));
}, Effect.scoped);
