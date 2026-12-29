// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive git and cp directly and read raw stat data.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";

import {
  indexEntryStat,
  indexHasAdditionalEntries,
  inspectIndex,
  parseIndex,
  restatIndex,
} from "./gitIndexStat.ts";

const BOM_FILENAME = "\uFEFFnotes.txt";
const windows = HostProcess.Platform.defaultValue() === "win32";

const git = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...env },
    encoding: "utf8",
  });

// A repository whose checkout in `source` was written by Git with its own index, then copied
// to `copy` the way a clone would: same contents and mtimes, new inodes and ctimes.
const makeCopiedCheckout = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "git-index-stat-"));
    const repo = NodePath.join(root, "repo");
    NodeFS.mkdirSync(repo);
    git(repo, ["init", "-q"]);
    if (windows) git(repo, ["config", "core.symlinks", "false"]);
    git(repo, ["config", "filter.probe.clean", "echo read >> ../clean-runs; cat"]);
    NodeFS.writeFileSync(NodePath.join(repo, ".gitattributes"), "*.txt filter=probe\n");
    NodeFS.mkdirSync(NodePath.join(repo, "nested"));
    NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "alpha\n");
    NodeFS.writeFileSync(NodePath.join(repo, BOM_FILENAME), "notes\n");
    NodeFS.writeFileSync(NodePath.join(repo, "nested", "b.txt"), "beta\n");
    NodeFS.writeFileSync(NodePath.join(repo, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    if (windows) NodeFS.writeFileSync(NodePath.join(repo, "link"), "a.txt");
    else NodeFS.symlinkSync("a.txt", NodePath.join(repo, "link"));
    git(repo, ["add", "."]);
    if (windows) {
      const target = git(repo, ["rev-parse", ":link"]).trim();
      git(repo, ["update-index", "--cacheinfo", `120000,${target},link`]);
      git(repo, ["update-index", "--chmod=+x", "run.sh"]);
    }
    git(repo, ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "init"]);
    const tree = git(repo, ["rev-parse", "HEAD^{tree}"]).trim();
    const source = NodePath.join(root, "source");
    const sourceIndex = NodePath.join(root, "source.index");
    NodeFS.mkdirSync(source);
    const env = { GIT_INDEX_FILE: sourceIndex };
    git(
      repo,
      ["-c", "index.version=2", `--work-tree=${source}`, "read-tree", "--reset", "-u", tree],
      env,
    );
    // Old mtimes keep every entry clear of Git's racy-clean re-read.
    for (const name of ["a.txt", "nested/b.txt", "run.sh", ".gitattributes", BOM_FILENAME]) {
      NodeFS.utimesSync(NodePath.join(source, name), 1_000_000, 1_000_000);
    }
    git(
      repo,
      ["-c", "index.version=2", `--work-tree=${source}`, "update-index", "-q", "--refresh"],
      env,
    );
    const copy = NodePath.join(root, "copy");
    if (windows) NodeFS.cpSync(source, copy, { recursive: true });
    else NodeChildProcess.execFileSync("cp", ["-a", source, copy]);
    // Setup ran the filter itself; only reads after this point count.
    NodeFS.rmSync(NodePath.join(root, "clean-runs"), { force: true });
    return { root, repo, source, sourceIndex, copy };
  }),
  ({ root }) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
);

const statAll = (root: string, paths: ReadonlyArray<string>) =>
  paths.map((entryPath) => {
    try {
      return indexEntryStat(
        NodeFS.lstatSync(NodePath.join(root, entryPath), { bigint: true }),
        windows,
      );
    } catch {
      return undefined;
    }
  });

