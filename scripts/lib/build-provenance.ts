// @effect-diagnostics nodeBuiltinImport:off - The server build resolves its provenance before an Effect runtime exists.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { GIT_OUTPUT_MAX_BYTES } from "../../.github/scripts/git-history.cjs";
import { releasePackageFiles } from "./tagged-source-version.ts";

/** Which source a server build came from; every field is null when Git cannot tell. */
export interface BuildProvenance {
  readonly headSha: string | null;
  /** The default-branch commit the build contains: HEAD itself, or where HEAD's branch left it. */
  readonly commitSha: string | null;
  /** Whether the build differs from `commitSha`: commits past it or uncommitted changes. */
  readonly dirty: boolean | null;
  /** `git describe` of HEAD, ending in `-dirty` for uncommitted changes. */
  readonly gitVersion: string | null;
}

export const UNKNOWN_BUILD_PROVENANCE: BuildProvenance = {
  headSha: null,
  commitSha: null,
  dirty: null,
  gitVersion: null,
};

const DEFAULT_BRANCH = "main";
const exec = NodeUtil.promisify(NodeChildProcess.execFile);
// A Git hook exports these for its own repository; `-C` must decide which repository is read.
const GIT_LOCATION_VARIABLES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];

/**
 * Release jobs write the version they build into these manifests (scripts/update-release-package-versions.ts),
 * so a manifest that differs from HEAD only there is still HEAD's source.
 */
const RELEASE_ALIGNMENT_KEYS = ["version", "t3CodeVersion"];

export async function resolveBuildProvenance(input: {
  readonly repoRoot: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<BuildProvenance> {
  const env = input.env ?? process.env;
  const gitEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !GIT_LOCATION_VARIABLES.includes(key)),
    ),
    // A plain status may rewrite the index under index.lock, failing a commit another chat makes in this checkout.
    GIT_OPTIONAL_LOCKS: "0",
  };
  const git = async (...args: ReadonlyArray<string>) => {
    try {
      const { stdout } = await exec("git", ["-C", input.repoRoot, ...args], {
        encoding: "utf8",
        env: gitEnv,
        timeout: 10_000,
        killSignal: "SIGKILL",
        maxBuffer: GIT_OUTPUT_MAX_BYTES,
        windowsHide: true,
      });
      return stdout;
    } catch {
      return null;
    }
  };

  const [topLevel, headSha] =
    (await git("rev-parse", "--show-toplevel", "HEAD^{commit}"))?.trim().split("\n") ?? [];
  // An installed copy inside someone else's repository must not report that repository's commit.
  if (!topLevel || !headSha || !(await sameDirectory(topLevel, input.repoRoot))) {
    return UNKNOWN_BUILD_PROVENANCE;
  }

  const [mergeBase, status, described] = await Promise.all([
    git("merge-base", "HEAD", `refs/remotes/origin/${DEFAULT_BRANCH}`),
    git("status", "--porcelain=v1", "-z", "--untracked-files=no"),
    git("describe", "--tags", "--always", "--abbrev=12", "--match", "v[0-9]*", "HEAD"),
  ]);
  const uncommitted = status === null ? null : await hasSourceChanges(status, input.repoRoot, git);
  const version = described?.trim();
  const commitSha =
    mergeBase?.trim() ||
    // Release jobs check out one commit without remote refs; a run on the default branch builds it.
    (env.GITHUB_ACTIONS === "true" && env.GITHUB_REF === `refs/heads/${DEFAULT_BRANCH}`
      ? headSha
      : null);
  return {
    headSha,
    commitSha,
    dirty: commitSha === null || uncommitted === null ? null : commitSha !== headSha || uncommitted,
    gitVersion: version ? `${version}${uncommitted ? "-dirty" : ""}` : null,
  };
}

async function sameDirectory(left: string, right: string) {
  try {
    const [a, b] = await Promise.all([NodeFSP.realpath(left), NodeFSP.realpath(right)]);
    return NodePath.relative(a, b) === "";
  } catch {
    return false;
  }
}

async function hasSourceChanges(
  status: string,
  repoRoot: string,
  git: (...args: ReadonlyArray<string>) => Promise<string | null>,
) {
  const entries = status.split("\0").filter(Boolean);
  for (const entry of entries) {
    const path = entry.slice(3);
    if (
      /[RC]/.test(entry.slice(0, 2)) ||
      !(releasePackageFiles as ReadonlyArray<string>).includes(path)
    ) {
      return true;
    }
    const committed = await git("show", `HEAD:${path}`);
    const current = await NodeFSP.readFile(NodePath.join(repoRoot, path), "utf8").catch(() => null);
    if (committed === null || current === null) return true;
    if (!sameApartFromReleaseAlignment(committed, current)) return true;
  }
  return false;
}

function sameApartFromReleaseAlignment(committed: string, current: string) {
  try {
    const strip = (text: string) => {
      const manifest = JSON.parse(text) as Record<string, unknown>;
      for (const key of RELEASE_ALIGNMENT_KEYS) delete manifest[key];
      return JSON.stringify(manifest);
    };
    return strip(committed) === strip(current);
  } catch {
    return false;
  }
}
