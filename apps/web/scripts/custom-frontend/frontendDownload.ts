// oxlint-disable effecttsgo/node-builtin-import -- A plain Node module for the user's machine, outside the Effect runtime.
/**
 * Keeps a downloaded Better T3 in step with the installed T3 Code app. When the app updates and no
 * matching build is out yet, the build in place stays on until it is. Only someone who has no build
 * at all sees the standard frontend meanwhile.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  type Archive,
  changesSince,
  compareVersions,
  DESCRIPTOR,
  type Manifest,
  openRelease,
  type Release,
  releaseTag,
  sha256,
} from "./frontendRelease.ts";
import {
  appPath,
  installCustom,
  installedVersion,
  locationOf,
  readConfig,
  readMode,
  refreshStandard,
  replaceDir,
  RESUME_FILE,
  STATE_DIR,
  use,
} from "./frontendSwitch.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const WATCH_MS = 10_000;
/** After the app was replaced: several events arrive together. */
const SETTLE_MS = 200;
const CHECK_MS = 10 * 60_000;
/** A reload the person didn't ask for waits until they have been away this long. */
const IDLE_SECONDS = 120;
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;

const INSTALLED_FILE = NodePath.join(STATE_DIR, "installed.json");
const AUTO_UPDATE_OFF_FILE = NodePath.join(STATE_DIR, "auto-update-off");
const PUBLIC_KEY_FILE = NodePath.join(STATE_DIR, "release-key.pub");
const SERVICE_DIR = NodePath.join(STATE_DIR, "service");
/** The build for the T3 Code update on offer, fetched while the person still uses the old one. */
const AHEAD_DIR = NodePath.join(STATE_DIR, "ahead");
const LOCK = NodePath.join(STATE_DIR, "update.lock");

