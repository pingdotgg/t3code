"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parentPort } = require("node:worker_threads");
const zlib = require("node:zlib");

const MAX_COMMIT_BYTES = 1024 * 1024;

function readOptional(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Joined as text, so the kernel resolves `..` after a symlink the way it does for Git.
function resolveFrom(base, target) {
  return path.isAbsolute(target) ? target : `${base}/${target}`;
}

function findCommonDir(cwd) {
  const dotGit = `${cwd}/.git`;
  let gitDir = dotGit;
  if (!fs.statSync(dotGit).isDirectory()) {
    const link = /^gitdir: (.+?)[\r\n]*$/.exec(fs.readFileSync(dotGit, "utf8"));
    if (link === null) return null;
    gitDir = resolveFrom(cwd, link[1]);
  }
  const common = readOptional(`${gitDir}/commondir`);
  return common === null ? gitDir : resolveFrom(gitDir, common.replace(/[\r\n]+$/, ""));
}

// Returns the commit, or null for everything Git has to answer: an absent, packed or symbolic ref,
// a packed or damaged object, or a repository that stores refs or objects another way.
function resolveLooseCommit(cwd, ref) {
  const commonDir = findCommonDir(cwd);
  if (commonDir === null) return null;
  const oid = /^([0-9a-f]{40})\n$/.exec(fs.readFileSync(`${commonDir}/${ref}`, "utf8"))?.[1];
  if (oid === undefined) return null;
  // Git takes the ref and object formats from this file alone, never from global or included config.
  if (/\[\s*extensions/i.test(fs.readFileSync(`${commonDir}/config`, "utf8"))) return null;
  const object = zlib.inflateSync(
    fs.readFileSync(`${commonDir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`),
    { maxOutputLength: MAX_COMMIT_BYTES },
  );
  if (object.toString("latin1", 0, 7) !== "commit ") return null;
  return crypto.createHash("sha1").update(object).digest("hex") === oid ? oid : null;
}

parentPort.on("message", ({ id, cwd, ref }) => {
  let commit = null;
  try {
    commit = resolveLooseCommit(cwd, ref);
  } catch {}
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
  parentPort.postMessage({ id, commit });
});
// oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
parentPort.postMessage("ready");
