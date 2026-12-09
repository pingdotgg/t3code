import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// The SSH device bootstrap ships this factory to hosts without a Refresh install.
function makeRefreshHome(fs, os, path) {
  const operations = {
    resolveRefreshHome(env, cliBaseDir, options = {}) {
      const paths = options.paths ?? path;
      const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
      const explicit = [cliBaseDir, env.REFRESH_HOME, env.T3CODE_HOME]
        .map((value) => value?.trim())
        .find(Boolean);
      const resolved =
        explicit === "~"
          ? home
          : explicit && /^~[/\\]/.test(explicit)
            ? paths.join(home, explicit.slice(2))
            : explicit;
      return {
        baseDir:
          resolved === undefined
            ? paths.join(home, ".refresh")
            : paths.resolve(options.cwd ?? ".", resolved),
        isExplicit: explicit !== undefined,
        legacySourceDir: paths.join(home, ".t3"),
      };
    },

    directoryExists(target) {
      const stat = fs.statSync(target, { throwIfNoEntry: false });
      if (stat === undefined) return false;
      if (!stat.isDirectory()) throw new Error(`Expected a directory at ${target}`);
      return true;
    },

    ensureInitializedHomeSync({ baseDir, isExplicit, legacySourceDir }) {
      const existing = { state: "existing", baseDir };
      if (operations.directoryExists(baseDir)) return existing;
      if (isExplicit || !operations.directoryExists(legacySourceDir)) {
        const created = fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
        return created === undefined ? existing : { state: "fresh", baseDir };
      }

      const staging = fs.mkdtempSync(path.join(path.dirname(baseDir), ".refresh-migrate-"));
      try {
        const copy = path.join(staging, "home");
        fs.cpSync(fs.realpathSync(legacySourceDir), copy, {
          recursive: true,
          verbatimSymlinks: true,
          preserveTimestamps: true,
        });
        if (operations.directoryExists(baseDir)) return existing;
        try {
          fs.renameSync(copy, baseDir);
        } catch (error) {
          if (operations.directoryExists(baseDir)) return existing;
          throw error;
        }
        return { state: "migrated", baseDir, copiedFrom: legacySourceDir };
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
    },
  };
  return operations;
}

export const { resolveRefreshHome, ensureInitializedHomeSync } = makeRefreshHome(
  NodeFS,
  NodeOS,
  NodePath,
);

export async function ensureInitializedHome(resolution) {
  return ensureInitializedHomeSync(resolution);
}

export const refreshHomeScript = () =>
  `(${makeRefreshHome.toString()})(require('node:fs'), require('node:os'), require('node:path'))`;
