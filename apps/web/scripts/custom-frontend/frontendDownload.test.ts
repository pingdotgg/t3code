// oxlint-disable effecttsgo/node-builtin-import -- Tests plain Node scripts with Node's own runner.
/** Run with `node --test apps/web/scripts/custom-frontend/frontendDownload.test.ts`. */
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "better-t3-test-"));
const state = NodePath.join(root, "state dir");
const app = NodePath.join(root, "Fake App.app");
const published = NodePath.join(root, "published");
process.env.T3CODE_CUSTOM_FRONTEND_STATE = state;
process.env.T3CODE_CUSTOM_FRONTEND_SIGNING_KEY = NodePath.join(root, "key/signing-key.pem");

const { keygen, pack, readChanges, releaseNotes } = await import("./frontendPublish.ts");
const { compareVersions, releaseTag } = await import("./frontendRelease.ts");
const frontend = await import("./frontendSwitch.ts");
const { installNow, setAutoUpdate, update, updateStatus } = await import("./frontendDownload.ts");

let requests: Array<string> = [];
const server = NodeHttp.createServer((request, response) => {
  requests.push(request.url ?? "");
  const file = NodePath.join(published, request.url ?? "");
  if (NodeFS.existsSync(file)) response.end(NodeFS.readFileSync(file));
  else response.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const releases = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
keygen(NodePath.join(root, "release-key.pub"));

NodeTest.after(() => {
  server.close();
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const write = (file: string, text: string | Uint8Array) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};

/** The app bundle with the little of an asar archive that frontendSwitch.ts reads. */
function installApp(version: string) {
  const files = {
    "index.html": `<head></head>standard ${version}`,
    "shared.js": `shared ${version}`,
  };
  let offset = 0;
  const entries = Object.fromEntries(
    Object.entries(files).map(([name, text]) => {
      const entry = { size: text.length, offset: String(offset) };
      offset += text.length;
      return [name, entry];
    }),
  );
  const nested = ["client", "dist", "server", "apps"].reduce<object>(
    (inner, name) => ({ files: { [name]: inner } }),
    { files: entries },
  );
  const json = Buffer.from(JSON.stringify(nested));
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(json.length + 8, 4);
  head.writeUInt32LE(json.length + 4, 8);
  head.writeUInt32LE(json.length, 12);
  write(
    NodePath.join(app, "Contents/Resources/app.asar"),
    Buffer.concat([head, json, Buffer.from(Object.values(files).join(""))]),
  );
  write(
    NodePath.join(app, "Contents/Info.plist"),
    `<key>CFBundleShortVersionString</key><string>${version}</string>`,
  );
}

function publish(version: string, name: string, changes: ReadonlyArray<string> = []) {
  const build = NodePath.join(root, "build");
  NodeFS.rmSync(build, { recursive: true, force: true });
  write(NodePath.join(build, "index.html"), `<head></head>custom ${name}`);
  write(NodePath.join(build, "shared.js"), `shared ${version}`);
  write(NodePath.join(build, "assets/own.js"), name);
  write(NodePath.join(build, "assets/own.js.map"), "map");
  write(NodePath.join(build, "github-contributions.json"), "private");
  frontend.refreshStandard();
  const out = NodePath.join(published, releaseTag(version));
  const release = pack(build, out, version, name.padEnd(40, "0"), changes);
  write(
    NodePath.join(published, "latest/download/latest.json"),
    NodeFS.readFileSync(NodePath.join(out, "latest.json")),
  );
  return { out, release };
}

const shown = () => NodeFS.readFileSync(NodePath.join(state, "frontend/index.html"), "utf8");
const away = { isAway: async () => true };
const busy = { isAway: async () => false };
let versions = 0;
let version = "";
/** A version of its own per test, since the module remembers which one it checked last. */
const nextVersion = () => (version = `0.0.${++versions}`);

NodeTest.beforeEach(() => {
  for (const directory of [state, published]) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
  write(
    NodePath.join(state, "config"),
    `SOURCE=download\nAPP=${app.replaceAll(" ", "\\ ")}\nRELEASES=${releases}\nNOTIFY=0\nSERVICE_LABEL=\n`,
  );
  NodeFS.copyFileSync(
    NodePath.join(root, "release-key.pub"),
    NodePath.join(state, "release-key.pub"),
  );
  NodeFS.cpSync(import.meta.dirname, NodePath.join(state, "service/old"), { recursive: true });
  installApp(nextVersion());
  requests = [];
});

NodeTest.test("installs a complete build, without the publisher's private files", async () => {
  const { release } = publish(version, "one");
  NodeAssert.equal(await update(busy), "Installed the latest Better T3.");
  const files = NodeFS.readdirSync(NodePath.join(state, "frontend"), { recursive: true }).sort();
  NodeAssert.deepEqual(files, ["assets", "assets/own.js", "index.html", "shared.js"]);
  NodeAssert.match(shown(), /custom one/);
  NodeAssert.match(shown(), /data-t3-frontend-switcher/);
  // The helper that came with the build replaced the old one.
  NodeAssert.ok(!NodeFS.existsSync(NodePath.join(state, "service/old")));
  NodeAssert.ok(requests.some((url) => url.endsWith(release.archive.name)));
  NodeAssert.ok(!NodeFS.readdirSync(state).some((name) => /^(download\.|update\.lock)/.test(name)));
});

NodeTest.test(
  "after an app update Better T3 stays on, and the matching build waits until the person is away",
  async (test) => {
    test.mock.timers.enable({ apis: ["Date"], now: 1_900_000_000_000 });
    publish(version, "one");
    await update(away);
    installApp(nextVersion());
    NodeAssert.match(await update(busy), /No Better T3 build/);
    NodeAssert.match(shown(), /custom one/);
    publish(version, "two");
    test.mock.timers.tick(10 * 60_000);
    NodeAssert.match(await update(busy), /waits/);
    NodeAssert.match(shown(), /custom one/);
    await update(away);
    NodeAssert.match(shown(), /custom two/);
    NodeAssert.equal(frontend.readMode(), "custom");
  },
);

NodeTest.test("a new install without a build for its version gets the previous one", async () => {
  const { release } = publish(version, "one");
  const earlier = version;
  installApp(nextVersion());
  NodeAssert.match(await update({ force: true }), new RegExp(`Installed .* ${earlier}`));
  NodeAssert.match(shown(), /custom one/);
  const shared = NodePath.join(state, "frontend/shared.js");
  NodeAssert.equal(NodeFS.readFileSync(shared, "utf8"), `shared ${earlier}`);
  NodeAssert.ok(requests.some((url) => url.endsWith(release.complete?.name ?? "missing")));
  // The exact build still follows.
  publish(version, "two");
  await update({ force: true });
  NodeAssert.match(shown(), /custom two/);
});

NodeTest.test(
  "someone who skipped versions gets the closest build, once they are away",
  async () => {
    publish(version, "one");
    await update(away);
    installApp(nextVersion());
    publish(version, "two");
    installApp(nextVersion());
    await update(busy);
    NodeAssert.match(shown(), /custom two/);
    requests = [];
    await update({ force: true });
    NodeAssert.ok(!requests.some((url) => url.endsWith(".xz")), "it isn't downloaded again");
  },
);

NodeTest.test("the build for the T3 Code update on offer is downloaded ahead", async () => {
  publish(version, "one");
  await update(away);
  const installed = version;
  const offered = nextVersion();
  installApp(offered);
  const { release } = publish(offered, "two");
  installApp(installed);
  requests = [];
  await updateStatus(offered);
  NodeAssert.match(shown(), /custom one/);
  installApp(offered);
  // Pressing update right away waits for the early download instead of starting another.
  await update(busy);
  NodeAssert.match(shown(), /custom two/);
  const downloads = requests.filter((url) => url.endsWith(release.archive.name));
  NodeAssert.equal(downloads.length, 1);
  NodeAssert.ok(!NodeFS.existsSync(NodePath.join(state, "ahead")));
});

NodeTest.test("an app older than every build is told to update", async () => {
  const older = version;
  installApp(nextVersion());
  publish(version, "one");
  installApp(older);
  NodeAssert.match(await update({ force: true }), /Update T3 Code first/);
  NodeAssert.match(shown(), /standard/);
});

NodeTest.test("orders T3 Code versions", () => {
  const sorted = [
    "0.1.18-nightly.20261226.6805",
    "0.1.18",
    "0.1.19-nightly.20261226.999",
    "0.1.19-nightly.20261226.6833",
    "0.1.19-nightly.20261227.1",
    "0.1.19",
    "0.1.100",
  ];
  NodeAssert.deepEqual([...sorted].reverse().sort(compareVersions), sorted);
});

NodeTest.test("someone who chose the standard frontend keeps it", async () => {
  publish(version, "one");
  await update(away);
  frontend.use("standard");
  installApp(nextVersion());
  publish(version, "two");
  await update({ force: true });
  NodeAssert.match(shown(), /standard/);
  frontend.use("custom");
  NodeAssert.match(shown(), /custom two/);
});

NodeTest.test("a build that is already out installs right after the app updates", async () => {
  publish(version, "one");
  await update(away);
  installApp(nextVersion());
  publish(version, "two");
  await update(busy);
  NodeAssert.match(shown(), /custom two/);
});

NodeTest.test("the switch still reaches the standard frontend of the new app version", async () => {
  publish(version, "one");
  await update(away);
  installApp(nextVersion());
  await update(away);
  frontend.toggle();
  NodeAssert.match(shown(), new RegExp(`standard ${version}`));
  await update({ force: true });
  NodeAssert.match(shown(), /standard/, "nothing switches back by itself");
  frontend.toggle();
  NodeAssert.match(shown(), /custom one/);
});

NodeTest.test("switching before the first build exists still lets it arrive", async () => {
  await update(away);
  NodeAssert.throws(() => frontend.use("custom"), /isn't ready yet/);
  publish(version, "one");
  await update({ force: true });
  NodeAssert.match(shown(), /custom one/);
});

NodeTest.test("a new build for the same app waits until the person is away", async () => {
  publish(version, "one");
  await update(away);
  const { restart } = await restarted();
  publish(version, "two");
  requests = [];
  NodeAssert.match(await restart.update(busy), /waits/);
  NodeAssert.match(await restart.update(busy), /waits/);
  NodeAssert.equal(requests.length, 1, "waiting doesn't ask GitHub again");
  NodeAssert.match(shown(), /custom one/);
  await restart.update(away);
  NodeAssert.match(shown(), /custom two/);
});

NodeTest.test(
  "the button lists what the person doesn't have yet, and installs it now",
  async () => {
    publish(version, "one", ["First"]);
    await update(away);
    NodeAssert.deepEqual(await updateStatus(null), { ready: null, next: null });
    const { restart } = await restarted();
    publish(version, "two", ["Third", "Second", "First"]);
    await restart.update(busy);
    const status = await restart.updateStatus(null);
    NodeAssert.deepEqual(status.ready?.changes, ["Third", "Second"]);

    // A download that fails keeps the button, so the person can try again.
    const broken = publish(version, "three", ["Fourth", "Third", "Second", "First"]);
    const archive = NodePath.join(broken.out, broken.release.archive.name);
    const bytes = NodeFS.readFileSync(archive);
    NodeFS.writeFileSync(archive, "");
    await NodeAssert.rejects(restart.installNow(), /damaged/);
    NodeAssert.notEqual((await restart.updateStatus(null)).ready, null);
    NodeFS.writeFileSync(archive, bytes);
    await restart.installNow();
    NodeAssert.match(shown(), /custom three/);
    NodeAssert.equal((await restart.updateStatus(null)).ready, null);
  },
);

NodeTest.test("says whether Better T3 is out for the T3 Code update on offer", async (test) => {
  test.mock.timers.enable({ apis: ["Date"], now: 1_900_000_000_000 });
  publish(version, "one", ["First"]);
  await update(away);
  const installed = version;
  const offered = nextVersion();
  NodeAssert.deepEqual((await updateStatus(offered)).next, { details: null });
  installApp(offered);
  publish(offered, "two", ["Second", "First"]);
  installApp(installed);
  requests = [];
  await updateStatus(offered);
  NodeAssert.deepEqual(requests, [], "GitHub is asked every 10 minutes at most");
  test.mock.timers.tick(10 * 60_000);
  NodeAssert.deepEqual((await updateStatus(offered)).next?.details?.changes, ["Second"]);
  setAutoUpdate(false);
  NodeAssert.equal((await updateStatus(offered)).next, null);
});

NodeTest.test("changes.md feeds the popup and the GitHub release", () => {
  const markdown =
    "# Changes\n\nText\n\n## New\n\n![Picture](a.webp)\n\n- Newest\n\n## First\n\n- Older one\n";
  NodeAssert.deepEqual(readChanges(markdown), ["Newest", "Older one"]);
  NodeAssert.match(releaseNotes("1.2.3", markdown), /1\.2\.3.*\n\n## New\n\n- Newest\n\n\[All/);
});

NodeTest.test("installing waits for a check that is already running", async () => {
  publish(version, "one");
  const pid = NodePath.join(state, "update.lock/pid");
  write(pid, `${process.pid}`);
  const installing = installNow();
  NodeFS.rmSync(NodePath.dirname(pid), { recursive: true });
  await installing;
  NodeAssert.match(shown(), /custom one/);
});

NodeTest.test(
  "rejects tampered, foreign, replayed and damaged builds, and keeps the one in place",
  async () => {
    const first = publish(version, "one");
    const oldDescriptor = NodeFS.readFileSync(NodePath.join(first.out, "latest.json"), "utf8");
    const { out, release } = publish(version, "two");
    await update({ force: true });
    const descriptor = NodePath.join(out, "latest.json");
    const signed = NodeFS.readFileSync(descriptor, "utf8");

    NodeFS.writeFileSync(descriptor, oldDescriptor);
    NodeAssert.match(await update({ force: true }), /up to date/);

    NodeFS.writeFileSync(descriptor, signed.replace(release.commit, "f".repeat(40)));
    NodeAssert.match(await update({ force: true }), /signature is not valid/);

    installApp(nextVersion());
    write(NodePath.join(published, releaseTag(version), "latest.json"), signed);
    NodeAssert.match(await update({ force: true }), /The build is for/);
    NodeAssert.match(shown(), /custom two/);

    const damaged = publish(version, "three");
    const archive = NodePath.join(damaged.out, damaged.release.archive.name);
    const bytes = NodeFS.readFileSync(archive);
    bytes[100] = (bytes[100] ?? 0) ^ 1;
    NodeFS.writeFileSync(archive, bytes);
    NodeAssert.match(await update({ force: true }), /damaged/);
    NodeAssert.match(shown(), /custom two/);
  },
);

NodeTest.test("offline, Better T3 stays on after an app update", async () => {
  publish(version, "one");
  await update(away);
  installApp(nextVersion());
  const config = NodePath.join(state, "config");
  NodeFS.writeFileSync(
    config,
    NodeFS.readFileSync(config, "utf8").replace(releases, "http://127.0.0.1:1"),
  );
  NodeAssert.match(await update(away), /Couldn't update/);
  NodeAssert.match(shown(), /custom one/);
});

NodeTest.test("with automatic updates off, only the person's own command downloads", async () => {
  setAutoUpdate(false);
  publish(version, "one");
  requests = [];
  await update(away);
  NodeAssert.deepEqual(requests, []);
  NodeAssert.match(shown(), /standard/);
  await update({ force: true });
  NodeAssert.match(shown(), /custom one/);
});

NodeTest.test("a live update holds the lock, a crashed one doesn't", async () => {
  publish(version, "one");
  const pid = NodePath.join(state, "update.lock/pid");
  write(pid, `${process.pid}`);
  NodeAssert.match(await update({ force: true }), /Another update/);
  write(pid, "999999");
  await update({ force: true });
  NodeAssert.match(shown(), /custom one/);
});

NodeTest.test("refuses to pack a file that names this Mac's home folder", () => {
  const build = NodePath.join(root, "leaky");
  write(NodePath.join(build, "index.html"), `<head></head>${NodeOS.homedir()}/secret`);
  frontend.refreshStandard();
  NodeAssert.throws(
    () => pack(build, NodePath.join(root, "leaky-out"), version, "c"),
    /home folder/,
  );
});

/** A second copy of the module, as after the service restarts. */
async function restarted() {
  const url = `./frontendDownload.ts?restart=${versions}`;
  return { restart: (await import(url)) as typeof import("./frontendDownload.ts") };
}
