// oxlint-disable effecttsgo/node-builtin-import -- This is a build-time filesystem script.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Writes the license text of every crate in native/desktop-remote/Cargo.lock. Run it after
// the lock file changes; the crate's `notices` test fails until the two agree.
const crateDirectory = NodePath.resolve("native/desktop-remote");
const LICENSE_FILE = /^(?:licen[cs]e|copying|unlicense)/i;
// Crates published without their license file, by repository.
const FALLBACK_LICENSES: Readonly<Record<string, string>> = {
  "https://github.com/madsmtm/objc2": "licenses/objc2.txt",
};

interface Package {
  readonly name: string;
  readonly version: string;
  readonly license: string | null;
  readonly repository: string | null;
  readonly manifest_path: string;
  readonly source: string | null;
}

const metadata = JSON.parse(
  NodeChildProcess.execFileSync(
    "cargo",
    ["metadata", "--locked", "--format-version", "1", "--manifest-path", "Cargo.toml"],
    { cwd: crateDirectory, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ),
) as { readonly packages: ReadonlyArray<Package> };

function licenseTexts(crate: Package): ReadonlyArray<string> {
  const directory = NodePath.dirname(crate.manifest_path);
  const files = NodeFS.readdirSync(directory)
    .filter((file) => LICENSE_FILE.test(file))
    .sort();
  // Every dual-licensed crate here offers MIT; terms joined by AND (IJG, Unicode) ship as well.
  const mit = files.filter((file) => /mit/i.test(file));
  const chosen =
    mit.length > 0
      ? [...mit, ...files.filter((file) => !/mit|apache|unlicense|copying/i.test(file))]
      : files;
  if (chosen.length > 0) {
    return chosen.map((file) => NodeFS.readFileSync(NodePath.join(directory, file), "utf8"));
  }
  const fallback = FALLBACK_LICENSES[crate.repository ?? ""];
  if (fallback === undefined) {
    throw new Error(`${crate.name} ${crate.version} ships no license file; add a fallback.`);
  }
  return [NodeFS.readFileSync(NodePath.join(crateDirectory, fallback), "utf8")];
}

// Crates that share a license file share a section.
const sections = new Map<string, Array<string>>();
for (const crate of metadata.packages
  .filter((crate) => crate.source !== null)
  .toSorted((left, right) =>
    `${left.name} ${left.version}`.localeCompare(`${right.name} ${right.version}`),
  )) {
  const text = licenseTexts(crate)
    .map((license) => license.replaceAll("\r\n", "\n").trim())
    .join("\n\n");
  const crates = sections.get(text) ?? [];
  crates.push(`${crate.name} ${crate.version} (${crate.license ?? "see below"})`);
  sections.set(text, crates);
}

const rule = "=".repeat(72);
NodeFS.writeFileSync(
  NodePath.join(crateDirectory, "THIRD_PARTY_NOTICES.txt"),
  [
    // jpeg-encoder's IJG license asks for this sentence wherever only the binary ships.
    "t3-desktop-remote is built from these Rust crates. This software is based in part on the work of the Independent JPEG Group.",
    ...[...sections].map(([text, crates]) => `${rule}\n${crates.join("\n")}\n${rule}\n\n${text}`),
  ].join("\n\n") + "\n",
);
