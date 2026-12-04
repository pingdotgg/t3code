// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Native updater adapter streams disk images with Node.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import type * as NodeStreamWeb from "node:stream/web";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export interface LocalInstallerManifest {
  version: string;
  artifact: string;
  sha256: string;
  changes: string[];
}

export function decodeLocalInstallerManifest(value: unknown): LocalInstallerManifest {
  if (typeof value !== "object" || value === null)
    throw new Error("Invalid local update manifest.");
  const manifest = value as Record<string, unknown>;
  if (
    typeof manifest.version !== "string" ||
    !/^0\.0\.\d+$/.test(manifest.version) ||
    typeof manifest.artifact !== "string" ||
    NodePath.basename(manifest.artifact) !== manifest.artifact ||
    !/\.(dmg|exe)$/.test(manifest.artifact) ||
    manifest.artifact.includes("\\") ||
    typeof manifest.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
    !Array.isArray(manifest.changes) ||
    !manifest.changes.every((item) => typeof item === "string")
  )
    throw new Error("Invalid local update manifest.");
  return manifest as unknown as LocalInstallerManifest;
}

async function sha256File(path: string) {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export interface LocalInstallerSource {
  /** The undecoded latest.json. */
  manifest(): Promise<unknown>;
  /** A checksum-verified disk image on this Mac. */
  artifact(
    manifest: LocalInstallerManifest,
    onProgress: (percent: number) => void,
  ): Promise<string>;
}

/** Builds published by the watcher into a directory on this Mac. */
export function directorySource(directory: string): LocalInstallerSource {
  return {
    async manifest() {
      return JSON.parse(await NodeFSP.readFile(NodePath.join(directory, "latest.json"), "utf8"));
    },
    async artifact(manifest) {
      const root = await NodeFSP.realpath(directory);
      const artifact = NodePath.join(root, manifest.artifact);
      if ((await NodeFSP.realpath(artifact)) !== artifact)
        throw new Error("Local update installer must stay inside its update directory.");
      if ((await sha256File(artifact)) !== manifest.sha256)
        throw new Error("Local update installer failed its checksum check.");
      return artifact;
    },
  };
}

/** Builds published as files under one HTTPS address, such as a GitHub release. */
export function feedSource(
  feed: string,
  cache: string,
  manifestName = "latest.json",
): LocalInstallerSource {
  const address = (name: string) => `${feed.replace(/\/+$/, "")}/${encodeURIComponent(name)}`;
  return {
    async manifest() {
      const response = await fetch(address(manifestName), { cache: "no-store" });
      if (!response.ok) throw new Error(`The update feed answered ${response.status}.`);
      return response.json();
    },
    async artifact(manifest, onProgress) {
      await NodeFSP.mkdir(cache, { recursive: true });
      const artifact = NodePath.join(cache, manifest.artifact);
      const downloaded = await sha256File(artifact).catch(() => null);
      if (downloaded !== manifest.sha256) {
        const response = await fetch(address(manifest.artifact));
        if (!response.ok || !response.body)
          throw new Error(`The update download answered ${response.status}.`);
        const total = Number(response.headers.get("content-length"));
        const partial = `${artifact}.part`;
        const body = NodeStream.Readable.fromWeb(response.body as NodeStreamWeb.ReadableStream);
        let received = 0;
        let reported = 0;
        body.on("data", (chunk: Buffer) => {
          received += chunk.length;
          const percent = total > 0 ? Math.floor((received / total) * 100) : 0;
          if (percent > reported) onProgress((reported = percent));
        });
        await NodeStreamPromises.pipeline(body, NodeFS.createWriteStream(partial));
        if ((await sha256File(partial)) !== manifest.sha256) {
          await NodeFSP.rm(partial, { force: true });
          throw new Error("The update download failed its checksum check.");
        }
        await NodeFSP.rename(partial, artifact);
      }
      for (const name of await NodeFSP.readdir(cache))
        if (/\.(dmg|exe)(\.part)?$/.test(name) && name !== manifest.artifact)
          await NodeFSP.rm(NodePath.join(cache, name), { force: true });
      return artifact;
    },
  };
}

export interface LocalInstallerHost {
  /** Copies the app out of a verified disk image next to the installed app; returns its path. */
  stage(artifactPath: string, version: string): Promise<string>;
  /** Hands the swap to a process that outlives this app, then quits. */
  swapAndRelaunch(stagedApp: string, version: string): Promise<void>;
}

export class LocalInstaller extends NodeEvents.EventEmitter {
  private available: LocalInstallerManifest | null = null;
  private staged: { manifest: LocalInstallerManifest; app: string } | null = null;

  private readonly source: LocalInstallerSource;
  private readonly currentVersion: string;
  private readonly host: LocalInstallerHost;
  constructor(source: LocalInstallerSource, currentVersion: string, host: LocalInstallerHost) {
    super();
    this.source = source;
    this.currentVersion = currentVersion;
    this.host = host;
  }

  async checkForUpdates() {
    const manifest = decodeLocalInstallerManifest(await this.source.manifest());
    const current = /^0\.0\.(\d+)$/.exec(this.currentVersion);
    if (current && Number(manifest.version.slice(4)) <= Number(current[1])) {
      this.emit("update-not-available");
      return;
    }
    this.available = manifest;
    this.emit("update-available", {
      version: manifest.version,
      releaseNotes: manifest.changes.map((item) => `- ${item}`).join("\n"),
    });
  }

  async downloadUpdate() {
    const manifest = this.available;
    if (!manifest) throw new Error("No local update is ready.");
    const artifact = await this.source.artifact(manifest, (percent) =>
      this.emit("download-progress", { percent }),
    );
    const app = await this.host.stage(artifact, manifest.version);
    this.staged = { manifest, app };
    this.emit("update-downloaded", { version: manifest.version });
  }

  async install() {
    if (!this.staged) throw new Error("Prepare the local update before installing it.");
    await this.host.swapAndRelaunch(this.staged.app, this.staged.manifest.version);
  }
}

// Waits for the app to exit, escalating if shutdown stalls, swaps bundles (restoring on
// failure), then reopens whichever is in place. Each step is appended to install.log.
export const SWAP_SCRIPT = `
pid="$1"; target="$2"; staged="$3"; backup="$4"; log="$5"; reopen="\${6:-open}"; tick="\${7:-0.5}"
note() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$log"; }
if [ ! -d "$staged" ]; then
  note "Prepared update is missing; keeping the installed app"
  $reopen "$target"
  exit 1
fi
note "Waiting for T3 Code (pid $pid) to quit"
i=0
while kill -0 "$pid" 2>/dev/null; do
  i=$((i+1))
  [ "$i" -eq 40 ] && { note "Still running after 20s; asking it to stop"; kill -TERM "$pid" 2>/dev/null; }
  [ "$i" -eq 70 ] && { note "Still running after 35s; forcing it to quit"; kill -KILL "$pid" 2>/dev/null; }
  [ "$i" -gt 90 ] && { note "T3 Code never quit; update skipped"; rm -rf "$staged"; $reopen "$target"; exit 1; }
  sleep "$tick"
done
rm -rf "$backup"
if mv "$target" "$backup"; then
  if mv "$staged" "$target"; then note "Installed $(basename "$staged")"; else mv "$backup" "$target"; note "Could not move the new app in; kept the current one"; fi
else
  note "Could not move the current app aside; update skipped"
fi
$reopen "$target"
`;

// Electron's fs treats app.asar as a directory, so fs.rm leaves it behind and fails with
// ENOTEMPTY on every app bundle. The system rm is not patched.
async function removeBundle(path: string) {
  await execFile("/bin/rm", ["-rf", path]);
}

async function removeOtherStagedUpdates(applications: string, keep: string) {
  const entries = await NodeFSP.readdir(applications).catch(() => []);
  await Promise.all(
    entries
      .filter((name) => /^\.T3 Code (Update|Staged)-0\.0\.\d+\.app$/.test(name))
      .map((name) => NodePath.join(applications, name))
      .filter((path) => path !== keep)
      .map((path) => removeBundle(path).catch(() => {})),
  );
}

export function macLocalInstallerHost(input: {
  readonly appBundle: string;
  readonly directory: string;
  readonly pid: number;
  readonly quit: () => void;
}): LocalInstallerHost {
  const stagedPath = (version: string) =>
    NodePath.join(NodePath.dirname(input.appBundle), `.T3 Code Update-${version}.app`);
  return {
    async stage(artifactPath, version) {
      const mountpoint = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-local-update-"));
      const staged = stagedPath(version);
      await removeOtherStagedUpdates(NodePath.dirname(input.appBundle), staged);
      try {
        await execFile("/usr/bin/hdiutil", [
          "attach",
          "-nobrowse",
          "-readonly",
          "-noautoopen",
          "-mountpoint",
          mountpoint,
          artifactPath,
        ]);
        try {
          const bundle = (await NodeFSP.readdir(mountpoint)).find((name) => name.endsWith(".app"));
          if (!bundle) throw new Error("The local update contains no app.");
          await removeBundle(staged);
          await execFile("/usr/bin/ditto", [NodePath.join(mountpoint, bundle), staged]);
        } finally {
          await execFile("/usr/bin/hdiutil", ["detach", mountpoint, "-force"]).catch(() => {});
        }
      } finally {
        await NodeFSP.rm(mountpoint, { recursive: true, force: true }).catch(() => {});
      }
      return staged;
    },
    async swapAndRelaunch(stagedApp, version) {
      const backups = NodePath.join(input.directory, "backups");
      // Keep only the backup this update creates; app bundles are hundreds of megabytes.
      await removeBundle(backups);
      await NodeFSP.mkdir(backups, { recursive: true });
      const backup = NodePath.join(
        backups,
        `${NodePath.basename(input.appBundle, ".app")}-before-${version}.app`,
      );
      const helper = NodeChildProcess.spawn(
        "/bin/sh",
        [
          "-c",
          SWAP_SCRIPT,
          "t3-local-update",
          String(input.pid),
          input.appBundle,
          stagedApp,
          backup,
          NodePath.join(input.directory, "install.log"),
        ],
        { detached: true, stdio: "ignore" },
      );
      await NodeEvents.EventEmitter.once(helper, "spawn");
      helper.unref();
      input.quit();
    },
  };
}

export function windowsLocalInstallerHost(input: { quit: () => void }): LocalInstallerHost {
  return {
    async stage(artifactPath) {
      if (!artifactPath.endsWith(".exe")) throw new Error("Expected a Windows installer.");
      return artifactPath;
    },
    async swapAndRelaunch(installer) {
      const child = NodeChildProcess.spawn(installer, [], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      await NodeEvents.EventEmitter.once(child, "spawn");
      child.unref();
      input.quit();
    },
  };
}
