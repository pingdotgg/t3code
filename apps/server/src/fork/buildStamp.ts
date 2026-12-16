/**
 * The build stamp (fork): writes which build this is into `serverBuild.stamp.json` as the server is bundled. Kind from
 * `INVAPP_BUILD_KIND` (zone, desk; dev unset); commit from `INVAPP_BUILD_COMMIT`, else what git archive wrote into
 * `fork/build-commit.txt` (`export-subst`), else `.fork-tree`, else null; the time it was built, in UTC.
 */
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console -- a build plugin, run by the bundler in Node, never in the server. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const ROOT = NodePath.resolve(import.meta.dirname, "../../../..");
export const STAMP_PATH = NodePath.join(import.meta.dirname, "serverBuild.stamp.json");
const KINDS = ["zone", "desk", "dev"] as const;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface BuildStamp {
  readonly kind: (typeof KINDS)[number];
  readonly commit: string | null;
  readonly builtAt: string;
}

const firstLine = (at: string): string => {
  try {
    return NodeFS.readFileSync(at, "utf8").split("\n")[0]!.trim();
  } catch {
    return "";
  }
};

/** The stamp of a build of the tree at `root`, made at `now`, as `environment` asks. */
export function stampOf(
  environment: Readonly<Record<string, string | undefined>>,
  root: string,
  now: Date,
): BuildStamp {
  const kind = environment.INVAPP_BUILD_KIND?.trim() || "dev";
  if (!(KINDS as ReadonlyArray<string>).includes(kind)) {
    throw new Error(`INVAPP_BUILD_KIND must be one of ${KINDS.join(", ")}, got "${kind}"`);
  }
  const given = environment.INVAPP_BUILD_COMMIT?.trim();
  if (given && !COMMIT.test(given)) {
    throw new Error(`INVAPP_BUILD_COMMIT must be a full commit id, got "${given}"`);
  }
  const commit =
    given ||
    [NodePath.join(root, "fork/build-commit.txt"), NodePath.join(root, ".fork-tree")]
      .map(firstLine)
      .find((line) => COMMIT.test(line)) ||
    null;
  return {
    kind: kind as BuildStamp["kind"],
    commit,
    builtAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

export function buildStampPlugin() {
  return {
    name: "invincible:build-stamp",
    load(id: string) {
      if (NodePath.resolve(id.split("?")[0]!) !== STAMP_PATH) return;
      const stamp = stampOf(process.env, ROOT, new Date());
      if (stamp.kind !== "dev" && stamp.commit === null) {
        console.warn(`build stamp: a ${stamp.kind} build that names no commit`);
      }
      return { code: JSON.stringify(stamp), moduleType: "json" as const };
    },
  };
}
