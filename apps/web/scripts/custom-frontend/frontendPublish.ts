// oxlint-disable effecttsgo/node-builtin-import -- A plain Node CLI for the maintainer's machine, outside the Effect runtime.
/**
 * Publishes a build for frontendDownload.ts, called by update.sh when PUBLISH names a git remote.
 * CLI: keygen <public key file> | pack <build> <out> <version> <commit> | upload <out> <owner/repo>
 *      | notes <version>
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type Archive,
  DESCRIPTOR,
  type Manifest,
  type Release,
  RELEASE_FORMAT,
  releaseTag,
  sha256,
  signRelease,
} from "./frontendRelease.ts";
import { locationOf, status } from "./frontendSwitch.ts";

/** Outside the state folder, which uninstall.sh deletes. */
const PRIVATE_KEY_FILE =
  process.env.T3CODE_CUSTOM_FRONTEND_SIGNING_KEY ??
  NodePath.join(
    NodeOS.homedir(),
    "Library/Application Support/Better T3 Publisher/signing-key.pem",
  );

const REPO = NodePath.resolve(import.meta.dirname, "../../../..");
const CHANGES_FILE = "docs/custom-frontend/changes.md";
/** Enough for someone who skipped a few builds. The popup shows the first ones they don't have. */
const MAX_CHANGES = 30;
const HELPER = [
  "apps/web/scripts/custom-frontend/frontendDownload.ts",
  "apps/web/scripts/custom-frontend/frontendRelease.ts",
  "apps/web/scripts/custom-frontend/frontendSwitch.ts",
  "apps/web/scripts/custom-frontend/service.ts",
  "apps/web/vite/githubContributionsData.ts",
];

/** The calendar snapshot is the builder's own GitHub activity. */
const isPrivateOrUnused = (path: string) =>
  path.endsWith(".map") || path === "github-contributions.json";

export function keygen(publicKeyFile: string) {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  NodeFS.mkdirSync(NodePath.dirname(PRIVATE_KEY_FILE), { recursive: true, mode: 0o700 });
  // `wx`: replacing the key would cut off everyone who installed with the old one.
  NodeFS.writeFileSync(PRIVATE_KEY_FILE, privateKey, { mode: 0o600, flag: "wx" });
  NodeFS.writeFileSync(publicKeyFile, publicKey);
}

/** The list items of changes.md, each on one line. */
export const readChanges = (markdown: string) =>
  [...markdown.matchAll(/^- (.+)$/gm)].map((match) => match[1]!.trim()).slice(0, MAX_CHANGES);

