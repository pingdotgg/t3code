/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- lays out trees and runs git as a build would, at a fixed time. */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, it } from "vite-plus/test";

import { buildStampPlugin, STAMP_PATH, stampOf } from "./buildStamp.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
const made: Array<string> = [];
afterAll(() => {
  for (const dir of made) NodeFS.rmSync(dir, { recursive: true, force: true });
});
const NOW = new Date("2026-12-13T01:02:03.456Z");
const COMMIT = "3ab58d2623".padEnd(40, "0");
const OTHER = "4ab58d2623".padEnd(40, "0");

function tree(files: Record<string, string>): string {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "build-stamp-"));
  made.push(root);
  for (const [path, text] of Object.entries(files)) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, path), text);
  }
  return root;
}

it("a build with nothing said is a dev build, stamped with its time", () => {
  NodeAssert.deepEqual(stampOf({}, tree({}), NOW), {
    kind: "dev",
    commit: null,
    builtAt: "2026-12-13T01:02:03Z",
  });
});

it("the kind and commit the build script gives win", () => {
  const root = tree({ "fork/build-commit.txt": `${OTHER}\n` });
  NodeAssert.deepEqual(
    stampOf({ INVAPP_BUILD_KIND: "desk", INVAPP_BUILD_COMMIT: COMMIT }, root, NOW),
    { kind: "desk", commit: COMMIT, builtAt: "2026-12-13T01:02:03Z" },
  );
});

it("a tree git archive made names its commit, and before that .fork-tree", () => {
  const archived = tree({ "fork/build-commit.txt": `${COMMIT}\n`, ".fork-tree": `${OTHER}\n` });
  NodeAssert.equal(stampOf({ INVAPP_BUILD_KIND: "zone" }, archived, NOW).commit, COMMIT);
  // A checkout or a copy leaves the placeholder as it is; the gate's .fork-tree then names it.
  const copied = tree({ "fork/build-commit.txt": "$Format:%H$\n", ".fork-tree": `${OTHER}\n` });
  NodeAssert.equal(stampOf({}, copied, NOW).commit, OTHER);
  // sync-ultra.sh writes "changed" for a tree that isn't a commit's: no commit, not a guess.
  const changed = tree({ "fork/build-commit.txt": "$Format:%H$\n", ".fork-tree": "changed\n" });
  NodeAssert.equal(stampOf({}, changed, NOW).commit, null);
});

it("a kind or a commit it doesn't know stops the build", () => {
  NodeAssert.throws(
    () => stampOf({ INVAPP_BUILD_KIND: "nightly" }, tree({}), NOW),
    /must be one of/,
  );
  NodeAssert.throws(
    () => stampOf({ INVAPP_BUILD_COMMIT: "3ab58d2" }, tree({}), NOW),
    /a full commit id/,
  );
});

it("the plugin stands in for the server's stamp file alone", () => {
  const plugin = buildStampPlugin();
  NodeAssert.equal(
    plugin.load(NodePath.join(ROOT, "apps/server/src/fork/serverBuild.ts")),
    undefined,
  );
  const loaded = plugin.load(STAMP_PATH);
  NodeAssert.equal(loaded?.moduleType, "json");
  NodeAssert.equal(JSON.parse(loaded!.code).kind, process.env.INVAPP_BUILD_KIND?.trim() || "dev");
  // The source's own file is a dev build with nothing known, which the server reads as "run from source".
  NodeAssert.deepEqual(JSON.parse(NodeFS.readFileSync(STAMP_PATH, "utf8")), {
    kind: "dev",
    commit: null,
    builtAt: null,
  });
});

it("git archive fills in fork/build-commit.txt", () => {
  // The tree this runs from may itself be git archive's (the Ultra gate's), whose file already names a commit.
  const own = NodeFS.readFileSync(NodePath.join(ROOT, "fork/build-commit.txt"), "utf8");
  NodeAssert.match(own, /^(?:\$Format:%H\$|[0-9a-f]{40})\n$/);
  const repo = tree({
    "fork/build-commit.txt": "$Format:%H$\n",
    "fork/.gitattributes": NodeFS.readFileSync(NodePath.join(ROOT, "fork/.gitattributes"), "utf8"),
  });
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", repo, ...args], {
      env: { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q");
  git("add", "fork/build-commit.txt", "fork/.gitattributes");
  git("-c", "user.name=stamp", "-c", "user.email=stamp@example.invalid", "commit", "-qm", "stamp");
  const head = git("rev-parse", "HEAD").toString().trim();
  const out = tree({});
  NodeChildProcess.execFileSync("tar", ["-x", "-C", out], { input: git("archive", "HEAD") });
  NodeAssert.equal(stampOf({}, out, NOW).commit, head);
});
