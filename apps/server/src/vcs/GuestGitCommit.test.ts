import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { GitCommandError } from "@t3tools/contracts/git";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import {
  ManagedGuestWorkspaceError,
  type GuestGitRequest,
  type GuestWorkspace,
} from "../workspace/ManagedGuestWorkspace.ts";
import { commitGuestGit, prepareGuestGitCommit } from "./GuestGitCommit.ts";
import { createGuestGitRef, switchGuestGitRef } from "./GuestGitActions.ts";

const refused = (phase: string, commit: Effect.Effect<string | null, GitCommandError>) =>
  commit.pipe(
    Effect.match({
      onFailure: (error) => error,
      onSuccess: () => assert.fail(`Expected Git to refuse ${phase}`),
    }),
  );

it.effect("commits selected guest files and preserves the index and Git state on failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const environment = yield* HostProcess.Environment;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-guest-commit-test-" });
    const run = Effect.fnUntraced(function* (input: GuestGitRequest, script?: string) {
      const result = yield* runner
        .run({
          command: script === undefined ? "git" : "/bin/sh",
          args:
            script === undefined
              ? input.args
              : ["-c", script.replace("cd /workspace\n", ""), "t3-guest-test", ...input.args],
          cwd,
          extendEnv: false,
          env: {
            PATH: environment.PATH,
            HOME: cwd,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
          stdin: input.stdin,
          maxOutputBytes: input.maxOutputBytes,
          outputMode: input.outputMode,
        })
        .pipe(Effect.mapError((cause) => new ManagedGuestWorkspaceError({ stage: "git", cause })));
      if (result.code === null) return yield* new ManagedGuestWorkspaceError({ stage: "git" });
      return { ...result, code: result.code };
    });
    const git = Effect.fnUntraced(function* (...args: string[]) {
      const result = yield* run({ args });
      assert.strictEqual(result.code, 0, result.stderr);
      return result.stdout;
    });
    const workspace: GuestWorkspace = {
      workspaceRoot: "/host/pool/slots/slot-01",
      fileOp: () => Effect.die("Unexpected file operation"),
      git: (input) => run(input),
      gitScript: (input) => run(input, input.script),
    };
    const selected = path.join(cwd, "selected.txt");
    const other = path.join(cwd, "other.txt");
    const index = path.join(cwd, ".git", "index");
    const indexLock = path.join(cwd, ".git", "index.lock");
    const mergeHead = path.join(cwd, ".git", "MERGE_HEAD");
    yield* git("init", "-q");
    yield* git("config", "user.name", "Guest Test");
    yield* git("config", "user.email", "guest@example.test");
    yield* git("config", "user.useConfigOnly", "true");
    yield* fs.writeFileString(selected, "original selected\n");
    yield* fs.writeFileString(other, "original other\n");
    const initial = yield* commitGuestGit(workspace, "Fixture");
    assert.strictEqual(yield* git("rev-parse", "HEAD"), `${initial}\n`);

    yield* fs.writeFileString(other, "staged other\n");
    yield* git("add", "other.txt");
    yield* fs.writeFileString(other, "working other\n");
    yield* fs.writeFileString(selected, "modified selected\n");
    yield* fs.writeFileString(path.join(cwd, "--new.txt"), "new\n");
    const before = yield* fs.readFile(index);
    const selection = ["selected.txt", "--new.txt"];
    const stagedObjects = (yield* fs.readDirectory(path.join(cwd, ".git", "objects"), {
      recursive: true,
    })).sort();
    const prepared = yield* prepareGuestGitCommit(workspace, selection);
    assert.isNotNull(prepared);
    assert.include(prepared?.stagedSummary, "selected.txt");
    assert.include(prepared?.stagedPatch, "+modified selected");
    assert.include(prepared?.stagedPatch, "+new");
    assert.notInclude(prepared?.stagedPatch, "other.txt");
    assert.deepStrictEqual(yield* fs.readFile(index), before);
    assert.deepStrictEqual(
      (yield* fs.readDirectory(path.join(cwd, ".git", "objects"), { recursive: true })).sort(),
      stagedObjects,
    );
    yield* fs.writeFileString(selected, "changed during generation\n");
    const stale = yield* refused(
      "a staged file changed during generation",
      commitGuestGit(workspace, "Stale generated message", selection, prepared?.snapshot),
    );
    assert.match(stale.detail, /staged guest changes moved/);
    assert.strictEqual(yield* git("rev-parse", "HEAD"), `${initial}\n`);
    assert.deepStrictEqual(yield* fs.readFile(index), before);
    yield* fs.writeFileString(selected, "large intentional diff\n".repeat(4_000));
    const bounded = yield* prepareGuestGitCommit(workspace, selection);
    assert.isTrue(bounded?.stagedPatch.endsWith("[truncated]"));
    assert.isAtMost(bounded?.stagedPatch.length ?? 0, 64 * 1024 + 16);
    yield* fs.writeFileString(selected, "modified selected\n");
    const branch = (yield* git("symbolic-ref", "HEAD")).trim();
    yield* git("branch", "another-branch");
    yield* git("symbolic-ref", "HEAD", "refs/heads/another-branch");
    const differentBranch = yield* refused(
      "a branch switched to another branch with the same HEAD",
      commitGuestGit(workspace, "Stale branch", selection, prepared?.snapshot),
    );
    assert.match(differentBranch.detail, /staged guest changes moved/);
    yield* git("symbolic-ref", "HEAD", branch);
    yield* git("config", "commit.gpgsign", "true");
    yield* git("config", "gpg.program", "/usr/bin/false");
    const failed = yield* refused(
      "Git failed to sign the commit",
      commitGuestGit(workspace, "Fails before advancing HEAD", selection),
    );
    assert.strictEqual(failed._tag, "GitCommandError");
    assert.deepStrictEqual(yield* fs.readFile(index), before);
    assert.isFalse(yield* fs.exists(indexLock));
    assert.strictEqual(yield* git("rev-parse", "HEAD"), `${initial}\n`);

    const snapshot = yield* prepareGuestGitCommit(workspace, selection, { includePatch: false });
    if (snapshot === null)
      return assert.fail("Expected a snapshot before creating the feature branch");
    assert.strictEqual(snapshot.stagedPatch, "");
    const target = { cwd: workspace.workspaceRoot, refName: "feature/fixture" };
    yield* createGuestGitRef(workspace, target, snapshot.snapshot.head);
    const switched = yield* switchGuestGitRef(workspace, target);
    assert.strictEqual(switched.refName, target.refName);
    const afterSwitch = yield* fs.readFile(index);
    const branchSnapshot = { ...snapshot.snapshot, branch: target.refName };
    yield* refused(
      "an invalid signing command after switching to the feature branch",
      commitGuestGit(workspace, "Keeps the selected files", selection, branchSnapshot),
    );
    assert.deepStrictEqual(yield* fs.readFile(index), afterSwitch);
    assert.strictEqual(yield* git("branch", "--show-current"), "feature/fixture\n");
    assert.strictEqual(yield* git("rev-parse", "HEAD"), `${initial}\n`);

    yield* git("config", "commit.gpgsign", "false");
    const committed = yield* commitGuestGit(
      workspace,
      "Selected files\n\nBody",
      selection,
      branchSnapshot,
    );
    assert.strictEqual(yield* git("rev-parse", "HEAD"), `${committed}\n`);
    assert.strictEqual(
      yield* git("show", "-s", "--format=%s%n%b", "HEAD"),
      "Selected files\nBody\n\n",
    );
    assert.strictEqual(yield* git("show", "HEAD:selected.txt"), "modified selected\n");
    assert.strictEqual(yield* git("show", "HEAD:--new.txt"), "new\n");
    assert.strictEqual(yield* git("show", "HEAD:other.txt"), "original other\n");
    assert.strictEqual(yield* git("rev-parse", branch), `${initial}\n`);
    assert.strictEqual(yield* git("show", ":other.txt"), "staged other\n");
    assert.strictEqual(yield* fs.readFileString(other), "working other\n");

    const staged = yield* fs.readFile(index);
    assert.isNull(yield* commitGuestGit(workspace, "No selected changes", selection));
    assert.deepStrictEqual(yield* fs.readFile(index), staged);

    yield* git("config", "--unset", "user.email");
    const identity = yield* refused(
      "Git has no configured author",
      commitGuestGit(workspace, "Needs a configured author"),
    );
    assert.match(identity.detail, /Configure Git user.name and user.email/);
    assert.deepStrictEqual(yield* fs.readFile(index), staged);
    yield* git("config", "user.email", "guest@example.test");

    yield* fs.writeFileString(indexLock, "another Git process");
    const busy = yield* refused(
      "an occupied index lock",
      commitGuestGit(workspace, "Wait for Git"),
    );
    assert.match(busy.detail, /other guest Git operation/);
    assert.strictEqual(yield* fs.readFileString(indexLock), "another Git process");
    yield* fs.remove(indexLock);

    yield* fs.writeFileString(mergeHead, `${initial}\n`);
    const merging = yield* refused(
      "an active merge",
      commitGuestGit(workspace, "Keeps merge state"),
    );
    assert.match(merging.detail, /current Git operation/);
    assert.strictEqual(yield* fs.readFileString(mergeHead), `${initial}\n`);
    assert.strictEqual(yield* git("rev-parse", "HEAD"), `${committed}\n`);
    assert.deepStrictEqual(yield* fs.readFile(index), staged);
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
