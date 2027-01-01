// oxlint-disable effecttsgo/node-builtin-import -- Test fixtures create real Git repositories and loose objects on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { resolveLooseCheckpointCommit } from "./gitLooseCheckpointRef.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";

const TEST_REF = CheckpointRef.make("refs/t3/checkpoints/testscope/turn/1");

const makeTempRoot = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-loose-ref-"));

const sanitizedFixtureGitEnv = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const sanitized: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(VcsProcess.unsetInheritedRepositoryEnv(env, platform))) {
    delete sanitized[key];
  }
  return sanitized;
};

const makeGitFixture = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => {
  const gitEnv = sanitizedFixtureGitEnv(env, platform);
  const runGit = (cwd: string, ...args: ReadonlyArray<string>): string =>
    NodeChildProcess.execFileSync(
      "git",
      ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
      { encoding: "utf8", env: gitEnv },
    ).trim();
  const hashCommitLiterally = (cwd: string, input: string): string =>
    NodeChildProcess.execFileSync(
      "git",
      ["-C", cwd, "hash-object", "-t", "commit", "--literally", "-w", "--stdin"],
      { input, encoding: "utf8", env: gitEnv },
    ).trim();
  const initRepoWithCheckpoint = (root: string, name = "repo") => {
    const cwd = NodePath.join(root, name);
    NodeFS.mkdirSync(cwd, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, "file.txt"), "hello\n");
    runGit(root, "init", "-q", cwd);
    runGit(cwd, "add", "-A");
    runGit(cwd, "commit", "-qm", "init");
    const commitOid = runGit(cwd, "rev-parse", "HEAD");
    runGit(cwd, "update-ref", TEST_REF, commitOid);
    return { cwd, commitOid };
  };
  return { runGit, hashCommitLiterally, initRepoWithCheckpoint };
};

