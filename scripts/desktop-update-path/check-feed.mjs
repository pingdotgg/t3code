// Checks that an electron-updater feed manifest (latest-mac.yml / latest.yml) names files that
// exist next to it with the sha512 and size it claims, and that it offers the expected version.
//   node check-feed.mjs <feed-dir> <manifest> <expected-version> [required-suffix ...]
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [dir, manifestName, expectedVersion, ...requiredSuffixes] = process.argv.slice(2);
if (!dir || !manifestName || !expectedVersion) {
  console.error("usage: check-feed.mjs <feed-dir> <manifest> <expected-version> [suffix ...]");
  process.exit(2);
}

const text = NodeFS.readFileSync(NodePath.join(dir, manifestName), "utf8");
const unquote = (value) => value.trim().replace(/^['"]|['"]$/g, "");
const version = unquote(text.match(/^version:\s*(.+)$/m)?.[1] ?? "");
const files = [];
let current;
for (const line of text.split(/\r?\n/)) {
  const url = line.match(/^\s*-\s*url:\s*(.+)$/);
  if (url) {
    current = { url: unquote(url[1]) };
    files.push(current);
    continue;
  }
  if (!current || !/^\s{2,}\S/.test(line)) {
    if (!/^\s/.test(line)) current = undefined;
    continue;
  }
  const field = line.match(/^\s+(sha512|size):\s*(.+)$/);
  if (field) current[field[1]] = unquote(field[2]);
}

const failures = [];
if (version !== expectedVersion) {
  failures.push(
    `${manifestName} offers version ${version || "(none)"}, expected ${expectedVersion}`,
  );
}
if (files.length === 0) failures.push(`${manifestName} lists no files`);
for (const suffix of requiredSuffixes) {
  if (!files.some((file) => file.url.endsWith(suffix))) {
    failures.push(`${manifestName} has no file ending in ${suffix}`);
  }
}
for (const file of files) {
  const path = NodePath.join(dir, decodeURIComponent(file.url));
  let bytes;
  try {
    bytes = NodeFS.readFileSync(path);
  } catch {
    failures.push(`${file.url}: listed in ${manifestName} but not in the release`);
    continue;
  }
  const sha512 = NodeCrypto.createHash("sha512").update(bytes).digest("base64");
  const size = NodeFS.statSync(path).size;
  const shaOk = sha512 === file.sha512;
  const sizeOk = String(size) === String(file.size);
  console.log(
    `${manifestName} ${file.url}: sha512 ${shaOk ? "matches" : "MISMATCH"} (${sha512.slice(0, 16)}…), size ${sizeOk ? "matches" : "MISMATCH"} (${size} vs ${file.size})`,
  );
  if (!shaOk) failures.push(`${file.url}: sha512 ${sha512} != manifest ${file.sha512}`);
  if (!sizeOk) failures.push(`${file.url}: size ${size} != manifest ${file.size}`);
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log(`${manifestName}: version ${version}, ${files.length} file(s) verified`);