describe.skipIf(!windows && !symlinksSupported)("restatIndex", () => {
  it.effect("makes Git trust copied files without reading them", () =>
    Effect.gen(function* () {
      const { root, repo, sourceIndex, copy } = yield* makeCopiedCheckout;
      const parsed = parseIndex(NodeFS.readFileSync(sourceIndex));
      assert.isNotNull(parsed);
      const paths = parsed!.entries.map((entry) => entry.path);
      assert.deepStrictEqual(paths, [
        ".gitattributes",
        "a.txt",
        "link",
        "nested/b.txt",
        "run.sh",
        BOM_FILENAME,
      ]);

      const restated = restatIndex(parsed!, statAll(copy, paths), { verify: true, windows });
      assert.isNotNull(restated);
      const copyIndex = NodePath.join(root, "copy.index");
      NodeFS.writeFileSync(copyIndex, restated!);
      const status = git(
        repo,
        [`--work-tree=${copy}`, "status", "--porcelain", "--untracked-files=no"],
        {
          GIT_INDEX_FILE: copyIndex,
        },
      );
      assert.equal(status, "");
      assert.isFalse(NodeFS.existsSync(NodePath.join(root, "clean-runs")));
    }),
  );

  it.effect("rejects a copy whose file no longer matches what Git recorded", () =>
    Effect.gen(function* () {
      const { sourceIndex, copy } = yield* makeCopiedCheckout;
      const parsed = parseIndex(NodeFS.readFileSync(sourceIndex))!;
      const paths = parsed.entries.map((entry) => entry.path);
      NodeFS.writeFileSync(NodePath.join(copy, "a.txt"), "ALPHA\n");
      assert.isNull(restatIndex(parsed, statAll(copy, paths), { verify: true, windows }));
      assert.isNotNull(restatIndex(parsed, statAll(copy, paths), { verify: false, windows }));
    }),
  );

  it.effect("distinguishes ReFS file IDs that differ only above bit 32", () =>
    Effect.gen(function* () {
      const { sourceIndex, copy } = yield* makeCopiedCheckout;
      const parsed = parseIndex(NodeFS.readFileSync(sourceIndex))!;
      const stats = parsed.entries.map(({ path }, index) => {
        const stat = NodeFS.lstatSync(NodePath.join(copy, path), { bigint: true });
        return indexEntryStat({ ...stat, ino: 1n + (BigInt(index) << 32n) }, true);
      });
      const two = { ...parsed, entries: parsed.entries.slice(0, 2) };
      const options = { verify: true, windows: true };
      assert.isNotNull(restatIndex(two, stats, options));
      stats[1] = { ...stats[1]!, ino: stats[0]!.ino };
      assert.isNull(restatIndex(two, stats, options));
    }),
  );
});