const log = (message: string) => console.log(`[${new Date().toISOString()}] [update] ${message}`);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function readText(file: string): string | null {
  try {
    return NodeFS.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

export function readInstalled(): Release | null {
  try {
    return JSON.parse(readText(INSTALLED_FILE) ?? "null") as Release | null;
  } catch {
    return null;
  }
}

export const autoUpdate = () => !NodeFS.existsSync(AUTO_UPDATE_OFF_FILE);
export function setAutoUpdate(on: boolean) {
  if (on) NodeFS.rmSync(AUTO_UPDATE_OFF_FILE, { force: true });
  else NodeFS.writeFileSync(AUTO_UPDATE_OFF_FILE, "");
}

function notify(message: string) {
  if (readConfig("NOTIFY") === "0") return;
  const script =
    'on run argv\ndisplay notification (item 1 of argv) with title "Better T3"\nend run';
  NodeChildProcess.execFile("/usr/bin/osascript", ["-e", script, message], () => {});
}

async function personIsAway(): Promise<boolean> {
  try {
    const { stdout } = await execFile("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
    const idle = /"HIDIdleTime" = (\d+)/.exec(stdout)?.[1];
    return idle === undefined || Number(idle) / 1e9 >= IDLE_SECONDS;
  } catch {
    return true;
  }
}

/** The lock update.sh uses too: a folder holding its owner's PID. */
function acquireLock(): boolean {
  const take = () => {
    try {
      NodeFS.mkdirSync(LOCK);
      NodeFS.writeFileSync(NodePath.join(LOCK, "pid"), `${process.pid}\n`);
      return true;
    } catch {
      return false;
    }
  };
  if (take()) return true;
  const owner = Number(readText(NodePath.join(LOCK, "pid")));
  // Without a PID, its owner may still be writing it.
  if (!owner) return false;
  try {
    process.kill(owner, 0);
    return false;
  } catch {
    NodeFS.rmSync(LOCK, { recursive: true, force: true });
    return take();
  }
}

/** `folder` is a release's tag, or `../latest/download` for the newest one. */
async function download(folder: string, name: string, timeoutMs: number) {
  const base = readConfig("RELEASES");
  if (!base) throw new Error("No RELEASES address in the config");
  const url = new URL(`${folder}/${name}`, `${base}/`);
  // GitHub can cache a redirect to the previous descriptor even with no-store.
  if (name === DESCRIPTOR && url.hostname === "github.com") {
    url.searchParams.set("check", String(Date.now()));
  }
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Downloading ${name} failed with status ${response.status}`);
  return response;
}

async function findRelease(appVersion: string): Promise<Release | null> {
  const response = await download(releaseTag(appVersion), DESCRIPTOR, 20_000);
  if (!response) return null;
  return openRelease(
    await response.text(),
    NodeFS.readFileSync(PUBLIC_KEY_FILE, "utf8"),
    appVersion,
  );
}

/**
 * The newest build made for an earlier T3 Code, if it is closer than the one in place. One made for
 * a later app could need what this one lacks.
 */
async function findEarlierRelease(
  appVersion: string,
  installed: Release | null,
): Promise<Release | null> {
  const response = await download("../latest/download", DESCRIPTOR, 20_000);
  if (!response) return null;
  const key = NodeFS.readFileSync(PUBLIC_KEY_FILE, "utf8");
  const release = openRelease(await response.text(), key);
  if (installed && compareVersions(release.appVersion, installed.appVersion) <= 0) return null;
  if (compareVersions(release.appVersion, appVersion) > 0) {
    if (installed) return null;
    throw new Error(
      `Better T3 needs T3 Code ${release.appVersion} or newer, and this Mac has ${appVersion}. Update T3 Code first.`,
    );
  }
  return release;
}

function inside(directory: string, relative: string): string {
  const resolved = NodePath.resolve(directory, relative);
  if (!resolved.startsWith(directory + NodePath.sep)) throw new Error(`Unsafe path ${relative}`);
  return resolved;
}

async function fetchArchive(release: Release, { name, sha256: expected, size }: Archive) {
  if (size > MAX_ARCHIVE_BYTES || name !== NodePath.basename(name)) {
    throw new Error("The build's archive is not acceptable");
  }
  const intact = (bytes: Uint8Array) => bytes.length === size && sha256(bytes) === expected;
  const ahead = NodePath.join(AHEAD_DIR, name);
  if (NodeFS.existsSync(ahead)) {
    const bytes = NodeFS.readFileSync(ahead);
    if (intact(bytes)) return bytes;
  }
  const response = await download(releaseTag(release.appVersion), name, 10 * 60_000);
  if (!response) throw new Error("The build's archive is missing");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!intact(bytes)) throw new Error("The download is damaged");
  return bytes;
}

let fetchingAhead: Promise<void> | undefined;

/** With this, Better T3 is ready before the updated T3 Code opens its window. */
function fetchAhead(release: Release) {
  const file = NodePath.join(AHEAD_DIR, release.archive.name);
  if (fetchingAhead || NodeFS.existsSync(file)) return;
  fetchingAhead = fetchArchive(release, release.archive)
    .then((bytes) => {
      NodeFS.rmSync(AHEAD_DIR, { recursive: true, force: true });
      NodeFS.mkdirSync(AHEAD_DIR, { recursive: true });
      NodeFS.writeFileSync(`${file}.part`, bytes);
      NodeFS.renameSync(`${file}.part`, file);
    })
    .catch((error: unknown) => log(`Couldn't download ahead: ${messageOf(error)}`))
    .finally(() => {
      fetchingAhead = undefined;
    });
}

async function installRelease({ release, archive: archived, appVersion }: Found) {
  const work = NodeFS.mkdtempSync(NodePath.join(STATE_DIR, "download."));
  try {
    // An update pressed right away finds the early download still running.
    await fetchingAhead;
    const bytes = await fetchArchive(release, archived);
    const archive = NodePath.join(work, "archive");
    const unpacked = NodePath.join(work, "unpacked");
    NodeFS.writeFileSync(archive, bytes);
    NodeFS.mkdirSync(unpacked);
    await execFile("/usr/bin/tar", ["-xJf", archive, "-C", unpacked]);

    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(unpacked, "manifest.json"), "utf8"),
    ) as Manifest;
    const build = NodePath.join(work, "build");
    const standard = locationOf("standard");
    for (const [path, file] of Object.entries(manifest.files)) {
      const target = inside(build, path);
      const source = inside(file.shared ? standard : NodePath.join(unpacked, "files"), path);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      // An APFS clone, so files shared with the app take no extra space.
      NodeFS.copyFileSync(source, target, NodeFS.constants.COPYFILE_FICLONE);
      if (sha256(await NodeFS.promises.readFile(target)) !== file.sha256) {
        throw new Error(`${path} doesn't match the published build`);
      }
    }
    if (installedVersion() !== appVersion) throw new Error("T3 Code changed meanwhile");
    installCustom(build, true);
    NodeFS.writeFileSync(INSTALLED_FILE, `${JSON.stringify(release)}\n`);
    log(`Installed ${release.commit.slice(0, 10)} for ${release.appVersion}`);
    NodeFS.rmSync(AHEAD_DIR, { recursive: true, force: true });
    await updateHelper(NodePath.join(unpacked, "helper"));
  } finally {
    NodeFS.rmSync(work, { recursive: true, force: true });
  }
}

const listFiles = (directory: string) =>
  NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => NodePath.relative(directory, NodePath.join(entry.parentPath, entry.name)))
    .sort();