/** The text of a GitHub release: the newest section of changes.md, without its picture. */
export function releaseNotes(appVersion: string, markdown: string): string {
  const newest = markdown.split(/^## /m)[1]?.replace(/^!\[.*\n\n?/gm, "") ?? "";
  return [
    `For T3 Code ${appVersion}. Better T3 updates itself to this build. It is unofficial.`,
    `## ${newest.trim()}`,
    "[All releases](https://better-t3.paolo.sh/releases)",
  ].join("\n\n");
}

const changesFile = () => NodeFS.readFileSync(NodePath.join(REPO, CHANGES_FILE), "utf8");

function assertNothingPersonal(path: string, bytes: Buffer) {
  const text = bytes.toString("latin1");
  if (text.includes(NodeOS.homedir()) || /\bgh[opsu]_[A-Za-z0-9]{36}\b/.test(text)) {
    throw new Error(`${path} contains this Mac's home folder or a GitHub token`);
  }
}

export function pack(
  build: string,
  out: string,
  appVersion: string,
  commit: string,
  changes: ReadonlyArray<string> = readChanges(changesFile()),
): Release {
  // First, so a pack that fails can't leave an older one to be uploaded under this commit.
  NodeFS.rmSync(out, { recursive: true, force: true });
  if (status().standardVersion !== appVersion) {
    throw new Error(`The standard frontend here isn't from ${appVersion}`);
  }
  const standard = locationOf("standard");
  const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "better-t3-pack-"));
  try {
    const files: Record<string, Manifest["files"][string]> = {};
    const complete: Record<string, Manifest["files"][string]> = {};
    for (const entry of NodeFS.readdirSync(build, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = NodePath.join(entry.parentPath, entry.name);
      const path = NodePath.relative(build, source);
      if (isPrivateOrUnused(path)) continue;
      const bytes = NodeFS.readFileSync(source);
      const inApp = NodePath.join(standard, path);
      const shared = NodeFS.existsSync(inApp) && NodeFS.readFileSync(inApp).equals(bytes);
      files[path] = { sha256: sha256(bytes), shared };
      complete[path] = { sha256: sha256(bytes), shared: false };
      if (!shared) assertNothingPersonal(path, bytes);
      const target = NodePath.join(work, shared ? "shared" : "files", path);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, bytes);
    }
    if (!files["index.html"]) throw new Error(`No index.html in ${build}`);
    for (const path of HELPER) {
      NodeFS.cpSync(NodePath.join(REPO, path), NodePath.join(work, "helper", path));
    }

    NodeFS.mkdirSync(out, { recursive: true });
    const archiveOf = (suffix: string, manifest: Manifest): Archive => {
      NodeFS.writeFileSync(NodePath.join(work, "manifest.json"), JSON.stringify(manifest));
      const name = `better-t3-${commit.slice(0, 12)}${suffix}.tar.xz`;
      const file = NodePath.join(out, name);
      NodeChildProcess.execFileSync(
        "/usr/bin/tar",
        ["--no-xattrs", "--uid", "0", "--gid", "0", "--uname", "", "--gname", ""].concat([
          "--options",
          "xz:threads=0",
          "-cJf",
          file,
          "-C",
          work,
          "manifest.json",
          "files",
          "helper",
        ]),
      );
      const bytes = NodeFS.readFileSync(file);
      return { name, sha256: sha256(bytes), size: bytes.length };
    };
    const archive = archiveOf("", { files });
    // The complete one carries what the app would have supplied as well.
    const shared = NodePath.join(work, "shared");
    if (NodeFS.existsSync(shared)) {
      NodeFS.cpSync(shared, NodePath.join(work, "files"), { recursive: true });
    }
    const release: Release = {
      format: RELEASE_FORMAT,
      appVersion,
      commit,
      sequence: Date.now(),
      changes,
      archive,
      complete: archiveOf("-complete", { files: complete }),
    };
    // Written last: update.sh treats it as "ready to upload".
    const key = NodeFS.readFileSync(PRIVATE_KEY_FILE, "utf8");
    NodeFS.writeFileSync(NodePath.join(out, DESCRIPTOR), signRelease(release, key));
    return release;
  } finally {
    NodeFS.rmSync(work, { recursive: true, force: true });
  }
}

function upload(out: string, repository: string) {
  const descriptor = NodePath.join(out, DESCRIPTOR);
  const { payload } = JSON.parse(NodeFS.readFileSync(descriptor, "utf8")) as { payload: string };
  const release = JSON.parse(payload) as Release;
  const tag = releaseTag(release.appVersion);
  // The owner's account, whichever one is active in gh.
  const token = NodeChildProcess.execFileSync(
    "gh",
    ["auth", "token", "--hostname", "github.com", "--user", repository.split("/")[0] ?? ""],
    { encoding: "utf8" },
  ).trim();
  const gh = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("gh", [...args, "--repo", repository], {
      encoding: "utf8",
      env: { ...process.env, GH_TOKEN: token },
      timeout: 10 * 60_000,
    });
  const notes = releaseNotes(release.appVersion, changesFile());
  const tags = JSON.parse(gh("release", "list", "--limit", "200", "--json", "tagName")) as Array<{
    tagName: string;
  }>;
  if (!tags.some((entry) => entry.tagName === tag)) {
    const title = `Better T3 for ${release.appVersion}`;
    const target = ["--target", release.commit, "--latest=false"];
    gh("release", "create", tag, ...target, "--title", title, "--notes", notes);
  }
  // The description goes last, so it never names an archive that isn't there yet.
  for (const archive of [release.archive, release.complete]) {
    if (archive) gh("release", "upload", tag, NodePath.join(out, archive.name), "--clobber");
  }
  gh("release", "upload", tag, descriptor, "--clobber");
  // New installs without a build for their version read /releases/latest/download.
  gh("release", "edit", tag, "--latest", "--notes", notes);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const [first, second, third, fourth] = args;
  if (command === "keygen" && first) keygen(first);
  else if (command === "pack" && first && second && third && fourth) {
    const { archive } = pack(first, second, third, fourth);
    console.log(`Packed ${archive.name} (${(archive.size / 1e6).toFixed(1)} MB)`);
  } else if (command === "upload" && first && second) upload(first, second);
  else if (command === "notes" && first) console.log(releaseNotes(first, changesFile()));
  else {
    console.error(
      "Usage: keygen <file> | pack <build> <out> <version> <commit> | upload <out> <owner/repo> | notes <version>",
    );
    process.exit(1);
  }
}
