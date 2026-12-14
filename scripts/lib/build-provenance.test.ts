// @effect-diagnostics nodeBuiltinImport:off - Builds throwaway Git repositories to resolve against.
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { resolveBuildProvenance, UNKNOWN_BUILD_PROVENANCE } from "./build-provenance.ts";

const roots: Array<string> = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => NodeFSP.rm(root, { recursive: true, force: true })),
  );
});

const fixtureEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: NodePath.join(NodeOS.tmpdir(), "build-provenance-no-global-gitconfig"),
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (root: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", ["-C", root, ...args], {
    env: fixtureEnv,
    encoding: "utf8",
  }).trim();
const write = (root: string, path: string, contents: string) =>
  NodeFSP.mkdir(NodePath.dirname(NodePath.join(root, path)), { recursive: true }).then(() =>
    NodeFSP.writeFile(NodePath.join(root, path), contents),
  );
const commit = (root: string, message: string) => {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", message);
  return git(root, "rev-parse", "HEAD");
};
const serverManifest = (fields: Record<string, unknown>) =>
  `${JSON.stringify({ name: "t3", version: "1.0.0", dependencies: { effect: "1" }, ...fields }, null, 2)}\n`;

/** A checkout whose `origin/main` is its first commit, tagged v1.0.0. */
async function checkout() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "build-provenance-"));
  roots.push(root);
  git(root, "init", "--quiet", "--initial-branch=main");
  await write(root, "apps/server/package.json", serverManifest({}));
  await write(root, "src/index.ts", "export {};\n");
  const main = commit(root, "first");
  git(root, "tag", "v1.0.0");
  git(root, "update-ref", "refs/remotes/origin/main", main);
  return { root, main };
}

const noGitHub = {};

describe("resolveBuildProvenance", () => {
  it("reports a clean default-branch checkout as its own commit", async () => {
    const { root, main } = await checkout();

    expect(await resolveBuildProvenance({ repoRoot: root, env: noGitHub })).toEqual({
      headSha: main,
      commitSha: main,
      dirty: false,
      gitVersion: "v1.0.0",
    });
  });

  it("leaves the index alone, so a git command beside it never meets index.lock", async () => {
    const { root } = await checkout();
    // A changed mtime with the same content is what a plain `git status` refreshes and writes back.
    const source = NodePath.join(root, "src/index.ts");
    const laterSeconds = (await NodeFSP.stat(source)).mtimeMs / 1000 + 60;
    await NodeFSP.utimes(source, laterSeconds, laterSeconds);
    const index = NodePath.join(root, ".git", "index");
    const before = await NodeFSP.readFile(index);

    await resolveBuildProvenance({ repoRoot: root, env: noGitHub });

    expect((await NodeFSP.readFile(index)).equals(before)).toBe(true);
  });

  it("keeps a release job's version alignment clean", async () => {
    const { root, main } = await checkout();
    await write(
      root,
      "apps/server/package.json",
      serverManifest({ version: "2026.1214.1", t3CodeVersion: "1.0.0" }),
    );

    expect(await resolveBuildProvenance({ repoRoot: root, env: noGitHub })).toMatchObject({
      commitSha: main,
      dirty: false,
      gitVersion: "v1.0.0",
    });
  });

  it("marks any other uncommitted change dirty", async () => {
    for (const [path, contents] of [
      ["src/index.ts", "export const changed = true;\n"],
      ["apps/server/package.json", serverManifest({ dependencies: { effect: "2" } })],
    ] as const) {
      const { root, main } = await checkout();
      await write(root, path, contents);

      expect(await resolveBuildProvenance({ repoRoot: root, env: noGitHub })).toMatchObject({
        commitSha: main,
        dirty: true,
        gitVersion: "v1.0.0-dirty",
      });
    }
  });

  it("reports a branch build as the default-branch commit it left from", async () => {
    const { root, main } = await checkout();
    git(root, "switch", "--quiet", "-c", "feature");
    await write(root, "src/index.ts", "export const feature = true;\n");
    const head = commit(root, "feature");

    const provenance = await resolveBuildProvenance({ repoRoot: root, env: noGitHub });
    expect(provenance).toMatchObject({ headSha: head, commitSha: main, dirty: true });
    expect(provenance.gitVersion).toBe(`v1.0.0-1-g${head.slice(0, 12)}`);
  });

  it("trusts a default-branch GitHub run's single-commit checkout", async () => {
    const { root, main } = await checkout();
    git(root, "update-ref", "-d", "refs/remotes/origin/main");

    expect(
      await resolveBuildProvenance({
        repoRoot: root,
        env: { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main" },
      }),
    ).toMatchObject({ commitSha: main, dirty: false });
    expect(
      await resolveBuildProvenance({
        repoRoot: root,
        env: { GITHUB_ACTIONS: "true", GITHUB_REF: "refs/pull/7/merge" },
      }),
    ).toMatchObject({ headSha: main, commitSha: null, dirty: null });
  });

  it("knows nothing outside the repository it was built from", async () => {
    const { root } = await checkout();
    const empty = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "build-provenance-none-"));
    roots.push(empty);

    expect(await resolveBuildProvenance({ repoRoot: empty, env: noGitHub })).toEqual(
      UNKNOWN_BUILD_PROVENANCE,
    );
    // An install unpacked inside another project's checkout.
    expect(
      await resolveBuildProvenance({ repoRoot: NodePath.join(root, "src"), env: noGitHub }),
    ).toEqual(UNKNOWN_BUILD_PROVENANCE);
  });
});