let restartNeeded = false;

/** Replaces this service when the build brings a new one, after proving the new one starts. */
async function updateHelper(next: string) {
  const current = listFiles(SERVICE_DIR);
  const incoming = listFiles(next);
  const same =
    current.join("\n") === incoming.join("\n") &&
    incoming.every((file) =>
      NodeFS.readFileSync(NodePath.join(next, file)).equals(
        NodeFS.readFileSync(NodePath.join(SERVICE_DIR, file)),
      ),
    );
  if (same) return;
  try {
    const service = NodePath.join(next, "apps/web/scripts/custom-frontend/service.ts");
    await execFile(process.execPath, [service, "--check"], { timeout: 30_000 });
    replaceDir(SERVICE_DIR, next);
    restartNeeded = true;
    log("Updated the background helper");
  } catch (error) {
    log(`Kept the current helper: ${messageOf(error)}`);
  }
}

const BUSY = "Another update is running.";
const INSTALLED = "Installed the latest Better T3.";
const UP_TO_DATE = "Better T3 is up to date.";

let lastCheck: { readonly appVersion: string; readonly at: number } | undefined;
interface Found {
  readonly release: Release;
  /** Everything, when `release` is for an earlier T3 Code and the app can't supply the rest. */
  readonly archive: Archive;
  /** The installed app it was found for. */
  readonly appVersion: string;
}

async function find(appVersion: string, installed: Release | null): Promise<Found | null> {
  const exact = await findRelease(appVersion);
  if (exact) return { release: exact, archive: exact.archive, appVersion };
  const earlier = await findEarlierRelease(appVersion, installed);
  return earlier?.complete ? { release: earlier, archive: earlier.complete, appVersion } : null;
}

/** Found, but waiting for the person to step away. */
let waiting: Found | undefined;
/** The app version already announced as needing a manual update. */
let announced: string | undefined;

/** Returns what happened, for the command line. */
export async function update({
  force = false,
  isAway = personIsAway,
}: { readonly force?: boolean; readonly isAway?: () => Promise<boolean> } = {}): Promise<string> {
  if (!acquireLock()) return BUSY;
  try {
    const appVersion = installedVersion();
    if (appVersion === null) throw new Error("Can't read the version of T3 Code");
    refreshStandard();

    const hasBuild = () => NodeFS.existsSync(NodePath.join(locationOf("custom"), "index.html"));
    const matches = () => hasBuild() && readInstalled()?.appVersion === appVersion;
    // The window has only just opened again after the app's own update.
    const appChanged = lastCheck?.appVersion !== appVersion;
    let outcome = UP_TO_DATE;
    const due = force || appChanged || Date.now() - (lastCheck?.at ?? 0) >= CHECK_MS;
    if (waiting?.appVersion !== appVersion) waiting = undefined;
    if ((due || waiting) && (force || autoUpdate())) {
      try {
        if (due) lastCheck = { appVersion, at: Date.now() };
        // `waiting` changes only once the answer is known, so the sidebar's button never flickers.
        const installed = hasBuild() ? readInstalled() : null;
        const found = due ? await find(appVersion, installed) : (waiting ?? null);
        const newer = !matches() || (found?.release.sequence ?? 0) > (installed?.sequence ?? 0);
        if (found === null) outcome = `No Better T3 build for T3 Code ${appVersion} yet.`;
        if (!found || !newer) waiting = undefined;
        else {
          const reloads = hasBuild() && readMode() === "custom" && (matches() || !appChanged);
          if (reloads && !force && !(await isAway())) {
            waiting = found;
            return "An update waits until you're away.";
          }
          // After a failure the person can press the button again. By itself it retries later.
          if (!force) waiting = undefined;
          await installRelease(found);
          waiting = undefined;
          outcome =
            found.release.appVersion === appVersion
              ? INSTALLED
              : `Installed Better T3 for T3 Code ${found.release.appVersion}. The one for ${appVersion} follows by itself.`;
          if (NodeFS.existsSync(RESUME_FILE)) {
            notify("Better T3 is ready. Press ⇧⌘F, or it returns when you step away.");
          }
        }
      } catch (error) {
        outcome = `Couldn't update: ${messageOf(error)}`;
        log(outcome);
      }
    }

    if (hasBuild()) {
      if (NodeFS.existsSync(RESUME_FILE) && (force || (await isAway()))) use("custom");
    } else if (readMode() === "custom") {
      use("standard");
      NodeFS.writeFileSync(RESUME_FILE, "");
      log(`The standard frontend stands in for ${appVersion}`);
    }
    if (!matches() && !autoUpdate() && announced !== appVersion) {
      announced = appVersion;
      notify("T3 Code was updated. Run t3-frontend update to update Better T3 too.");
    }
    return outcome;
  } finally {
    NodeFS.rmSync(LOCK, { recursive: true, force: true });
    const label = readConfig("SERVICE_LABEL");
    if (restartNeeded && label) {
      restartNeeded = false;
      const args = ["kickstart", "-k", `gui/${process.getuid?.()}/${label}`];
      // The window that asked for this update still gets its answer from this process.
      setTimeout(() => NodeChildProcess.execFile("/bin/launchctl", args), 1_000);
    }
  }
}

