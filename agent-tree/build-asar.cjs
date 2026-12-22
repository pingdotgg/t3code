// Writes server.asar here: the installed one with only its web client replaced by apps/web/dist.
// update.ps1 runs this after building the client.
const fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const assert = require("node:assert");
const repo = path.join(__dirname, "..");
const asar = require("node:module").createRequire(path.join(repo, "scripts/package.json"))(
  "@electron/asar",
);
const resources = path.join(process.env.LOCALAPPDATA, "Programs/t3code/resources");
const live = path.join(resources, "server.asar");
// A backup can be older than the app: an official update replaces server.asar and may leave it.
const source = fs.readFileSync(live).includes("data-agent-tree") ? `${live}.original` : live;
const dist = path.join(repo, "apps/web/dist");
const out = path.join(__dirname, "server.asar");
const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

const { t3codeCommitHash } = JSON.parse(
  asar.extractFile(path.join(resources, "app.asar"), "package.json").toString(),
);
// Fails unless this checkout sits on the exact commit the installed app was built from.
require("node:child_process").execFileSync(
  "git",
  ["merge-base", "--is-ancestor", t3codeCommitHash, "HEAD"],
  { cwd: repo },
);

const input = fs.readFileSync(source);
const header = JSON.parse(input.toString("utf8", 16, 16 + input.readUInt32LE(12)));
const oldData = input.subarray(8 + input.readUInt32LE(4));
const holder = header.files.apps.files.server.files.dist.files;
const oldClient = holder.client.files;
const added = [];
let offset = oldData.length;
const BLOCK = 4 * 1024 * 1024;
function pack(dir) {
  const files = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name.endsWith(".map") || entry.name === ".well-known") continue;
    if (entry.isDirectory()) {
      files[entry.name] = { files: pack(full) };
      continue;
    }
    const data = fs.readFileSync(full);
    const blocks = [];
    for (let i = 0; i === 0 || i < data.length; i += BLOCK)
      blocks.push(sha(data.subarray(i, i + BLOCK)));
    files[entry.name] = {
      size: data.length,
      integrity: { algorithm: "SHA256", hash: sha(data), blockSize: BLOCK, blocks },
      offset: String(offset),
    };
    offset += data.length;
    added.push([path.relative(dist, full), data]);
  }
  return files;
}
const client = pack(dist);
for (const name in oldClient) if (/\.(png|ico)$/.test(name)) client[name] = oldClient[name];
holder.client.files = client;

const json = Buffer.from(JSON.stringify(header));
const padded = (json.length + 3) & ~3;
const head = Buffer.alloc(16 + padded);
head.writeUInt32LE(4, 0);
head.writeUInt32LE(8 + padded, 4);
head.writeUInt32LE(4 + padded, 8);
head.writeUInt32LE(json.length, 12);
json.copy(head, 16);
fs.writeFileSync(out, Buffer.concat([head, oldData, ...added.map(([, data]) => data)]));

const walk = (files, prefix = "") =>
  Object.entries(files).flatMap(([name, node]) =>
    node.files ? walk(node.files, prefix + name + path.sep) : [[prefix + name, node]],
  );
const list = (file) => new Map(walk(JSON.parse(asar.getRawHeader(file).headerString).files));
const clientDir = path.join("apps", "server", "dist", "client") + path.sep;
const before = list(source),
  after = list(out);
let same = 0;
for (const [name, node] of before) {
  if (name.startsWith(clientDir)) continue;
  assert.deepStrictEqual(after.get(name), node, name);
  if (!node.unpacked && !node.link)
    assert(asar.extractFile(source, name).equals(asar.extractFile(out, name)), name);
  same++;
}
for (const [name, data] of added)
  if (!/^[^\\/]+\.(png|ico)$/.test(name))
    assert(asar.extractFile(out, clientDir + name).equals(data), name);
for (const name of after.keys()) assert(before.has(name) || name.startsWith(clientDir), name);
const manifest = JSON.parse(
  asar.extractFile(out, clientDir + path.join(".vite", "manifest.json")).toString(),
);
for (const { file } of Object.values(manifest))
  assert(after.has(clientDir + path.normalize(file)), file);
fs.writeFileSync(path.join(__dirname, "built-from.sha256"), sha(input));
console.log(
  `OK: ${same} server entries identical, ${added.length} client files replaced -> ${out}`,
);
