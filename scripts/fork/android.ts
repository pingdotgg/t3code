import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ReleaseError, run } from "./run.ts";

// Android accepts updates to the first personal Preview APK only from this certificate.
const previewSigner = "77d71c4f283d3d74f85999d4d29b9ef6b19d74fdbeaf5afaa72a166c6d1dce39";
const firstCode = 2_026_122_601;

interface AndroidInput {
  readonly root: string;
  readonly version: string;
  readonly scratch: string;
  readonly log: string;
}

export const prepareAndroid = Effect.fn("release.prepareAndroid")(function* (
  input: AndroidInput & { readonly flavor: "preview" | "nitro" },
) {
  const { root, version, scratch, log } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const host = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const sdk = host.ANDROID_HOME || host.ANDROID_SDK_ROOT || path.join(home, "Android/Sdk");
  const tool = (name: string) => path.join(sdk, "build-tools/37.0.0", name);
  const key = path.join(home, ".t3-fork-signing/preview.p12");
  const passwordFile = path.join(home, ".t3-fork-signing/preview.pass");
  const cache = path.join(
    host.XDG_CACHE_HOME || path.join(home, ".cache"),
    "t3code/release",
    input.flavor === "nitro" ? "android-nitro" : "android",
  );
  const work = yield* fs.makeTempDirectoryScoped({ directory: scratch, prefix: "apk-" });
  const source = path.join(work, "src");

  // Minutes since the first release day leave room below Google Play's 2,100,000,000 limit.
  const minutes = Math.floor(((yield* Clock.currentTimeMillis) - Date.UTC(2026, 11, 26)) / 60_000);
  const versionCode = Number(host.T3_FORK_ANDROID_VERSION_CODE ?? firstCode + 1 + minutes);
  if (!Number.isInteger(versionCode) || versionCode <= firstCode || versionCode > 2_100_000_000) {
    return yield* new ReleaseError({
      message: "Set T3_FORK_ANDROID_VERSION_CODE to an integer from 2026122602 to 2100000000.",
    });
  }
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version))
    return yield* new ReleaseError({ message: "Invalid Android release version." });
  for (const required of [key, passwordFile, tool("apksigner"), tool("zipalign"), tool("aapt")]) {
    if (!(yield* fs.exists(required)))
      return yield* new ReleaseError({ message: `Missing Android build input ${required}` });
  }
  yield* fs.makeDirectory(cache, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(source);
  const env: Record<string, string> = {
    HOME: cache,
    PATH: host.PATH ?? "",
    ...(host.JAVA_HOME ? { JAVA_HOME: host.JAVA_HOME } : {}),
    LANG: "C.UTF-8",
    CI: "1",
    TMPDIR: work,
    ANDROID_HOME: sdk,
    GRADLE_USER_HOME: path.join(cache, ".gradle"),
    JAVA_TOOL_OPTIONS: `-Duser.home="${cache}" -Djava.io.tmpdir="${work}" -XX:ActiveProcessorCount=4`,
  };
  const options = { cwd: source, log, env, extendEnv: false };

  // Signing tools read the password file themselves. Their diagnostics stay out of the build log.
  const inspect = Effect.fn("release.androidTool")(function* (
    name: string,
    args: readonly string[],
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(tool(name), args, { cwd: work, env, stdin: "ignore", stderr: "ignore" }),
    );
    const text = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
    const code = yield* child.exitCode;
    if (code !== 0)
      return yield* new ReleaseError({
        message: `Android ${name} ${args[0]} exited with ${code}.`,
      });
    return text;
  }, Effect.scoped);

  const sign = Effect.fn("release.signAndroid")(function* (unsigned: string, destination: string) {
    const signed = path.join(work, "signed.apk");
    yield* inspect("apksigner", [
      "sign",
      "--ks",
      key,
      "--ks-pass",
      `file:${passwordFile}`,
      "--v4-signing-enabled",
      "false",
      "--out",
      signed,
      unsigned,
    ]);
    const verification = yield* inspect("apksigner", [
      "verify",
      "--verbose",
      "--print-certs",
      signed,
    ]);
    if (!verification.includes(`certificate SHA-256 digest: ${previewSigner}`))
      return yield* new ReleaseError({
        message: "Android signer does not match the first personal Preview APK.",
      });
    yield* inspect("zipalign", ["-c", "-P", "16", "4", signed]);
    yield* fs.copyFile(signed, destination);
    return destination;
  });

  const archive = path.join(work, "src.tar");
  yield* run("git", ["archive", "--output", archive, "HEAD", "--", ".", ":(exclude).repos"], {
    ...options,
    cwd: root,
  });
  yield* run("tar", ["-xf", archive], options);
  yield* fs.remove(archive);
  return { versionCode, work, source, sdk, options, inspect, sign };
});

