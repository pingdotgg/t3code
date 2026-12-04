// @effect-diagnostics nodeBuiltinImport:off - Fixtures exercise the native updater filesystem boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, vi } from "vite-plus/test";
import {
  decodeLocalInstallerManifest,
  directorySource,
  feedSource,
  LocalInstaller,
  SWAP_SCRIPT,
} from "./localInstaller.ts";

async function fixture() {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-local-installer-"));
  const artifact = "local.dmg";
  const contents = "installer contents";
  const manifest = {
    version: "0.0.200",
    artifact,
    sha256: NodeCrypto.createHash("sha256").update(contents).digest("hex"),
    changes: ["Smaller menu dropdown"],
  };
  await NodeFSP.writeFile(NodePath.join(directory, artifact), contents);
  await NodeFSP.writeFile(NodePath.join(directory, "latest.json"), JSON.stringify(manifest));
  return {
    directory,
    manifest,
    async [Symbol.asyncDispose]() {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    },
  };
}

function fakeHost() {
  return {
    stage: vi.fn(
      async (_artifact: string, version: string) => `/Applications/.staged-${version}.app`,
    ),
    swapAndRelaunch: vi.fn(async () => {}),
  };
}

it("offers a completed local build, stages it, and swaps it in on request", async () => {
  await using data = await fixture();
  const host = fakeHost();
  const updater = new LocalInstaller(directorySource(data.directory), "0.0.100", host);
  const available = vi.fn();
  const downloaded = vi.fn();
  updater.on("update-available", available);
  updater.on("update-downloaded", downloaded);
  await updater.checkForUpdates();
  expect(available).toHaveBeenCalledWith({
    version: "0.0.200",
    releaseNotes: "- Smaller menu dropdown",
  });
  expect(host.stage).not.toHaveBeenCalled();
  await updater.downloadUpdate();
  expect(host.stage).toHaveBeenCalledWith(
    NodePath.join(await NodeFSP.realpath(data.directory), data.manifest.artifact),
    "0.0.200",
  );
  expect(downloaded).toHaveBeenCalledWith({ version: "0.0.200" });
  expect(host.swapAndRelaunch).not.toHaveBeenCalled();
  await updater.install();
  expect(host.swapAndRelaunch).toHaveBeenCalledWith("/Applications/.staged-0.0.200.app", "0.0.200");
});

it("refuses to stage a tampered installer", async () => {
  await using data = await fixture();
  const host = fakeHost();
  const updater = new LocalInstaller(directorySource(data.directory), "0.0.100", host);
  await updater.checkForUpdates();
  await NodeFSP.writeFile(NodePath.join(data.directory, data.manifest.artifact), "tampered");
  await expect(updater.downloadUpdate()).rejects.toThrow("checksum");
  await expect(updater.install()).rejects.toThrow("Prepare");
  expect(host.stage).not.toHaveBeenCalled();
  expect(host.swapAndRelaunch).not.toHaveBeenCalled();
});

it("does not offer the installed build or an older local build", async () => {
  await using data = await fixture();
  for (const current of ["0.0.200", "0.0.300"]) {
    const updater = new LocalInstaller(directorySource(data.directory), current, fakeHost());
    const available = vi.fn();
    const unchanged = vi.fn();
    updater.on("update-available", available);
    updater.on("update-not-available", unchanged);
    await updater.checkForUpdates();
    expect(available).not.toHaveBeenCalled();
    expect(unchanged).toHaveBeenCalledOnce();
  }
});

it("rejects manifests that escape the local installer directory", async () => {
  await using data = await fixture();
  for (const artifact of [
    "../other.dmg",
    "/other.dmg",
    "..\\other.dmg",
    "../other.exe",
    "..\\other.exe",
    "other.app",
  ]) {
    expect(() => decodeLocalInstallerManifest({ ...data.manifest, artifact })).toThrow();
  }
});

