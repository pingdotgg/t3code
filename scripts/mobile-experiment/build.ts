// oxlint-disable effecttsgo/node-builtin-import -- host-side automation over plain processes and files.
/**
 * Turns two commits into installable test apps. Every commit is built in its own disposable checkout,
 * which is the only place the recorder is added. Two caches make this fast: `shells` holds native
 * builds by their fingerprint, and `bundles` holds the JS of each commit. Commits whose native side
 * is the same share one app that holds both bundles.
 */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { CACHE, REPO, acquireLock, cached, exec, git, hash, hashFolder, log } from "./system.ts";

const RECORDER = NodePath.join(import.meta.dirname, "recorder");
const DEV_APP_ID = "com.t3tools.t3code.dev";
export const SEPARATE_APP_ID = "com.t3tools.t3code.experiment";

/** The team whose wildcard profile signs the separate app on a real iPhone. */
const APPLE_TEAM = NodeProcess.env.T3_EXPERIMENT_APPLE_TEAM;

/** What the app is built for. `ios` is a real iPhone and `ios-simulator` a simulator. */
export type Target = "android" | "ios" | "ios-simulator";

/** One side of the comparison. */
export interface Arm {
  readonly name: "a" | "b";
  /** As the user wrote it. */
  readonly spec: string;
  readonly commit: string;
  readonly variant: string;
}

export interface App {
  readonly directory: string;
  /** The APK or .app. */
  readonly file: string;
  readonly target: Target;
  readonly appId: string;
  readonly shell: string;
  /** Bundle ids, in the order the recorder numbers them. */
  readonly bundles: ReadonlyArray<string>;
}

/** Where an arm runs: which app, and which bundle in it. */
export interface Build {
  readonly arm: Arm;
  readonly app: App;
  readonly bundle: number;
}

/** `<ref>` or `<ref>:<variant>`. `.` is the working tree with its uncommitted changes. */
export async function resolveArm(name: "a" | "b", spec: string): Promise<Arm> {
  const [ref, variant = ""] = spec.split(":") as [string, string?];
  const commit =
    ref === "." ? await commitWorkingTree() : await git("rev-parse", "--verify", `${ref}^{commit}`);
  return { name, spec, commit, variant };
}