export const buildAndroid = Effect.fn("release.buildAndroid")(function* (
  input: AndroidInput & { readonly output: string },
) {
  const { version, output } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { source, versionCode, inspect, sign, options } = yield* prepareAndroid({
    ...input,
    flavor: "preview",
  });
  const mobile = path.join(source, "apps/mobile");
  const android = path.join(mobile, "android");
  yield* run(
    "pnpm",
    [
      "--filter",
      "@t3tools/mobile...",
      "--filter",
      "@t3tools/monorepo",
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--package-import-method=copy",
    ],
    options,
  );
  // This package silently omits syntax highlighting without its vendored grammars.
  // Its other postinstall step downloads an iOS-only math framework.
  const markdown = path.join(mobile, "node_modules/react-native-enriched-markdown");
  const grammars = path.join(markdown, "cpp/highlight");
  yield* run(
    "node",
    [
      path.join(markdown, "vendor-grammars.mjs"),
      "--from-npm",
      "--vendor-dir",
      path.join(grammars, "vendor"),
      "--manifest",
      path.join(grammars, "grammar-versions.json"),
    ],
    options,
  );
  if (!(yield* fs.exists(path.join(grammars, "vendor/grammars/.stamp"))))
    return yield* new ReleaseError({ message: "Missing native Markdown highlighting grammars." });
  const connect = (yield* fs.readFileString(path.join(source, ".env.example")))
    .split("\n")
    .filter((line) =>
      /^T3CODE_(?:CLERK_(?:PUBLISHABLE_KEY|JWT_TEMPLATE|CLI_OAUTH_CLIENT_ID)|RELAY_URL)=/.test(
        line,
      ),
    );
  yield* fs.writeFileString(path.join(source, ".env"), connect.join("\n"));
  const config = path.join(mobile, "app.config.ts");
  yield* fs.writeFileString(
    config,
    (yield* fs.readFileString(config)).replace(
      "export default config;",
      `export default { ...config, updates: {enabled: false, checkAutomatically: "NEVER"}, android: { ...config.android, versionCode: ${versionCode} } };`,
    ),
  );
  const buildEnv = {
    ...options.env,
    NODE_ENV: "production",
    NODE_OPTIONS: "--max-old-space-size=4096",
    APP_VARIANT: "preview",
    T3CODE_MOBILE_VERSION: version,
    T3CODE_MOBILE_UPDATES_ENABLED: "0",
    MOBILE_VERSION_POLICY: "appVersion",
    EXPO_NO_TELEMETRY: "1",
    EXPO_NO_GIT_STATUS: "1",
    EXPO_NO_DOTENV: "1",
  };
  yield* run(
    path.join(mobile, "node_modules/.bin/expo"),
    ["prebuild", "--platform", "android", "--no-install"],
    { ...options, env: buildEnv, cwd: mobile },
  );
  const gradleFile = path.join(android, "app/build.gradle");
  // Expo's generated release build defaults to debug signing. Only sign the verified unsigned output.
  yield* fs.writeFileString(
    gradleFile,
    `
android.buildTypes.release.signingConfig = null
extensions.getByType(com.facebook.react.ReactExtension).extraPackagerArgs.addAll(["--max-workers", "2"])
`,
    { flag: "a" },
  );
  yield* run(
    path.join(android, "gradlew"),
    [
      "--no-daemon",
      "--max-workers=2",
      "--build-cache",
      "--console=plain",
      "-Pkotlin.compiler.execution.strategy=in-process",
      "-PreactNativeArchitectures=arm64-v8a,armeabi-v7a",
      ":app:assembleRelease",
    ],
    { ...options, env: buildEnv, cwd: android },
  );

  const unsigned = path.join(android, "app/build/outputs/apk/release/app-release-unsigned.apk");
  const badging = yield* inspect("aapt", ["dump", "badging", unsigned]);
  const manifest = yield* inspect("aapt", ["dump", "xmltree", unsigned, "AndroidManifest.xml"]);
  const entries = yield* inspect("aapt", ["list", unsigned]);
  if (
    !badging.includes(
      `name='com.t3tools.t3code.preview' versionCode='${versionCode}' versionName='${version}'`,
    ) ||
    badging.includes("application-debuggable") ||
    !badging.includes("native-code: 'arm64-v8a' 'armeabi-v7a'") ||
    !manifest.includes('"t3code-preview"') ||
    manifest.includes("expo.modules.updates.EXPO_UPDATE_URL") ||
    !/expo\.modules\.updates\.ENABLED[^\n]*\n[^\n]*\b0x0\b/.test(manifest) ||
    !/^assets\/index\.android\.bundle$/m.test(entries)
  ) {
    return yield* new ReleaseError({
      message:
        "Android Preview package, version, architectures, offline updates or embedded bundle check failed.",
    });
  }
  const apk = path.join(output, `T3-Code-Preview-${version}-android.apk`);
  return yield* sign(unsigned, apk);
}, Effect.scoped);
