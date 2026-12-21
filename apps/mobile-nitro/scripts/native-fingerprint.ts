// oxlint-disable effecttsgo/node-builtin-import -- a build step script, not app code.
// Hashes the inputs that decide the native app, so a binary built for one hash runs any checkout
// with the same hash: JavaScript changes keep it, native changes do not. It reads tracked and
// untracked files that git does not ignore, and needs no installed dependencies:
//   node scripts/native-fingerprint.ts <ios|android>
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type NativePlatform = "ios" | "android";

const app = "apps/mobile-nitro";

// Native sources outside the app that it links, copies or compiles. Symlinks under Modules/ are
// followed, so only what is reached another way is listed here.
const sharedInputs = [
  `${app}/app.json`,
  `${app}/Modules`,
  // A Debug app draws imported SVGs from the resources its build packaged, by content hash.
  // The dev server sends bitmaps and fonts itself.
  `:(glob)${app}/src/**/*.svg`,
  "patches/nitro-*",
  // Modules/T3Markdown/scripts/vendor.sh unpacks these into the module.
  "apps/mobile/deps/react-native-enriched-markdown-*",
  "apps/mobile/assets/link-icons",
  "apps/mobile/assets/file-icons",
  "apps/mobile/assets/context-chip-icons",
];
const platformInputs: Record<NativePlatform, ReadonlyArray<string>> = {
  ios: [`${app}/ios`],
  android: [
    `${app}/android`,
    // android/app/build.gradle.kts and Modules/T3Terminal/android/nitro-ui.cmake.
    "apps/mobile/modules/t3-terminal/android/src/main/jniLibs",
    // Modules/T3Platform/android/nitro-ui.gradle.
    "apps/mobile/modules/t3-agent-notifications/android/src/shared",
    "native/libghostty-vt/include",
  ],
};
// A module's other platform never reaches this platform's binary.
const otherPlatform: Record<NativePlatform, RegExp> = {
  ios: /\/Modules\/[^/]+\/android\//,
  android: /\/Modules\/[^/]+\/(?:ios\/|Package\.swift$)/,
};

// Xcode writes its resolved package pins and workspace state here during a build.
const buildState = /\.xcodeproj\/project\.xcworkspace\//;

function hashFile(path: string) {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");
}

function* walk(directory: string, relative: string): Generator<[string, string]> {
  const entries = NodeFS.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const name = entry.name;
    const absolute = NodePath.join(directory, name);
    const key = `${relative}/${name}`;
    if (entry.isDirectory() || (entry.isSymbolicLink() && NodeFS.statSync(absolute).isDirectory()))
      yield* walk(absolute, key);
    else yield [key, hashFile(absolute)];
  }
}

/** One hash for every file under a directory, by relative path and content. */
export function hashTree(directory: string): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const [key, content] of walk(directory, "")) hash.update(`${key}\0${content}\n`);
  return hash.digest("hex");
}

function listFiles(repo: string, pathspecs: ReadonlyArray<string>): ReadonlyArray<string> {
  return NodeChildProcess.execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspecs],
    { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);
}

export function nativeFingerprint(platform: NativePlatform, repo: string): string {
  const realRepo = NodeFS.realpathSync(repo);
  const entries = new Map<string, string>();
  const addEntry = (file: string, key: string, visited: Set<string>) => {
    const absolute = NodePath.join(repo, file);
    // A tracked file deleted from the working tree is listed but gone.
    const info = NodeFS.statSync(absolute, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory()) {
      entries.set(key, hashFile(absolute));
      return;
    }
    const realTarget = NodeFS.realpathSync(absolute);
    if (visited.has(realTarget)) return;
    const targetRelative = NodePath.relative(realRepo, realTarget);
    // A linked directory inside the repo is listed through git, so its ignore rules apply.
    if (
      NodeFS.lstatSync(absolute).isSymbolicLink() &&
      targetRelative !== ".." &&
      !targetRelative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(targetRelative)
    ) {
      const target = targetRelative.split(NodePath.sep).join("/");
      visited.add(realTarget);
      for (const nested of listFiles(repo, [target])) {
        if (nested.startsWith(`${target}/`)) {
          addEntry(nested, `${key}/${nested.slice(target.length + 1)}`, visited);
        }
      }
      visited.delete(realTarget);
      return;
    }
    for (const [suffix, hash] of walk(absolute, key)) entries.set(suffix, hash);
  };
  const visited = new Set([realRepo]);
  for (const file of listFiles(repo, [...sharedInputs, ...platformInputs[platform]])) {
    if (otherPlatform[platform].test(`/${file}`) || buildState.test(file)) continue;
    addEntry(file, file, visited);
  }
  // The resolved versions and patches of the Nitro UI and Hermes packages, whose native sources
  // compile into the app. Other dependencies are JavaScript.
  const lockfile = NodeFS.readFileSync(NodePath.join(repo, "pnpm-lock.yaml"), "utf8");
  const packages = lockfile.split("\n").filter((line) => /nitro|hermes/i.test(line));
  const hash = NodeCrypto.createHash("sha256").update(`nitro-native-v1\0${platform}\0`);
  for (const key of [...entries.keys()].sort()) hash.update(`${key}\0${entries.get(key)}\n`);
  hash.update(packages.join("\n"));
  return hash.digest("hex");
}

if (import.meta.main) {
  const platform = process.argv[2];
  if (platform !== "ios" && platform !== "android") {
    console.error("Usage: node scripts/native-fingerprint.ts <ios|android>");
    process.exitCode = 1;
  } else {
    console.log(nativeFingerprint(platform, NodePath.resolve(import.meta.dirname, "../../..")));
  }
}
