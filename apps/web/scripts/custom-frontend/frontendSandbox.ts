// oxlint-disable effecttsgo/node-builtin-import -- A plain Node CLI for the maintainer's machine, outside the Effect runtime.
/**
 * Try installing and updating like a new user: docs/custom-frontend/updating.md#try-it-yourself.
 * The app's real updater must never run here: it would open the copy again without its own HOME,
 * on the person's real data. So the feed is a mock, and asking it for the download swaps the app.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

const REPO = NodePath.resolve(import.meta.dirname, "../../../..");
const APP_NAME = "T3 Code (Nightly).app";
const ROOT = NodePath.join(NodeOS.homedir(), "Library/Caches/Better T3 Sandbox");
const HOME = NodePath.join(ROOT, "home");
const STATE = NodePath.join(ROOT, "state");
const APP = NodePath.join(ROOT, "app", APP_NAME);
const NEXT_APP = NodePath.join(ROOT, "next", APP_NAME);
const BUILD = NodePath.join(ROOT, "build");
const PACKED = NodePath.join(ROOT, "packed");
const SERVICE_PORT = 5744;
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

process.env.T3CODE_CUSTOM_FRONTEND_STATE = STATE;
process.env.T3CODE_CUSTOM_FRONTEND_PORT = String(SERVICE_PORT);
process.env.T3CODE_CUSTOM_FRONTEND_SIGNING_KEY = NodePath.join(ROOT, "key/signing-key.pem");
const { keygen, pack } = await import("./frontendPublish.ts");
const { compareVersions, releaseTag, signRelease } = await import("./frontendRelease.ts");
const { refreshStandard } = await import("./frontendSwitch.ts");

const say = (text: string) => console.log(`\n${text}`);
const run = (command: string, args: ReadonlyArray<string>, options = {}) =>
  NodeChildProcess.execFileSync(command, args, { encoding: "utf8", ...options });
const plist = (app: string) => NodePath.join(app, "Contents/Info.plist");
const versionOf = (app: string) =>
  run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", plist(app)]).trim();
/** APFS clones, so copies of the app take no extra space. */
const clone = (from: string, to: string) => {
  NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
  run("/bin/cp", ["-Rc", from, to]);
};

const option = (name: string) => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const nextSource = option("--next");
const readyBuild = option("--build");

say("Preparing the sandbox…");
NodeFS.mkdirSync(ROOT, { recursive: true });
for (const name of NodeFS.readdirSync(ROOT)) {
  NodeFS.rmSync(NodePath.join(ROOT, name), { recursive: true, force: true });
}
// The app would otherwise find the person's real agents and offer to update them.
NodeFS.mkdirSync(NodePath.join(HOME, ".t3/userdata"), { recursive: true });
NodeFS.writeFileSync(
  NodePath.join(HOME, ".t3/userdata/settings.json"),
  JSON.stringify({ enableProviderUpdateChecks: false }),
);
NodeFS.writeFileSync(NodePath.join(HOME, ".bash_profile"), `export PATH=${SYSTEM_PATH}\n`);
clone(process.env.T3CODE_APP ?? NodePath.join("/Applications", APP_NAME), APP);
clone(nextSource ?? APP, NEXT_APP);
const version = versionOf(APP);
if (!nextSource) {
  // The same app under the next version number.
  const next = version.replace(/\d+$/, (run) => String(Number(run) + 1));
  run("/usr/bin/plutil", [
    "-replace",
    "CFBundleShortVersionString",
    "-string",
    next,
    plist(NEXT_APP),
  ]);
  // Changing the version breaks T3's signature, so the copy gets a local one.
  run("/usr/bin/codesign", ["--force", "--sign", "-", NEXT_APP], { stdio: "ignore" });
}
const nextVersion = versionOf(NEXT_APP);
if (compareVersions(nextVersion, version) <= 0) {
  throw new Error(`${nextVersion} is not newer than ${version}`);
}

