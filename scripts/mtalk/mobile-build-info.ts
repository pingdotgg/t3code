// @effect-diagnostics globalDate:off -- Build stamps use the build machine clock outside an Effect runtime.
// @effect-diagnostics nodeBuiltinImport:off -- Expo build configuration and local install verification run before an Effect runtime exists.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

export function mobileBuildInfo(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  let commit = env.MTALK_MOBILE_COMMIT?.trim() || null;
  if (!commit) {
    try {
      commit = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: "pipe",
      }).trim();
    } catch {
      commit = null;
    }
  }
  return { commit, builtAt: env.MTALK_MOBILE_BUILT_AT?.trim() || new Date().toISOString() };
}

export function verifyMobileBuildInfo(
  configPath: string,
  expected: { readonly commit: string; readonly builtAt: string },
) {
  const config = JSON.parse(NodeFS.readFileSync(configPath, "utf8")) as {
    extra?: { mtalkBuild?: { commit?: string; builtAt?: string } };
  };
  if (
    config.extra?.mtalkBuild?.commit !== expected.commit ||
    config.extra?.mtalkBuild?.builtAt !== expected.builtAt
  ) {
    throw new Error("The built app has stale build information; run update:ios with --prebuild.");
  }
}

if (process.argv[2] === "--verify") {
  const path = process.argv[3];
  const commit = process.env.MTALK_MOBILE_COMMIT;
  const builtAt = process.env.MTALK_MOBILE_BUILT_AT;
  if (!path || !commit || !builtAt)
    throw new Error("Missing mobile build stamp or app.config path.");
  verifyMobileBuildInfo(path, { commit, builtAt });
}