it("forces a stalled app to quit, then swaps in the new build and logs each step", async () => {
  await using files = await fixture();
  const target = NodePath.join(files.directory, "T3 Code.app");
  const staged = NodePath.join(files.directory, ".T3 Code Update-0.0.200.app");
  const backup = NodePath.join(files.directory, "backup.app");
  const log = NodePath.join(files.directory, "install.log");
  await NodeFSP.mkdir(target);
  await NodeFSP.writeFile(NodePath.join(target, "version"), "old");
  await NodeFSP.mkdir(staged);
  await NodeFSP.writeFile(NodePath.join(staged, "version"), "new");
  // Stands in for an app whose shutdown hangs: it ignores the polite stop request.
  const app = NodeChildProcess.spawn(process.execPath, [
    "-e",
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
  ]);
  const swap = NodeChildProcess.spawn("/bin/sh", [
    "-c",
    SWAP_SCRIPT,
    "t3-local-update",
    String(app.pid),
    target,
    staged,
    backup,
    log,
    "true",
    "0.01",
  ]);
  const [code] = await NodeEvents.EventEmitter.once(swap, "exit");
  expect(code).toBe(0);
  expect(app.signalCode ?? (await NodeEvents.EventEmitter.once(app, "exit"))[1]).toBe("SIGKILL");
  expect(await NodeFSP.readFile(NodePath.join(target, "version"), "utf8")).toBe("new");
  expect(await NodeFSP.readFile(NodePath.join(backup, "version"), "utf8")).toBe("old");
  const steps = await NodeFSP.readFile(log, "utf8");
  expect(steps).toContain("asking it to stop");
  expect(steps).toContain("forcing it to quit");
  expect(steps).toContain("Installed .T3 Code Update-0.0.200.app");
});

it("keeps the installed app when the staged bundle is missing", async () => {
  await using files = await fixture();
  const target = NodePath.join(files.directory, "T3 Code.app");
  const staged = NodePath.join(files.directory, "missing.app");
  const backup = NodePath.join(files.directory, "backup.app");
  await NodeFSP.mkdir(target);
  await NodeFSP.writeFile(NodePath.join(target, "version"), "old");
  const swap = NodeChildProcess.spawn("/bin/sh", [
    "-c",
    SWAP_SCRIPT,
    "t3-local-update",
    "99999999",
    target,
    staged,
    backup,
    NodePath.join(files.directory, "install.log"),
    "true",
  ]);
  const [code] = await NodeEvents.EventEmitter.once(swap, "exit");
  expect(code).toBe(1);
  expect(await NodeFSP.readFile(NodePath.join(target, "version"), "utf8")).toBe("old");
});

async function feedFixture(files: Record<string, string>) {
  const server = NodeHttp.createServer((request, response) => {
    const body = files[decodeURIComponent(request.url!.slice("/feed/".length))];
    if (body === undefined) return response.writeHead(404).end();
    response.writeHead(200, { "content-length": Buffer.byteLength(body) }).end(body);
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const cache = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-feed-installer-"));
  const address = server.address() as { port: number };
  return {
    cache,
    feed: `http://127.0.0.1:${address.port}/feed/`,
    async [Symbol.asyncDispose]() {
      server.close();
      await NodeFSP.rm(cache, { recursive: true, force: true });
    },
  };
}

function feedFiles(contents: string, published = contents, extension = "dmg") {
  const manifest = {
    version: "0.0.200",
    artifact: `T3 Code 0.0.200.${extension}`,
    sha256: NodeCrypto.createHash("sha256").update(published).digest("hex"),
    changes: ["Shared builds update themselves"],
  };
  return {
    [extension === "exe" ? "latest-win-x64.json" : "latest.json"]: JSON.stringify(manifest),
    [manifest.artifact]: contents,
  };
}

it.each(["dmg", "exe"])(
  "downloads a published %s build once, reports progress, and drops older downloads",
  async (extension) => {
    await using data = await feedFixture(
      feedFiles("published installer", "published installer", extension),
    );
    await NodeFSP.writeFile(NodePath.join(data.cache, "T3 Code 0.0.100.dmg"), "previous");
    const host = fakeHost();
    const updater = new LocalInstaller(
      feedSource(
        data.feed,
        data.cache,
        extension === "exe" ? "latest-win-x64.json" : "latest.json",
      ),
      "0.0.100",
      host,
    );
    const progress = vi.fn();
    updater.on("download-progress", progress);
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    const artifact = NodePath.join(data.cache, `T3 Code 0.0.200.${extension}`);
    expect(host.stage).toHaveBeenCalledWith(artifact, "0.0.200");
    expect(await NodeFSP.readFile(artifact, "utf8")).toBe("published installer");
    expect(progress).toHaveBeenLastCalledWith({ percent: 100 });
    expect(await NodeFSP.readdir(data.cache)).toEqual([`T3 Code 0.0.200.${extension}`]);
    progress.mockClear();
    await updater.downloadUpdate();
    expect(progress).not.toHaveBeenCalled();
    expect(host.stage).toHaveBeenCalledTimes(2);
  },
);

it("discards a published build that does not match its checksum", async () => {
  await using data = await feedFixture(feedFiles("tampered", "published installer"));
  const host = fakeHost();
  const updater = new LocalInstaller(feedSource(data.feed, data.cache), "0.0.100", host);
  await updater.checkForUpdates();
  await expect(updater.downloadUpdate()).rejects.toThrow("checksum");
  expect(await NodeFSP.readdir(data.cache)).toEqual([]);
  expect(host.stage).not.toHaveBeenCalled();
});