if (readyBuild) clone(readyBuild, BUILD);
else {
  say("Building Better T3 from this checkout (about half a minute)…");
  // Its warnings only show when it fails, as part of the error.
  run("vp", ["build", "--outDir", BUILD, "--emptyOutDir"], {
    cwd: NodePath.join(REPO, "apps/web"),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
// The page asks the helper on a fixed port, which the real one already uses.
for (const file of NodeFS.readdirSync(NodePath.join(BUILD, "assets"))) {
  if (!file.endsWith(".js")) continue;
  const path = NodePath.join(BUILD, "assets", file);
  const text = NodeFS.readFileSync(path, "utf8");
  if (text.includes("127.0.0.1:5734")) {
    NodeFS.writeFileSync(path, text.replaceAll("127.0.0.1:5734", `127.0.0.1:${SERVICE_PORT}`));
  }
}
const publicKey = NodePath.join(ROOT, "key/release-key.pub");
NodeFS.mkdirSync(NodePath.dirname(publicKey), { recursive: true });
keygen(publicKey);
const privateKey = NodeFS.readFileSync(process.env.T3CODE_CUSTOM_FRONTEND_SIGNING_KEY, "utf8");
NodeFS.mkdirSync(STATE, { recursive: true });
NodeFS.writeFileSync(NodePath.join(STATE, "config"), `APP=${APP.replace(/[ ()]/g, "\\$&")}\n`);
refreshStandard();
const packed = pack(BUILD, PACKED, version, "0".repeat(40), []);
NodeFS.rmSync(STATE, { recursive: true, force: true });

/** What is "on GitHub": the description of the build for each version. */
const published = new Map<string, string>();
let latest = "";
let builds = 0;
function publish(appVersion: string) {
  builds++;
  const changes = Array.from({ length: builds }, (_, index) => `Sandbox build ${builds - index}`);
  // Only the first version's archive may lean on the app's own files.
  const archive = appVersion === version ? packed.archive : (packed.complete ?? packed.archive);
  const commit = String(builds).padStart(40, "0");
  const release = { ...packed, appVersion, commit, sequence: Date.now(), changes, archive };
  latest = signRelease(release, privateKey);
  published.set(releaseTag(appVersion), latest);
  say(`Published "Sandbox build ${builds}" for T3 Code ${appVersion}.`);
}

let app: NodeChildProcess.ChildProcess | undefined;
let service: NodeChildProcess.ChildProcess | undefined;
let updating = false;
let isOffered = false;

const server = NodeHttp.createServer((request, response) => {
  const path = decodeURIComponent((request.url ?? "").split("?")[0] ?? "");
  const name = NodePath.basename(path);
  if (path === "/nightly-mac.yml") {
    // Better T3's own button shows only while T3 Code has no update.
    const offered = isOffered ? nextVersion : versionOf(APP);
    const file = `T3-Code-${offered}-arm64.zip`;
    response.end(
      `version: ${offered}\nfiles:\n  - url: ${file}\n    sha512: AAAA\n    size: 240000000\n` +
        `path: ${file}\nsha512: AAAA\nreleaseDate: '${new Date().toISOString()}'\n` +
        `releaseNotes: |\n  - The sandbox's own T3 Code update.\n`,
    );
  } else if (path.endsWith(".zip")) {
    // Someone pressed the app's update button.
    void updateApp();
  } else if (path === "/releases/latest/download/latest.json" && latest) response.end(latest);
  else if (name === "latest.json" && published.has(NodePath.basename(NodePath.dirname(path)))) {
    response.end(published.get(NodePath.basename(NodePath.dirname(path))));
  } else if (name.endsWith(".xz") && NodeFS.existsSync(NodePath.join(PACKED, name))) {
    NodeFS.createReadStream(NodePath.join(PACKED, name)).pipe(response);
  } else response.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as NodeNet.AddressInfo;

/** Only what a login shell would have, so nothing of the T3 Code running this leaks in. */
const cleanEnv = {
  HOME,
  PATH: SYSTEM_PATH,
  USER: NodeOS.userInfo().username,
  LOGNAME: NodeOS.userInfo().username,
  SHELL: "/bin/bash",
  TMPDIR: NodeOS.tmpdir(),
  LANG: "en_US.UTF-8",
};

function openApp() {
  const binary = run("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", plist(APP)]);
  // The sandbox HOME has no keychain, and macOS would offer to reset it.
  const args = ["--use-mock-keychain", ...(process.env.T3CODE_SANDBOX_APP_ARGS?.split(" ") ?? [])];
  app = NodeChildProcess.spawn(NodePath.join(APP, "Contents/MacOS", binary.trim()), args, {
    env: {
      ...cleanEnv,
      T3CODE_HOME: NodePath.join(HOME, ".t3"),
      T3CODE_DESKTOP_MOCK_UPDATES: "true",
      T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: String(port),
    },
    stdio: ["ignore", NodeFS.openSync(NodePath.join(ROOT, "app.log"), "a"), "ignore"],
  });
}

async function stop(child: NodeChildProcess.ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  await exited;
  clearTimeout(timer);
}

function startService() {
  const log = NodeFS.openSync(NodePath.join(ROOT, "service.log"), "a");
  service = NodeChildProcess.spawn(
    NodePath.join(STATE, "better-t3"),
    [NodePath.join(STATE, "service/apps/web/scripts/custom-frontend/service.ts")],
    {
      env: {
        ...cleanEnv,
        T3CODE_CUSTOM_FRONTEND_STATE: STATE,
        T3CODE_CUSTOM_FRONTEND_PORT: String(SERVICE_PORT),
      },
      stdio: ["ignore", log, log],
    },
  );
}

async function updateApp() {
  if (updating || versionOf(APP) === nextVersion) return;
  updating = true;
  say(`Updating T3 Code to ${nextVersion}, as its own updater does…`);
  await stop(app);
  NodeFS.renameSync(APP, NodePath.join(ROOT, "previous.app"));
  const swapped = Date.now();
  const watcher = NodeFS.watch(STATE, (_event, name) => {
    if (name !== "installed.json") return;
    watcher.close();
    say(`Better T3 followed ${((Date.now() - swapped) / 1000).toFixed(1)} s after the new app.`);
  });
  NodeFS.renameSync(NEXT_APP, APP);
  openApp();
  updating = false;
}

publish(version);
say("Installing Better T3 with get.sh…");
NodeFS.cpSync(publicKey, NodePath.join(ROOT, "source/scripts/custom-frontend/release-key.pub"));
for (const path of [
  "scripts/custom-frontend/uninstall.sh",
  "apps/web/vite/githubContributionsData.ts",
  ...["frontendDownload", "frontendRelease", "frontendSwitch", "service"].map(
    (name) => `apps/web/scripts/custom-frontend/${name}.ts`,
  ),
]) {
  NodeFS.cpSync(NodePath.join(REPO, path), NodePath.join(ROOT, "source", path));
}
// Not synchronous: it downloads from the server above.
const installer = NodeChildProcess.spawn("/bin/bash", [`${REPO}/scripts/custom-frontend/get.sh`], {
  env: {
    ...cleanEnv,
    T3CODE_APP: APP,
    T3CODE_SOURCE: NodePath.join(ROOT, "source"),
    T3CODE_RELEASES: `http://127.0.0.1:${port}/releases/download`,
    T3CODE_CUSTOM_FRONTEND_STATE: STATE,
    T3CODE_CUSTOM_FRONTEND_PORT: String(SERVICE_PORT),
  },
  stdio: ["ignore", "inherit", "inherit"],
});
const exitCode = await new Promise((resolve) => installer.once("exit", resolve));
if (exitCode !== 0) throw new Error("get.sh failed (see above)");
startService();
run("/usr/bin/pbcopy", [], { input: NodePath.join(STATE, "frontend") });
openApp();

const help = `The sandbox app is open, next to your real one. The folder is on the clipboard:
View → Use Custom Frontend…, ⌘V, Trust and Use. Then type a letter and press Return:

  b  a newer Better T3 comes out: its button appears at the bottom right of the sidebar
  u  T3 Code and Better T3 both have an update: press T3 Code's own update button
  l  T3 Code has an update, but Better T3 is late: do the same, then b brings Better T3
  a  open the app again, after quitting it
  q  quit, and delete the sandbox`;
say(help);

async function quit() {
  await Promise.all([stop(app), stop(service)]);
  server.closeAllConnections();
  server.close();
  // Otherwise t3code:// links could look for the deleted copy.
  const register =
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
  NodeChildProcess.spawnSync(register, ["-u", APP]);
  NodeFS.rmSync(ROOT, { recursive: true, force: true });
  say("Deleted the sandbox.");
  process.exit(0);
}
process.on("SIGINT", () => void quit());
process.on("SIGTERM", () => void quit());

const input = NodeReadline.createInterface({ input: process.stdin });
input.on("line", async (line) => {
  const key = line.trim().toLowerCase();
  if (key === "b") {
    publish(versionOf(APP));
    // A restart makes it look now rather than within 10 minutes.
    await stop(service);
    startService();
  } else if (key === "u" || key === "l") {
    isOffered = true;
    if (key === "u") publish(nextVersion);
    say("The app looks for updates when it opens, so it opens again now.");
    await Promise.all([stop(app), stop(service)]);
    startService();
    openApp();
  } else if (key === "a") {
    await stop(app);
    openApp();
  } else if (key === "q") await quit();
  else say(help);
});