describe("inspectIndex", () => {
  it.effect(
    "detects clean, assume-unchanged, and skip-worktree entries and falls back on unsupported indexes",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "git-index-flags-"))),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const repo = NodePath.join(root, "repo");
        NodeFS.mkdirSync(repo);
        git(repo, ["init", "-q"]);
        NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "alpha\n");
        NodeFS.writeFileSync(NodePath.join(repo, "b.txt"), "beta\n");
        git(repo, ["add", "."]);
        git(repo, ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "init"]);
        const indexPath = NodePath.join(repo, ".git", "index");
        // Untracked-cache and fsmonitor extensions hold no entry flags, so the scan reads past them.
        git(repo, ["config", "core.untrackedCache", "true"]);
        git(repo, ["update-index", "--untracked-cache"]);
        git(repo, ["config", "core.fsmonitor", "printf tok1\\\\0"]);
        git(repo, ["update-index", "--fsmonitor"]);
        git(repo, ["status"]);
        const withCaches = NodeFS.readFileSync(indexPath);
        assert.isTrue(withCaches.includes("UNTR") && withCaches.includes("FSMN"));
        assert.isNull(parseIndex(withCaches));

        assert.strictEqual(inspectIndex(withCaches)?.flagged, false);

        git(repo, ["update-index", "--assume-unchanged", "a.txt"]);
        assert.strictEqual(inspectIndex(NodeFS.readFileSync(indexPath))?.flagged, true);

        git(repo, ["update-index", "--no-assume-unchanged", "a.txt"]);
        assert.strictEqual(inspectIndex(NodeFS.readFileSync(indexPath))?.flagged, false);

        git(repo, ["update-index", "--skip-worktree", "b.txt"]);
        assert.strictEqual(inspectIndex(NodeFS.readFileSync(indexPath))?.flagged, true);

        git(repo, ["update-index", "--no-skip-worktree", "b.txt"]);
        assert.strictEqual(inspectIndex(NodeFS.readFileSync(indexPath))?.flagged, false);

        // Unsupported v4 and split-index formats return null so callers fall back to Git.
        git(repo, ["update-index", "--index-version", "4"]);
        assert.isNull(inspectIndex(NodeFS.readFileSync(indexPath)));

        git(repo, ["update-index", "--index-version", "2"]);
        git(repo, ["update-index", "--split-index"]);
        assert.isNull(inspectIndex(NodeFS.readFileSync(indexPath)));
      }),
  );

  it.effect("falls back on unknown required extensions and scans unknown optional ones", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "git-index-req-"))),
        (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const repo = NodePath.join(root, "repo");
      NodeFS.mkdirSync(repo);
      git(repo, ["init", "-q"]);
      NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "alpha\n");
      git(repo, ["add", "."]);
      git(repo, ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "init"]);
      const base = NodeFS.readFileSync(NodePath.join(repo, ".git", "index"));

      const appendExtension = (signature: string): Buffer => {
        const extension = Buffer.alloc(8);
        extension.write(signature, 0, 4, "ascii");
        const body = Buffer.concat([base.subarray(0, base.length - 20), extension]);
        return Buffer.concat([body, NodeCrypto.createHash("sha1").update(body).digest()]);
      };

      const withOptional = appendExtension("FOOO");
      assert.strictEqual(inspectIndex(withOptional)?.flagged, false);
      assert.strictEqual(indexHasAdditionalEntries(withOptional, base), false);

      const withRequired = appendExtension("test");
      assert.isNull(parseIndex(withRequired));
      assert.isNull(inspectIndex(withRequired));
      assert.isNull(indexHasAdditionalEntries(withRequired, base));
    }),
  );
});

describe("indexHasAdditionalEntries", () => {
  it.effect(
    "detects staged additions respecting prefix and ignorePaths, and falls back on unsupported indexes",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "git-index-extra-"))),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const repo = NodePath.join(root, "repo");
        NodeFS.mkdirSync(NodePath.join(repo, "sub"), { recursive: true });
        git(repo, ["init", "-q"]);
        NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "alpha\n");
        git(repo, ["add", "."]);
        git(repo, ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "init"]);
        const indexPath = NodePath.join(repo, ".git", "index");
        const base = NodeFS.readFileSync(indexPath);

        assert.strictEqual(indexHasAdditionalEntries(base, base), false);
        assert.strictEqual(indexHasAdditionalEntries(base, null), true);

        NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), "edited\n");
        git(repo, ["add", "a.txt"]);
        assert.strictEqual(indexHasAdditionalEntries(NodeFS.readFileSync(indexPath), base), false);

        NodeFS.writeFileSync(NodePath.join(repo, "sub", "b.txt"), "beta\n");
        git(repo, ["add", "sub/b.txt"]);
        const withSub = NodeFS.readFileSync(indexPath);
        assert.strictEqual(indexHasAdditionalEntries(withSub, base), true);
        assert.strictEqual(indexHasAdditionalEntries(withSub, base, { prefix: "other/" }), false);
        assert.strictEqual(indexHasAdditionalEntries(withSub, base, { prefix: "sub/" }), true);
        assert.strictEqual(
          indexHasAdditionalEntries(withSub, base, { prefix: "other/", ignoreCase: true }),
          false,
        );
        assert.strictEqual(
          indexHasAdditionalEntries(withSub, base, { prefix: "SUB/", ignoreCase: true }),
          true,
        );
        assert.strictEqual(
          indexHasAdditionalEntries(withSub, base, { ignorePaths: new Set(["sub/b.txt"]) }),
          false,
        );

        git(repo, ["update-index", "--index-version", "4"]);
        assert.isNull(indexHasAdditionalEntries(NodeFS.readFileSync(indexPath), base));
      }),
  );
});
