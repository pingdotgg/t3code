// oxlint-disable effecttsgo/node-builtin-import -- a build step, not app code.
/// <reference types="node" />
import * as NodeChildProcess from "node:child_process";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

// ios-release-identity.ts sets this empty, so a new commit alone does not count as a changed app.
function readCommit(): string {
  if (process.env.T3_BUILD_COMMIT !== undefined) return process.env.T3_BUILD_COMMIT;
  try {
    return NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

/** Puts the commit the app is built from into `T3_COMMIT`. */
export default function buildCommit() {
  return {
    name: "t3-build-commit",
    options(options: BuildOptions) {
      return {
        ...options,
        transform: {
          ...options.transform,
          define: {
            ...options.transform?.define,
            T3_COMMIT: JSON.stringify(readCommit().slice(0, 9)),
          },
        },
      };
    },
  };
}