/** Commits the working tree through an index of its own, so the real index and branch stay put. */
async function commitWorkingTree(): Promise<string> {
  const index = NodePath.join(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-index-")), "i");
  const env = { ...NodeProcess.env, GIT_INDEX_FILE: index };
  const run = async (...args: string[]) => (await exec("git", args, { cwd: REPO, env })).trim();
  await run("read-tree", "HEAD");
  await run("add", "--all");
  const tree = await run("write-tree");
  NodeFS.rmSync(NodePath.dirname(index), { recursive: true });
  if (tree === (await git("rev-parse", "HEAD^{tree}"))) return git("rev-parse", "HEAD");
  // Fixed dates give the same files the same commit, so they are built once.
  const identity = { NAME: "experiment", EMAIL: "experiment@localhost", DATE: "2000-01-01T00:00Z" };
  for (const [key, value] of Object.entries(identity)) {
    Object.assign(env, { [`GIT_AUTHOR_${key}`]: value, [`GIT_COMMITTER_${key}`]: value });
  }
  return run("commit-tree", tree, "-p", "HEAD", "-m", "mobile:experiment working tree");
}

const KEPT_CHECKOUTS = 6;

/** A checkout of `commit` with its dependencies. The same one serves later builds and hosts. */
export async function checkout(commit: string): Promise<string> {
  const root = NodePath.join(CACHE, "checkouts");
  const directory = NodePath.join(root, commit.slice(0, 12));
  const ready = NodePath.join(directory, ".t3/experiment-ready");
  const release = await acquireLock("checkouts", `pid ${NodeProcess.pid}`);
  try {
    if (!NodeFS.existsSync(ready)) {
      log(`checkout ${commit.slice(0, 12)}: installing`);
      // Left by an install that failed or was stopped.
      NodeFS.rmSync(directory, { recursive: true, force: true });
      await git("worktree", "prune");
      await git("worktree", "add", "--detach", directory, commit);
      await exec("vp", ["i", "--frozen-lockfile", "--", "--yes"], {
        cwd: directory,
        logFile: NodePath.join(CACHE, "logs", `install-${commit.slice(0, 12)}.log`),
      });
      NodeFS.mkdirSync(NodePath.dirname(ready), { recursive: true });
    }
    NodeFS.writeFileSync(ready, "");
    const stale = NodeFS.readdirSync(root)
      .map((name) => NodePath.join(root, name))
      .filter((path) => NodeFS.existsSync(NodePath.join(path, ".t3/experiment-ready")))
      .map((path) => ({
        path,
        usedAt: NodeFS.statSync(NodePath.join(path, ".t3/experiment-ready")).mtimeMs,
      }))
      .toSorted((left, right) => right.usedAt - left.usedAt)
      .slice(KEPT_CHECKOUTS);
    // A day covers every run, and its hosts use the checkout for as long as it lasts.
    for (const { path, usedAt } of stale) {
      if (NodeFS.statSync(ready).mtimeMs - usedAt > 86_400_000)
        await git("worktree", "remove", "--force", path);
    }
    return directory;
  } finally {
    release();
  }
}

/** Changes a file of the checkout once, and fails when the place it looks for is gone. */
function edit(file: string, marker: string, change: (text: string) => string) {
  const text = NodeFS.readFileSync(file, "utf8");
  if (text.includes(marker)) return;
  const next = change(text);
  if (!next.includes(marker))
    throw new Error(`Could not add the recorder to ${file}. This commit's file looks different.`);
  NodeFS.writeFileSync(file, next);
}

const recorderSources = () =>
  NodeFS.readdirSync(RECORDER).filter((name) => name.endsWith(".ts") && !name.includes(".test."));

function addRecorder(root: string, bundle: string) {
  const app = NodePath.join(root, "apps/mobile");
  const folder = NodePath.join(app, "src/recorder");
  NodeFS.mkdirSync(folder, { recursive: true });
  for (const name of recorderSources())
    NodeFS.copyFileSync(NodePath.join(RECORDER, name), NodePath.join(folder, name));
  NodeFS.writeFileSync(
    NodePath.join(folder, "identity.ts"),
    `export const BUNDLE = "${bundle}";\n`,
  );
  const index = NodePath.join(app, "index.ts");
  // First, so it can age the credentials that launch-reads-entry reads.
  edit(index, "./src/recorder/early", (text) =>
    text.replace(/^import /mu, 'import "./src/recorder/early";\nimport '),
  );
  edit(index, "./src/recorder/start", (text) =>
    text.replace(
      /^import .* from "\.\/src\/startup";$/mu,
      (line) => `import "./src/recorder/start";\n${line}`,
    ),
  );
  // Home's list and a split layout's sidebar both call this once their rows are laid out.
  edit(NodePath.join(app, "src/features/home/home-launch-splash.ts"), "__t3Experiment", (text) =>
    text.replace(
      "export const settleLaunchSplashHomeRows = homeRows.settle;",
      `export const settleLaunchSplashHomeRows = () => {
  globalThis.__t3Experiment.record("rows");
  homeRows.settle();
};`,
    ),
  );
}

/**
 * This worktree's public settings as one file. A later line wins, as `.env.local` does. Read once, so an
 * edit during a build cannot give the two commits different settings.
 */
const SETTINGS = ((): string => {
  const [own, local] = [".env", ".env.local"].map((name) => NodePath.join(REPO, name));
  const base = NodeFS.existsSync(own!) ? own! : NodePath.join(REPO, ".env.example");
  return [base, ...(NodeFS.existsSync(local!) ? [local!] : [])]
    .map((file) => NodeFS.readFileSync(file, "utf8"))
    .join("\n");
})();

const BUILD_ENV = {
  APP_VARIANT: "development",
  CI: "1",
  EXPO_NO_GIT_STATUS: "1",
  LANG: "en_US.UTF-8",
  NODE_OPTIONS: "--max-old-space-size=8192",
  // A downloaded update would replace the bundle being measured.
  T3CODE_MOBILE_UPDATES_ENABLED: "0",
  // Store builds set the version themselves; without one the phone refuses a downgrade.
  T3CODE_MOBILE_VERSION: "3.0.0",
};
const buildEnv = (separate: boolean): NodeJS.ProcessEnv => {
  const sdk = androidSdk();
  return {
    ...NodeProcess.env,
    ...BUILD_ENV,
    ...(sdk === null ? {} : { ANDROID_HOME: sdk }),
    // Both commits must be built with the same settings.
    ...Object.fromEntries(
      Object.keys(NodeProcess.env)
        .filter((name) => /^(?:EXPO_PUBLIC_|T3CODE_)/u.test(name) && !(name in BUILD_ENV))
        .map((name) => [name, undefined]),
    ),
    // The app's own way to another id. It also leaves out what needs the real one: push, widgets, sharing.
    ...(separate
      ? { T3CODE_IOS_PERSONAL_TEAM: "1", T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: SEPARATE_APP_ID }
      : {}),
  };
};
const settingsHash = () => hash(JSON.stringify(BUILD_ENV), SETTINGS);

export function androidSdk(): string | null {
  const home = NodeOS.homedir();
  return (
    [
      NodeProcess.env.ANDROID_HOME,
      NodePath.join(home, "Library/Android/sdk"),
      NodePath.join(home, "Android/Sdk"),
    ].find((path) => path && NodeFS.existsSync(NodePath.join(path, "platform-tools"))) ?? null
  );
}

interface BundleInfo {
  readonly id: string;
  /** Images and fonts live in the native app, so bundles can share one only when this matches. */
  readonly assets: string;
}

/** The commit's JS as Hermes bytecode, compiled as the release build does. */
async function buildBundle(arm: Arm, options: ShellOptions, root: string) {
  const platform = options.target === "android" ? "android" : "ios";
  const tree = await git("rev-parse", `${arm.commit}^{tree}`);
  // The code that builds it counts too, so a changed compiler flag never finds an old bundle.
  const recipe = [buildBundle, addRecorder].map(String).join();
  const id = hash(
    tree,
    platform,
    String(options.separate),
    recipe,
    settingsHash(),
    ...recorderHashInputs(),
  );
  const directory = await cached(
    NodePath.join(CACHE, "bundles", id),
    `bundle ${arm.name} (${arm.commit.slice(0, 9)})`,
    async (out) => {
      addRecorder(root, id);
      const app = NodePath.join(root, "apps/mobile");
      const require = NodeModule.createRequire(NodePath.join(app, "package.json"));
      const reactNative = NodeModule.createRequire(require.resolve("react-native/package.json"));
      const source = NodePath.join(out, "bundle.js");
      const assets = NodePath.join(out, "assets");
      NodeFS.mkdirSync(assets);
      await exec(
        NodeProcess.execPath,
        [
          NodePath.join(NodePath.dirname(require.resolve("expo/package.json")), "bin/cli"),
          "export:embed",
          "--entry-file",
          NodePath.join(app, "index.ts"),
          "--platform",
          platform,
          "--dev",
          "false",
          "--minify",
          "false",
          "--bundle-output",
          source,
          "--assets-dest",
          assets,
        ],
        {
          cwd: app,
          env: buildEnv(options.separate),
          logFile: NodePath.join(CACHE, "logs", `bundle-${id}.log`),
        },
      );
      const hermesc = NodePath.join(
        NodePath.dirname(reactNative.resolve("hermes-compiler/package.json")),
        "hermesc",
        NodeProcess.platform === "darwin" ? "osx-bin" : "linux64-bin",
        "hermesc",
      );
      const bytecode = NodePath.join(out, "bundle.hbc");
      await exec(
        hermesc,
        [
          "-emit-binary",
          "-max-diagnostic-width=80",
          "-O",
          "-w",
          // Android's default, which moves debug data out of the bytecode.
          ...(platform === "android" ? ["-output-source-map"] : []),
          "-out",
          bytecode,
          source,
        ],
        // Over a minute on a fast machine.
        { timeoutMs: 900_000 },
      );
      const info: BundleInfo = { id, assets: hashFolder(assets) };
      NodeFS.writeFileSync(NodePath.join(out, "bundle.json"), JSON.stringify(info));
    },
  );
  const info = readJson<BundleInfo>(NodePath.join(directory, "bundle.json"));
  return { ...info, directory };
}

const recorderHashInputs = () =>
  recorderSources().map((name) => NodeFS.readFileSync(NodePath.join(RECORDER, name)));
const readJson = <A>(file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8")) as A;

/** The fingerprint that decides whether a store build needs new native code. */
async function nativeFingerprint(
  root: string,
  platform: "ios" | "android",
  separate: boolean,
): Promise<string> {
  const script = `const f = require("expo/fingerprint");
    f.createFingerprintAsync(process.cwd(), {
      platforms: ["${platform}"], silent: true, ignorePaths: ["android/**", "ios/**"],
    }).then((result) => console.log("fingerprint=" + result.hash));`;
  const output = await exec(NodeProcess.execPath, ["--eval", script], {
    cwd: NodePath.join(root, "apps/mobile"),
    env: buildEnv(separate),
  });
  const found = /fingerprint=(\w+)/u.exec(output)?.[1];
  if (found === undefined) throw new Error("Expo did not return a native fingerprint.");
  return found;
}

export interface ShellOptions {
  readonly target: Target;
  /** Android architectures. The Moto e15 needs `armeabi-v7a`. */
  readonly abis: ReadonlyArray<string>;
  /** Installs beside T3 Code Dev instead of over it. */
  readonly separate: boolean;
}

/** The native app with the recorder linked in. Its own JS is replaced later. */
async function buildShell(options: ShellOptions, root: string, assets: string) {
  const { target, abis, separate } = options;
  const platform = target === "android" ? "android" : "ios";
  const native = NodePath.join(RECORDER, platform);
  const id = hash(
    await nativeFingerprint(root, platform, separate),
    assets,
    target,
    platform === "android" ? abis.toSorted().join() : "",
    separate ? `separate ${APPLE_TEAM}` : "",
    settingsHash(),
    String(buildShell),
    hashFolder(native),
  );
  const directory = await cached(
    NodePath.join(CACHE, "shells", id),
    `native ${target} app`,
    async (out) => {
      const app = NodePath.join(root, "apps/mobile");
      const logs = (name: string) => NodePath.join(CACHE, "logs", `${name}-${id}.log`);
      const step = (name: string, program: string, args: string[], cwd: string) =>
        exec(program, args, { cwd, env: buildEnv(separate), logFile: logs(name) });
      await step(
        "prebuild",
        NodePath.join(app, "node_modules/.bin/expo"),
        ["prebuild", "--clean", "--platform", platform, "--no-install"],
        app,
      );
      if (platform === "android") await buildAndroid(NodePath.join(app, "android"), out, step);
      else await buildIos(NodePath.join(app, "ios"), out, step);
    },
  );
  return { id, directory };

  type Step = (name: string, program: string, args: string[], cwd: string) => Promise<string>;

  async function buildAndroid(project: string, out: string, step: Step) {
    // A copy, because Gradle writes its output beside the sources, and those are hashed above.
    NodeFS.cpSync(native, NodePath.join(project, "t3-recorder"), { recursive: true });
    edit(
      NodePath.join(project, "settings.gradle"),
      ":t3-recorder",
      (text) => `${text}\ninclude ':t3-recorder'\n`,
    );
    edit(
      NodePath.join(project, "app/build.gradle"),
      ":t3-recorder",
      (text) =>
        `${separate ? text.replace(DEV_APP_ID_IN_GRADLE, `$1'${SEPARATE_APP_ID}'`) : text}\n` +
        "dependencies { implementation project(':t3-recorder') }\n",
    );
    const main = NodePath.join(
      project,
      "app/src/main/java",
      DEV_APP_ID.replaceAll(".", "/"),
      "MainApplication.kt",
    );
    edit(main, "experiment.Recorder", (text) =>
      text.replace(
        "context = applicationContext,",
        "context = applicationContext,\n      jsBundleAssetPath = com.t3tools.experiment.Recorder.bundle,",
      ),
    );
    await step(
      "gradle",
      NodePath.join(project, "gradlew"),
      [
        ":app:assembleRelease",
        `-PreactNativeArchitectures=${abis.join(",")}`,
        "--console=plain",
        "--no-daemon",
      ],
      project,
    );
    NodeFS.copyFileSync(
      NodePath.join(project, "app/build/outputs/apk/release/app-release.apk"),
      NodePath.join(out, "app.apk"),
    );
    NodeFS.copyFileSync(
      NodePath.join(project, "app/debug.keystore"),
      NodePath.join(out, "debug.keystore"),
    );
  }

  async function buildIos(project: string, out: string, step: Step) {
    edit(NodePath.join(project, "Podfile"), "T3Recorder", (text) =>
      text.replace(
        "use_expo_modules!\n",
        `use_expo_modules!\n  pod 'T3Recorder', :path => '${native}'\n`,
      ),
    );
    if (separate) {
      // Push and links from the web need a profile made for this app. Without them, a wildcard one will do.
      NodeFS.writeFileSync(
        NodePath.join(project, "T3CodeDev/T3CodeDev.entitlements"),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>keychain-access-groups</key>
<array><string>$(AppIdentifierPrefix)${SEPARATE_APP_ID}</string></array>
</dict></plist>
`,
      );
    }
    await step("pods", "pod", ["install"], project);
    const settings = NodeFS.readFileSync(
      NodePath.join(project, "T3CodeDev.xcodeproj/project.pbxproj"),
      "utf8",
    );
    // Prebuild names the team on the app only, and its extensions are signed too.
    const team =
      (separate ? APPLE_TEAM : undefined) ?? /DEVELOPMENT_TEAM = (\w+);/u.exec(settings)?.[1];
    const derived = NodePath.join(root, ".t3/DerivedData");
    await step(
      "xcodebuild",
      "xcodebuild",
      [
        "-workspace",
        "T3CodeDev.xcworkspace",
        "-scheme",
        "T3CodeDev",
        "-configuration",
        "Release",
        "-derivedDataPath",
        derived,
        ...(target === "ios"
          ? [
              "-destination",
              "generic/platform=iOS",
              // Without this, signing uses the profiles that exist and registers nothing with Apple.
              ...(separate ? [] : ["-allowProvisioningUpdates"]),
              "CODE_SIGN_STYLE=Automatic",
              `DEVELOPMENT_TEAM=${team}`,
            ]
          : ["-destination", "generic/platform=iOS Simulator", "ARCHS=arm64"]),
        "build",
      ],
      project,
    );
    const products = `Release-${target === "ios" ? "iphoneos" : "iphonesimulator"}`;
    await exec("cp", [
      "-Rc",
      NodePath.join(derived, "Build/Products", products, "T3CodeDev.app"),
      NodePath.join(out, "App.app"),
    ]);
    // Several GB, and a cached native app never needs it again.
    NodeFS.rmSync(derived, { recursive: true, force: true });
  }
}

const DEV_APP_ID_IN_GRADLE = /(applicationId\s*=?\s*)['"]com\.t3tools\.t3code\.dev['"]/u;

/** Puts the bundles into a copy of the native app and signs it again. */
async function assemble(
  options: ShellOptions,
  shell: { readonly id: string; readonly directory: string },
  bundles: ReadonlyArray<{ readonly id: string; readonly directory: string }>,
): Promise<App> {
  const { target } = options;
  const id = hash(shell.id, String(assemble), ...bundles.map((bundle) => bundle.id));
  const label = JSON.stringify({ shell: shell.id });
  const directory = await cached(NodePath.join(CACHE, "apps", id), "app", async (out) => {
    if (target === "android") {
      const sdk = androidSdk();
      if (sdk === null) throw new Error("No Android SDK found. Set ANDROID_HOME.");
      const tools = NodeFS.readdirSync(NodePath.join(sdk, "build-tools")).toSorted().at(-1)!;
      const tool = (name: string) => NodePath.join(sdk, "build-tools", tools, name);
      const assets = NodePath.join(out, "assets");
      const apk = NodePath.join(out, "unsigned.apk");
      NodeFS.mkdirSync(assets);
      NodeFS.copyFileSync(NodePath.join(shell.directory, "app.apk"), apk);
      NodeFS.writeFileSync(NodePath.join(assets, "t3-experiment.json"), label);
      for (const [index, bundle] of bundles.entries())
        NodeFS.copyFileSync(
          NodePath.join(bundle.directory, "bundle.hbc"),
          NodePath.join(
            assets,
            index === 0 ? "index.android.bundle" : `index-${index}.android.bundle`,
          ),
        );
      // Stored, not compressed: Hermes maps the bytecode straight from the APK.
      await exec("zip", ["-q", "-0", "-r", apk, "assets"], { cwd: out });
      await exec(tool("zipalign"), ["-P", "16", "-f", "4", apk, NodePath.join(out, "aligned.apk")]);
      await exec(tool("apksigner"), [
        "sign",
        "--ks",
        NodePath.join(shell.directory, "debug.keystore"),
        "--ks-pass",
        "pass:android",
        "--ks-key-alias",
        "androiddebugkey",
        "--key-pass",
        "pass:android",
        "--out",
        NodePath.join(out, "app.apk"),
        NodePath.join(out, "aligned.apk"),
      ]);
      for (const name of ["assets", "unsigned.apk", "aligned.apk"])
        NodeFS.rmSync(NodePath.join(out, name), { recursive: true });
      return;
    }
    const source = NodePath.join(shell.directory, "App.app");
    const app = NodePath.join(out, "App.app");
    await exec("cp", ["-Rc", source, app]);
    NodeFS.writeFileSync(NodePath.join(app, "t3-experiment.json"), label);
    for (const [index, bundle] of bundles.entries())
      NodeFS.copyFileSync(
        NodePath.join(bundle.directory, "bundle.hbc"),
        NodePath.join(app, index === 0 ? "main.jsbundle" : `main-${index}.jsbundle`),
      );
    if (target === "ios-simulator") {
      await exec("codesign", ["--force", "--sign", "-", app]);
      return;
    }
    const details = await exec("/bin/sh", ["-c", 'codesign -dvv "$1" 2>&1', "sh", source]);
    const identity = /^Authority=(Apple Development.*)$/mu.exec(details)?.[1];
    if (identity === undefined) throw new Error(`${source} has no development signature.`);
    const entitlements = NodePath.join(out, "entitlements.plist");
    await exec("codesign", ["-d", "--entitlements", entitlements, "--xml", source]);
    await exec("codesign", [
      "--force",
      "--sign",
      identity,
      "--entitlements",
      entitlements,
      "--generate-entitlement-der",
      app,
    ]);
    await exec("codesign", ["--verify", "--deep", "--strict", app]);
  });
  return {
    directory,
    file: NodePath.join(directory, target === "android" ? "app.apk" : "App.app"),
    target,
    appId: options.separate ? SEPARATE_APP_ID : DEV_APP_ID,
    shell: shell.id,
    bundles: bundles.map((bundle) => bundle.id),
  };
}

/** Builds both arms. They share one app, and so need no install between runs, when they can. */
export async function build(arms: ReadonlyArray<Arm>, options: ShellOptions): Promise<Build[]> {
  const release = await acquireLock("build", `pid ${NodeProcess.pid}`);
  try {
    const sides = [];
    for (const arm of arms) {
      const root = await checkout(arm.commit);
      NodeFS.writeFileSync(NodePath.join(root, ".env"), SETTINGS);
      const bundle = await buildBundle(arm, options, root);
      // The fingerprint and the native build read the checkout with its recorder import in it.
      addRecorder(root, bundle.id);
      sides.push({ arm, bundle, shell: await buildShell(options, root, bundle.assets) });
    }
    const shells = [...new Map(sides.map((side) => [side.shell.id, side.shell])).values()];
    const builds: Build[] = [];
    for (const shell of shells) {
      const mine = sides.filter((side) => side.shell.id === shell.id);
      // Two variants of one commit are the same bundle.
      const bundles = [...new Map(mine.map(({ bundle }) => [bundle.id, bundle])).values()];
      const app = await assemble(options, shell, bundles);
      for (const { arm, bundle } of mine)
        builds.push({ arm, app, bundle: app.bundles.indexOf(bundle.id) });
    }
    return builds.toSorted((left, right) => left.arm.name.localeCompare(right.arm.name));
  } finally {
    release();
  }
}