interface UpdateDetails {
  readonly changes: ReadonlyArray<string>;
  readonly url: string | null;
}

/** For the sidebar's update button. Matches apps/web/src/state/betterT3Update.ts. */
export interface UpdateStatus {
  /** A build that waits for the person: pressing the button installs it now. */
  readonly ready: UpdateDetails | null;
  /** Better T3 for the T3 Code update on offer. `details` is null until its build is out. */
  readonly next: { readonly downloaded?: boolean; readonly details: UpdateDetails | null } | null;
}

function detailsOf(release: Release): UpdateDetails {
  const installed = readInstalled();
  const repository = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?=\/releases\/)/.exec(
    readConfig("RELEASES") ?? "",
  )?.[0];
  const page = installed
    ? `compare/${installed.commit}...${release.commit}`
    : `commits/${release.commit}`;
  return {
    changes: changesSince(release, installed),
    url: repository ? `${repository}/${page}` : null,
  };
}

let nextCheck:
  | { readonly appVersion: string; readonly at: number; readonly release: Promise<Release | null> }
  | undefined;

/** `nextAppVersion` is the T3 Code update the app offers, if any. */
export async function updateStatus(nextAppVersion: string | null): Promise<UpdateStatus> {
  const installed = installedVersion();
  const ready = waiting?.appVersion === installed ? waiting.release : undefined;
  let next: UpdateStatus["next"] = null;
  if (nextAppVersion !== null && nextAppVersion !== installed && autoUpdate()) {
    if (nextCheck?.appVersion !== nextAppVersion || Date.now() - nextCheck.at >= CHECK_MS) {
      const release = findRelease(nextAppVersion).catch(() => null);
      nextCheck = { appVersion: nextAppVersion, at: Date.now(), release };
    }
    const release = await nextCheck.release;
    if (release) fetchAhead(release);
    next = release
      ? {
          details: detailsOf(release),
          downloaded: NodeFS.existsSync(NodePath.join(AHEAD_DIR, release.archive.name)),
        }
      : { details: null };
  }
  return { ready: ready ? detailsOf(ready) : null, next };
}

/** The sidebar's button. Throws with the reason when nothing could be installed. */
export async function installNow() {
  let outcome = await update({ force: true });
  // The timer's own check holds the lock for a moment.
  for (let tries = 0; outcome === BUSY && tries < 40; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    outcome = await update({ force: true });
  }
  if (!outcome.startsWith("Installed") && outcome !== UP_TO_DATE) throw new Error(outcome);
}

/**
 * Reads one small file every 10 s and asks GitHub every 10 minutes. A T3 Code update replaces the
 * app in its folder, which is noticed at once, so Better T3 follows before the window opens.
 */
export function watchForUpdates() {
  let lastError = "";
  const run = async () => {
    try {
      await update();
      lastError = "";
    } catch (error) {
      // The app is being replaced, or gone: say it once and keep trying.
      if (messageOf(error) !== lastError) log((lastError = messageOf(error)));
    }
  };
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let changed = false;
  const check = async () => {
    if (running) return;
    running = true;
    changed = false;
    clearTimeout(timer);
    await run();
    running = false;
    timer = setTimeout(check, changed ? SETTLE_MS : WATCH_MS);
  };
  const app = appPath();
  try {
    NodeFS.watch(NodePath.dirname(app), (_event, name) => {
      if (name !== NodePath.basename(app)) return;
      changed = true;
      if (running) return;
      clearTimeout(timer);
      timer = setTimeout(check, SETTLE_MS);
    }).on("error", (error) => log(messageOf(error)));
  } catch (error) {
    log(`Checks every ${WATCH_MS / 1000} s only: ${messageOf(error)}`);
  }
  void check();
}