const makeCountedDriverLayer = (root: string, onRun: (args: ReadonlyArray<string>) => void) => {
  const countedVcsProcess = Layer.effect(
    VcsProcess.VcsProcess,
    Effect.map(VcsProcess.VcsProcess, (inner) => ({
      run: (input: VcsProcess.VcsProcessInput) =>
        Effect.suspend(() => {
          onRun(input.args);
          return inner.run(input);
        }),
    })),
  ).pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(ProcessRunner.layer),
    Layer.provideMerge(ProcessLauncher.layerServer),
  );
  return CheckpointStore.layer.pipe(
    Layer.provideMerge(VcsDriverRegistry.layer),
    Layer.provideMerge(countedVcsProcess),
    Layer.provideMerge(ServerConfig.ServerConfig.layerTest(root, { prefix: "t3-loose-ref-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, { HOME: root, GIT_CONFIG_NOSYSTEM: "true" }),
    ),
  );
};

it.effect(
  "resolves loose checkpoint refs with zero Git spawns across checkouts, worktrees, and separate git dirs",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const hostEnv = yield* HostProcess.Environment;
      const { runGit, initRepoWithCheckpoint } = makeGitFixture(hostEnv, platform);
      const root = makeTempRoot();
      try {
        const { cwd: normalRepo, commitOid } = initRepoWithCheckpoint(root, "normal");

        // Linked worktree with absolute gitdir (default `git worktree add`).
        const absWorktree = NodePath.join(root, "wt-abs");
        runGit(normalRepo, "worktree", "add", "-q", "-b", "wt-abs", absWorktree);

        // Linked worktree with relative gitdir.
        const relWorktree = NodePath.join(root, "wt-rel");
        runGit(normalRepo, "worktree", "add", "-q", "-b", "wt-rel", relWorktree);
        const relAdmin = NodePath.join(normalRepo, ".git", "worktrees", "wt-rel");
        NodeFS.writeFileSync(
          NodePath.join(relWorktree, ".git"),
          `gitdir: ${NodePath.relative(relWorktree, relAdmin)}\n`,
        );

        // Linked worktree attached to a bare repository (`core.bare = true` in commonDir).
        const bareRepo = NodePath.join(root, "bare.git");
        runGit(root, "clone", "-q", "--bare", normalRepo, bareRepo);
        runGit(bareRepo, "update-ref", TEST_REF, commitOid);
        const bareWorktree = NodePath.join(root, "wt-bare");
        runGit(bareRepo, "worktree", "add", "-q", "-b", "wt-bare", bareWorktree);

        // Separate git dir (same layout as a submodule `.git` file without `commondir`).
        const separateCheckout = NodePath.join(root, "separate");
        const separateGitDir = NodePath.join(root, "separate-gitdir");
        runGit(root, "init", "-q", `--separate-git-dir=${separateGitDir}`, separateCheckout);
        NodeFS.writeFileSync(NodePath.join(separateCheckout, "a.txt"), "sep\n");
        runGit(separateCheckout, "add", "-A");
        runGit(separateCheckout, "commit", "-qm", "sep");
        const sepOid = runGit(separateCheckout, "rev-parse", "HEAD");
        runGit(separateCheckout, "update-ref", TEST_REF, sepOid);

        const spawns: Array<ReadonlyArray<string>> = [];
        const layer = makeCountedDriverLayer(root, (args) => spawns.push(args));

        yield* Effect.gen(function* () {
          const driver = yield* GitVcsDriver.makeVcsDriver;
          for (const [label, cwd] of [
            ["normal", normalRepo],
            ["wt-abs", absWorktree],
            ["wt-rel", relWorktree],
            ["wt-bare", bareWorktree],
            ["separate", separateCheckout],
          ] as const) {
            spawns.length = 0;
            const exists = yield* driver.checkpoints.hasCheckpointRef({
              cwd,
              checkpointRef: TEST_REF,
            });
            assert.isTrue(exists, `expected ${label} checkpoint ref to exist`);
            if (platform === "win32") {
              assert.isAbove(spawns.length, 0, `expected Git fallback on Windows for ${label}`);
            } else {
              assert.lengthOf(spawns, 0, `expected zero Git spawns for ${label}`);
            }
          }
        }).pipe(Effect.provide(layer));
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it.effect("falls back to Git for missing, non-commit, corrupt, and packed checkpoints", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    const { runGit, initRepoWithCheckpoint } = makeGitFixture(hostEnv, platform);
    const root = makeTempRoot();
    try {
      const { cwd, commitOid } = initRepoWithCheckpoint(root, "invalid-cases");
      const blobOid = runGit(cwd, "rev-parse", "HEAD:file.txt");
      const treeOid = runGit(cwd, "rev-parse", "HEAD^{tree}");
      const refFile = NodePath.join(cwd, ".git", TEST_REF);

      const spawns: Array<ReadonlyArray<string>> = [];
      const layer = makeCountedDriverLayer(root, (args) => spawns.push(args));

      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.makeVcsDriver;

        // Missing commit object (40 zeros).
        NodeFS.writeFileSync(refFile, `${"0".repeat(40)}\n`);
        spawns.length = 0;
        assert.isFalse(
          yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: TEST_REF }),
        );
        assert.isAbove(spawns.length, 0);

        // Loose blob object: exists on disk, but is not a commit (Git exits 1 with stderr error).
        NodeFS.writeFileSync(refFile, `${blobOid}\n`);
        spawns.length = 0;
        const blobError = yield* driver.checkpoints
          .hasCheckpointRef({ cwd, checkpointRef: TEST_REF })
          .pipe(Effect.flip);
        assert.strictEqual(blobError._tag, "VcsProcessExitError");
        assert.isAbove(spawns.length, 0);

        // Loose tree object: exists on disk, but is not a commit (Git exits 1 with stderr error).
        NodeFS.writeFileSync(refFile, `${treeOid}\n`);
        spawns.length = 0;
        const treeError = yield* driver.checkpoints
          .hasCheckpointRef({ cwd, checkpointRef: TEST_REF })
          .pipe(Effect.flip);
        assert.strictEqual(treeError._tag, "VcsProcessExitError");
        assert.isAbove(spawns.length, 0);

        // Symbolic ref pointing at HEAD: falls back to Git (which resolves it).
        NodeFS.writeFileSync(refFile, "ref: refs/heads/main\n");
        spawns.length = 0;
        assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: TEST_REF }));
        assert.isAbove(spawns.length, 0);

        // Restore valid ref, then pack refs and objects: falls back to Git and still returns true.
        runGit(cwd, "update-ref", TEST_REF, commitOid);
        runGit(cwd, "pack-refs", "--all");
        runGit(cwd, "repack", "-adq");
        spawns.length = 0;
        assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: TEST_REF }));
        assert.isAbove(spawns.length, 0);
      }).pipe(Effect.provide(layer));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.effect("falls back for SHA-256 repositories with forged 40-character loose refs", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    const { runGit } = makeGitFixture(hostEnv, platform);
    const root = makeTempRoot();
    try {
      const cwd = NodePath.join(root, "sha256-repo");
      NodeFS.mkdirSync(cwd, { recursive: true });
      runGit(root, "init", "-q", "--object-format=sha256", cwd);
      NodeFS.writeFileSync(NodePath.join(cwd, "a.txt"), "hi\n");
      runGit(cwd, "add", "-A");
      runGit(cwd, "commit", "-qm", "init");

      // Write a 40-char ref file into the SHA-256 repository.
      const refFile = NodePath.join(cwd, ".git", TEST_REF);
      NodeFS.mkdirSync(NodePath.dirname(refFile), { recursive: true });
      NodeFS.writeFileSync(refFile, `${"a".repeat(40)}\n`);

      const spawns: Array<ReadonlyArray<string>> = [];
      const layer = makeCountedDriverLayer(root, (args) => spawns.push(args));
      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.makeVcsDriver;
        assert.isFalse(
          yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: TEST_REF }),
        );
        assert.isAbove(spawns.length, 0);
      }).pipe(Effect.provide(layer));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.effect("preserves VCS registry selection and error semantics for .t3code/vcs.json", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    const { initRepoWithCheckpoint } = makeGitFixture(hostEnv, platform);
    const root = makeTempRoot();
    try {
      const { cwd } = initRepoWithCheckpoint(root, "jj-configured");
      NodeFS.mkdirSync(NodePath.join(cwd, ".t3code"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(cwd, ".t3code", "vcs.json"),
        JSON.stringify({ vcs: { kind: "jj" } }),
      );

      const layer = makeCountedDriverLayer(root, () => {});
      yield* Effect.gen(function* () {
        const store = yield* CheckpointStore.CheckpointStore;
        const error = yield* store
          .hasCheckpointRef({ cwd, checkpointRef: TEST_REF })
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsUnsupportedOperationError");
      }).pipe(Effect.provide(layer));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "falls back for directory commondir redirects, reftable markers, symlink traversal, malformed config, and oversized metadata",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const hostEnv = yield* HostProcess.Environment;
      const { runGit, hashCommitLiterally, initRepoWithCheckpoint } = makeGitFixture(
        hostEnv,
        platform,
      );
      const root = makeTempRoot();
      try {
        const cleanEnv: NodeJS.ProcessEnv = { HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
        const expectedOnHost = (oid: string) => (platform === "win32" ? null : oid);
        const checkDirect = (cwd: string, env: NodeJS.ProcessEnv = cleanEnv) =>
          resolveLooseCheckpointCommit({
            cwd,
            checkpointRef: TEST_REF,
            env,
            platform,
          });

        // 1. Directory `.git` with `commondir` pointing to another repo lacking the ref.
        const { cwd: repoA } = initRepoWithCheckpoint(root, "dir-commondir-a");
        const repoB = NodePath.join(root, "dir-commondir-b");
        NodeFS.mkdirSync(repoB, { recursive: true });
        runGit(root, "init", "-q", repoB);
        NodeFS.writeFileSync(NodePath.join(repoA, ".git", "commondir"), `${repoB}/.git\n`);
        assert.isNull(yield* checkDirect(repoA));

        // 2. Stale loose ref alongside a `reftable` directory marker.
        const { cwd: reftableRepo } = initRepoWithCheckpoint(root, "reftable-marker");
        NodeFS.mkdirSync(NodePath.join(reftableRepo, ".git", "reftable"));
        assert.isNull(yield* checkDirect(reftableRepo));

        // 3. Symlink + `..` in `commondir`.
        const { cwd: symlinkRepo } = initRepoWithCheckpoint(root, "symlink-parent");
        const wtSymlink = NodePath.join(root, "wt-symlink");
        runGit(symlinkRepo, "worktree", "add", "-q", "-b", "wt-sym", wtSymlink);
        const wtAdmin = NodePath.join(symlinkRepo, ".git", "worktrees", "wt-symlink");
        NodeFS.symlinkSync(NodePath.join(symlinkRepo, ".git"), NodePath.join(wtAdmin, "link"));
        NodeFS.writeFileSync(NodePath.join(wtAdmin, "commondir"), "link/../.git\n");
        assert.isNull(yield* checkDirect(wtSymlink));

        // 4. Malformed `.git/config`.
        const { cwd: badConfigRepo } = initRepoWithCheckpoint(root, "bad-config");
        NodeFS.appendFileSync(NodePath.join(badConfigRepo, ".git", "config"), "\n[broken\n");
        assert.isNull(yield* checkDirect(badConfigRepo));

        // 5. `core.worktree` redirect in `.git/config`.
        const { cwd: worktreeConfigRepo } = initRepoWithCheckpoint(root, "core-worktree");
        runGit(worktreeConfigRepo, "config", "core.worktree", root);
        assert.isNull(yield* checkDirect(worktreeConfigRepo));

        // 6. Custom `GIT_CONFIG_GLOBAL` environment variable.
        const { cwd: envRepo, commitOid } = initRepoWithCheckpoint(root, "custom-env");
        assert.strictEqual(yield* checkDirect(envRepo), expectedOnHost(commitOid));
        assert.isNull(
          yield* checkDirect(envRepo, {
            ...cleanEnv,
            GIT_CONFIG_GLOBAL: NodePath.join(root, "custom.cfg"),
          }),
        );

        // 7. Oversized `.git` file (> 4 KiB cap) rejected without full read.
        const oversizedCwd = NodePath.join(root, "oversized-gitfile");
        NodeFS.mkdirSync(oversizedCwd, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(oversizedCwd, ".git"), `gitdir: ${"a".repeat(8_192)}\n`);
        assert.isNull(yield* checkDirect(oversizedCwd));

        // 8. Corrupt `.git/HEAD` rejected.
        const { cwd: badHeadRepo } = initRepoWithCheckpoint(root, "bad-head");
        NodeFS.writeFileSync(NodePath.join(badHeadRepo, ".git", "HEAD"), "garbage\n");
        assert.isNull(yield* checkDirect(badHeadRepo));

        // 9. Symlink + `..` in `cwd` must fall back to Git so symlink traversal matches chdir.
        const { cwd: repoSymA, commitOid: symOid } = initRepoWithCheckpoint(root, "sym-a");
        const repoSymB = NodePath.join(root, "sym-b");
        runGit(root, "clone", "-q", repoSymA, repoSymB);
        NodeFS.mkdirSync(NodePath.join(repoSymB, "sub"), { recursive: true });
        NodeFS.symlinkSync(NodePath.join(repoSymB, "sub"), NodePath.join(repoSymA, "link"));
        assert.strictEqual(yield* checkDirect(repoSymA), expectedOnHost(symOid));
        assert.isNull(yield* checkDirect(`${repoSymA}${NodePath.sep}link${NodePath.sep}..`));

        // 10. UTF-8 BOM-prefixed loose ref rejected (Git rejects BOM-prefixed refs).
        const { cwd: bomRepo, commitOid: bomOid } = initRepoWithCheckpoint(root, "bom-ref");
        NodeFS.writeFileSync(
          NodePath.join(bomRepo, ".git", TEST_REF),
          Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${bomOid}\n`, "ascii")]),
        );
        assert.isNull(yield* checkDirect(bomRepo));

        // 11. Malformed commit object (missing author/committer) rejected.
        const { cwd: bogusCommitRepo } = initRepoWithCheckpoint(root, "bogus-commit");
        const treeOid = runGit(bogusCommitRepo, "rev-parse", "HEAD^{tree}");
        const bogusOid = hashCommitLiterally(bogusCommitRepo, `tree ${treeOid}\n`);
        NodeFS.writeFileSync(NodePath.join(bogusCommitRepo, ".git", TEST_REF), `${bogusOid}\n`);
        assert.isNull(yield* checkDirect(bogusCommitRepo));

        // 12. Packed `refs/replace/<HEAD>` (even after removing loose `refs/replace` dir) rejected.
        const { cwd: packedReplaceRepo, commitOid: repOid } = initRepoWithCheckpoint(
          root,
          "packed-replace",
        );
        const blobOid = runGit(packedReplaceRepo, "rev-parse", "HEAD:file.txt");
        runGit(packedReplaceRepo, "update-ref", `refs/replace/${repOid}`, blobOid);
        runGit(packedReplaceRepo, "--no-replace-objects", "pack-refs", "--all");
        NodeFS.rmSync(NodePath.join(packedReplaceRepo, ".git", "refs", "replace"), {
          recursive: true,
          force: true,
        });
        runGit(packedReplaceRepo, "update-ref", TEST_REF, repOid);
        assert.isNull(yield* checkDirect(packedReplaceRepo));

        // 13. Invalid `[core]` setting (`filemode = garbage`) and bogus `GIT_CONFIG_NOSYSTEM`.
        const { cwd: badCoreRepo } = initRepoWithCheckpoint(root, "bad-core");
        assert.isNull(
          yield* checkDirect(badCoreRepo, { HOME: root, GIT_CONFIG_NOSYSTEM: "bogus" }),
        );
        NodeFS.appendFileSync(
          NodePath.join(badCoreRepo, ".git", "config"),
          "\n[core]\n\tfilemode = garbage\n",
        );
        assert.isNull(yield* checkDirect(badCoreRepo));

        // 14. Malformed `packed-refs` rejected.
        const { cwd: badPackedRepo } = initRepoWithCheckpoint(root, "bad-packed-refs");
        NodeFS.writeFileSync(
          NodePath.join(badPackedRepo, ".git", "packed-refs"),
          "not a valid packed-refs line\n",
        );
        assert.isNull(yield* checkDirect(badPackedRepo));

        // 15. Trailing garbage after a valid zlib stream in a loose commit object rejected.
        const { cwd: trailingZlibRepo, commitOid: trailingOid } = initRepoWithCheckpoint(
          root,
          "trailing-zlib",
        );
        const objPath = NodePath.join(
          trailingZlibRepo,
          ".git",
          "objects",
          trailingOid.slice(0, 2),
          trailingOid.slice(2),
        );
        const originalObj = NodeFS.readFileSync(objPath);
        NodeFS.chmodSync(objPath, 0o644);
        NodeFS.writeFileSync(objPath, Buffer.concat([originalObj, Buffer.from("junk")]));
        assert.isNull(yield* checkDirect(trailingZlibRepo));

        // 16. Invalid escape sequence and invalid/unsupported `.git/config` settings rejected.
        for (const [label, snippet] of [
          ["bad-escape", "\n[core]\n\teditor = bad\\zescape\n"],
          ["quoted-trailing-space", '\n[core]\n\tfilemode = "true "\n'],
          ["tab-escape-bool", "\n[core]\n\tfilemode = \\true\n"],
          ["comment-char", "\n[core]\n\tcommentChar = ab\n"],
          ["valueless-editor", "\n[core]\n\teditor\n"],
          ["valueless-untrackedcache", "\n[core]\n\tuntrackedCache\n"],
          ["tilde-hookspath", "\n[core]\n\thooksPath = ~nosuchuser12345/hooks\n"],
          ["nbsp-leading", "\n[core]\n\u00a0filemode = true\n"],
          ["push-default-typo", "\n[push]\n\tdefault = typo\n"],
          ["user-useconfigonly-invalid", "\n[user]\n\tuseConfigOnly = invalid\n"],
        ] as const) {
          const { cwd: cfgRepo } = initRepoWithCheckpoint(root, `cfg-${label}`);
          NodeFS.appendFileSync(NodePath.join(cfgRepo, ".git", "config"), snippet);
          assert.isNull(yield* checkDirect(cfgRepo), `expected fallback for ${label}`);
        }

        // 17. Symlinked loose ref file and symlinked HEAD rejected.
        const { cwd: symRefRepo, commitOid: symRefOid } = initRepoWithCheckpoint(root, "sym-ref");
        const realRefTarget = NodePath.join(root, "external-ref");
        NodeFS.writeFileSync(realRefTarget, `${symRefOid}\n`);
        const looseRefPath = NodePath.join(symRefRepo, ".git", TEST_REF);
        NodeFS.rmSync(looseRefPath);
        NodeFS.symlinkSync(realRefTarget, looseRefPath);
        assert.isNull(yield* checkDirect(symRefRepo));

        const { cwd: symHeadRepo } = initRepoWithCheckpoint(root, "sym-head");
        const realHeadTarget = NodePath.join(root, "external-head");
        NodeFS.writeFileSync(realHeadTarget, "ref: refs/heads/main\n");
        const headFilePath = NodePath.join(symHeadRepo, ".git", "HEAD");
        NodeFS.rmSync(headFilePath);
        NodeFS.symlinkSync(realHeadTarget, headFilePath);
        assert.isNull(yield* checkDirect(symHeadRepo));

        // 18. Unterminated `packed-refs` and mid-file comment lines rejected.
        const { cwd: unterminatedPackedRepo, commitOid: packedOid } = initRepoWithCheckpoint(
          root,
          "unterminated-packed",
        );
        NodeFS.writeFileSync(
          NodePath.join(unterminatedPackedRepo, ".git", "packed-refs"),
          `${packedOid} refs/heads/main`,
        );
        assert.isNull(yield* checkDirect(unterminatedPackedRepo));
        NodeFS.writeFileSync(
          NodePath.join(unterminatedPackedRepo, ".git", "packed-refs"),
          `${packedOid} refs/heads/main\n# stray comment\n`,
        );
        assert.isNull(yield* checkDirect(unterminatedPackedRepo));

        // 19. High-bit corrupted object header byte rejected (must not mask bit 7 via ascii decode).
        const { cwd: highBitRepo, commitOid: highBitOrigOid } = initRepoWithCheckpoint(
          root,
          "high-bit-obj",
        );
        const origObjPath = NodePath.join(
          highBitRepo,
          ".git",
          "objects",
          highBitOrigOid.slice(0, 2),
          highBitOrigOid.slice(2),
        );
        const inflated = NodeZlib.inflateSync(NodeFS.readFileSync(origObjPath));
        const corrupted = Buffer.from(inflated);
        corrupted[0] = corrupted[0]! | 0x80; // `'c' | 0x80` = 0xe3
        const corruptedOid = NodeChildProcess.execFileSync(
          "node",
          [
            "-e",
            "const c=require('node:crypto'),f=require('node:fs');process.stdout.write(c.createHash('sha1').update(f.readFileSync(0)).digest('hex'));",
          ],
          { input: corrupted, encoding: "utf8" },
        ).trim();
        const corruptedObjPath = NodePath.join(
          highBitRepo,
          ".git",
          "objects",
          corruptedOid.slice(0, 2),
          corruptedOid.slice(2),
        );
        NodeFS.mkdirSync(NodePath.dirname(corruptedObjPath), { recursive: true });
        NodeFS.writeFileSync(corruptedObjPath, NodeZlib.deflateSync(corrupted));
        NodeFS.writeFileSync(NodePath.join(highBitRepo, ".git", TEST_REF), `${corruptedOid}\n`);
        assert.isNull(yield* checkDirect(highBitRepo));

        // 20. Commit whose parent OID matches its tree OID rejected.
        const { cwd: treeParentRepo } = initRepoWithCheckpoint(root, "tree-as-parent");
        const tpTree = runGit(treeParentRepo, "rev-parse", "HEAD^{tree}");
        const tpCommit = hashCommitLiterally(
          treeParentRepo,
          `tree ${tpTree}\nparent ${tpTree}\nauthor a <a@b> 0 +0000\ncommitter a <a@b> 0 +0000\n\nmsg\n`,
        );
        NodeFS.writeFileSync(NodePath.join(treeParentRepo, ".git", TEST_REF), `${tpCommit}\n`);
        assert.isNull(yield* checkDirect(treeParentRepo));

        // 21. `.git/shallow` present (e.g. malformed shallow file) falls back to Git.
        const { cwd: shallowRepo } = initRepoWithCheckpoint(root, "bad-shallow");
        NodeFS.writeFileSync(NodePath.join(shallowRepo, ".git", "shallow"), "not-an-oid\n");
        assert.isNull(yield* checkDirect(shallowRepo));

        // 22. Invalid global `~/.gitconfig` (`[core] compression = 100`) falls back to Git.
        const { cwd: globalCfgRepo, commitOid: globalCfgOid } = initRepoWithCheckpoint(
          root,
          "global-cfg",
        );
        const cleanHome = NodePath.join(root, "clean-home");
        const badHome = NodePath.join(root, "bad-home");
        NodeFS.mkdirSync(cleanHome, { recursive: true });
        NodeFS.mkdirSync(badHome, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(badHome, ".gitconfig"), "[core]\n\tcompression = 100\n");
        assert.strictEqual(
          yield* checkDirect(globalCfgRepo, { HOME: cleanHome, GIT_CONFIG_NOSYSTEM: "1" }),
          expectedOnHost(globalCfgOid),
        );
        assert.isNull(
          yield* checkDirect(globalCfgRepo, { HOME: badHome, GIT_CONFIG_NOSYSTEM: "1" }),
        );

        // 23. Windows falls back to Git so native dubious-ownership checks are never bypassed.
        assert.isNull(
          yield* resolveLooseCheckpointCommit({
            cwd: globalCfgRepo,
            checkpointRef: TEST_REF,
            env: { HOME: cleanHome, GIT_CONFIG_NOSYSTEM: "1" },
            platform: "win32",
          }),
        );
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);
