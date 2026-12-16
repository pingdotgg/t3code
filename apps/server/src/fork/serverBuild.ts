/**
 * Which build this server runs (fork), for its descriptor's `build`: what the build stamped into `serverBuild.stamp.json`
 * (`buildStamp.ts`, a plugin in the server's bundle), or, run from source, a dev build of the checkout's HEAD. Read
 * once at start, from files alone: no command runs and nothing leaves the machine.
 */
/* oxlint-disable effecttsgo/node-builtin-import -- read once, synchronously, as the descriptor is first built. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ServerBuild } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import stamp from "./serverBuild.stamp.json" with { type: "json" };

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const decodeStamp = Schema.decodeUnknownOption(ServerBuild);

const readText = (at: string): string | null => {
  try {
    return NodeFS.readFileSync(at, "utf8");
  } catch {
    return null;
  }
};

/** The git folder of the checkout `from` is in: `.git` itself, or the folder a worktree's `.git` file names. */
const gitDirOf = (from: string): string | null => {
  for (let dir = NodePath.resolve(from); ; dir = NodePath.dirname(dir)) {
    const at = NodePath.join(dir, ".git");
    const stat = NodeFS.statSync(at, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return at;
    const linked = stat?.isFile() ? /^gitdir: (.+)$/m.exec(readText(at) ?? "")?.[1] : undefined;
    if (linked !== undefined) return NodePath.resolve(dir, linked.trim());
    if (NodePath.dirname(dir) === dir) return null;
  }
};

/** The commit HEAD names in the checkout `from` is in, read from git's files; null outside one, or with no commit. */
export const checkoutHead = (from: string): string | null => {
  const gitDir = gitDirOf(from);
  if (gitDir === null) return null;
  const head = readText(NodePath.join(gitDir, "HEAD"))?.trim() ?? "";
  if (COMMIT.test(head)) return head;
  const ref = /^ref: (refs\/\S+)$/.exec(head)?.[1];
  if (ref === undefined) return null;
  const common = readText(NodePath.join(gitDir, "commondir"))?.trim();
  const commonDir = common ? NodePath.resolve(gitDir, common) : gitDir;
  for (const dir of [gitDir, commonDir]) {
    const loose = readText(NodePath.join(dir, ref))?.trim() ?? "";
    if (COMMIT.test(loose)) return loose;
  }
  for (const line of (readText(NodePath.join(commonDir, "packed-refs")) ?? "").split("\n")) {
    const [commit, name] = line.trim().split(" ");
    if (name === ref && commit !== undefined && COMMIT.test(commit)) return commit;
  }
  return null;
};

/**
 * The build a stamp says, read from `from`'s checkout when it is the source's own (a dev stamp with no build time, which
 * only the unbuilt file has). A stamp that can't be read is a dev build with nothing known.
 */
export const serverBuildOf = (raw: unknown, from: string): ServerBuild => {
  const build = Option.getOrElse(decodeStamp(raw), (): ServerBuild => ({
    kind: "dev",
    commit: null,
    builtAt: null,
  }));
  if (build.kind !== "dev" || build.commit !== null || build.builtAt !== null) return build;
  return { ...build, commit: checkoutHead(from) };
};

/** This server's build. */
export const serverBuild = (): ServerBuild => serverBuildOf(stamp, import.meta.dirname);
