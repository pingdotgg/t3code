// @effect-diagnostics nodeBuiltinImport:off -- Native stamps and sqlite fixtures are part of worktree release tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import { expect, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { linkDirectory } from "@t3tools/shared/testing/symlinks";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import {
  sealSetupMarkers,
  sealSetupTrees,
  setupFileStamp,
  setupProofName,
  writeSetupProof,
} from "../../../../scripts/lib/worktree-setup-proof.ts";
import { layerRealGit } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeDriverHoldingIndexRefresh } from "../vcs/GitVcsDriverCore.testkit.ts";
import { workspacePathOverlaps } from "./workspaceLease.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { WORKTREE_RELEASE_DIRECTORY } from "../config.ts";
import {
  WorktreeOwnershipStore,
  layer as WorktreeOwnershipStoreLayer,
} from "./WorktreeOwnershipStore.ts";
import {
  decodeReleaseRequest,
  failureText,
  listWorktreeBackups,
  queueWorktreeRelease,
  readWorktreeReleaseQueueHealth,
  recoverInterruptedWorktree,
  releaseHold,
  releasedWorktree,
} from "./worktreeRelease.ts";

const layerWorktreeReleaseTest = Layer.merge(
  layerRealGit,
  WorktreeOwnershipStoreLayer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
);

const readQueuedRequest = (checkout: string) =>
  Effect.gen(function* () {
    const store = yield* WorktreeOwnershipStore;
    const row = yield* store.getWorkspace(checkout);
    if (!row?.requestJson) return yield* Effect.die(`missing release record for ${checkout}`);
    return yield* decodeReleaseRequest(row.requestJson);
  });

const runFile = NodeUtil.promisify(NodeChildProcess.execFile);
// A held checkout names the metadata check that failed.
const ignoredHold = /^ignored files have changed or lack a preserved copy \(\S.*\)$/;
const metadataHold =
  /^ignored files have changed or lack a preserved copy \(Ignored directory metadata cannot be preserved: \S.*\)$/;

// A released checkout is gone, so only a volume that folds case makes two spellings one path.
const volumeFolds = (root: string) =>
  Effect.promise(async () => {
    const [actual, flipped] = await Promise.all([
      NodeFSP.stat(root, { bigint: true }),
      NodeFSP.stat(NodePath.join(NodePath.dirname(root), NodePath.basename(root).toUpperCase()), {
        bigint: true,
      }).catch(() => null),
    ]);
    return flipped !== null && flipped.dev === actual.dev && flipped.ino === actual.ino;
  });

const receiptOwner = ThreadId.make("owner");
const receiptProject = ProjectId.make("project");
const receiptLineage = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: receiptOwner,
};
const releaseReceipt = (worktreePath: string) => ({
  threadId: receiptOwner,
  runId: "finished",
  branch: "feature",
  worktreePath,
  identity: "original",
  head: "1".repeat(40),
  durableRef: "refs/heads/main",
  family: [
    {
      threadId: receiptOwner,
      projectId: receiptProject,
      lineage: receiptLineage,
      runId: "finished",
    },
  ],
});

it.effect("holds a valid case-variant release record without spreading damage to other paths", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* WorktreeOwnershipStore;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-receipt-case-" }),
    );
    const original = path.join(root, "Checkout");
    const variant = path.join(root, "checkout");
    const folds = yield* volumeFolds(root);
    const thread = {
      id: ThreadId.make("stranger"),
      projectId: receiptProject,
      lineage: receiptLineage,
      branch: "feature",
      worktreePath: variant,
    };
    const request = releaseReceipt(original);
    const lookup = (checkoutExists: boolean) =>
      releasedWorktree(
        variant,
        thread,
        () => Effect.die("folded lookup must not consult lineage"),
        checkoutExists,
        () => Effect.die("folded lookup must not authorize a replacement"),
      );
    expect(yield* store.isReserved(variant)).toBe(false);
    expect(yield* lookup(false)).toBeNull();

    const encoded = JSON.stringify(request);
    yield* store.queueRelease({ request: request as never, requestJson: encoded });
    yield* store.setReleaseStage({
      worktreePath: original,
      state: "released",
      releaseStage: "released",
      requestJson: encoded,
    });

    expect(yield* store.isReserved(variant)).toBe(folds);
    if (folds)
      expect(yield* Effect.flip(lookup(false))).toMatchObject({
        _tag: "GitCommandError",
        detail: expect.stringContaining(original),
      });
    else expect(yield* lookup(false)).toBeNull();
    const unrelated = path.join(root, "unrelated");
    expect(yield* store.isReserved(unrelated)).toBe(false);
    yield* fs.makeDirectory(variant);
    const aliasesExisting = yield* fs.exists(original);
    if (!aliasesExisting) yield* fs.makeDirectory(original);
    expect(yield* store.isReserved(variant)).toBe(aliasesExisting);
    const result = yield* Effect.result(lookup(true));
    if (aliasesExisting) expect(result._tag).toBe("Failure");
    else expect(result).toMatchObject({ _tag: "Success", success: null });
    expect((yield* store.getWorkspace(original))?.requestJson).toBe(encoded);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.effect("tests case folding only with names whose case change converts back", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* WorktreeOwnershipStore;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-receipt-fold-" }),
    );
    const checkouts = path.join(root, "checkouts");
    yield* fs.makeDirectory(checkouts);
    // "ı" upper-cases to "I", which even a folding volume keeps apart from it.
    yield* fs.writeFileString(path.join(checkouts, "ı"), "");
    const original = path.join(checkouts, "Checkout");
    const req = releaseReceipt(original);
    yield* store.queueRelease({ request: req as never });
    yield* store.setReleaseStage({
      worktreePath: original,
      state: "released",
      releaseStage: "released",
    });
    expect(yield* store.isReserved(path.join(checkouts, "checkout"))).toBe(
      yield* volumeFolds(root),
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a damaged release record in SQLite and accepts a valid setup record", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* WorktreeOwnershipStore;
    const sql = yield* SqlClient.SqlClient;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-terminal-receipt-" }),
    );
    const checkout = path.join(root, "checkout");
    const owner = ThreadId.make("owner");
    const thread = {
      id: owner,
      branch: "feature",
      projectId: ProjectId.make("project"),
      worktreePath: checkout,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: owner },
    };
    const lookup = releasedWorktree(
      checkout,
      thread,
      () => Effect.die("unexpected lineage lookup"),
      false,
      () => Effect.die("unexpected replacement"),
    );
    const request = {
      threadId: owner,
      branch: thread.branch,
      worktreePath: checkout,
      runId: RunId.make("finished"),
      identity: "original",
      head: "1".repeat(40),
      durableRef: "refs/heads/main",
    };
    const contents = JSON.stringify(request);
    yield* store.queueRelease({ request, requestJson: contents });
    yield* store.setReleaseStage({
      worktreePath: checkout,
      state: "active",
      releaseStage: "setup",
      requestJson: contents,
    });

    const hold = { _tag: "WorktreeReleaseReceiptError", receipt: checkout };
    for (const invalid of [
      "not-json",
      JSON.stringify({ ...request, worktreePath: path.join(root, "other") }),
      JSON.stringify({ ...request, unknownReleaseFormat: true }),
      JSON.stringify({ ...request, identity: "7/2/3/4", directoryIdentity: "8/9/10" }),
      JSON.stringify({ ...request, identity: "v2/2/3/4", directoryIdentity: "7/9/10" }),
    ]) {
      yield* sql`UPDATE workspaces SET request_json = ${invalid} WHERE canonical_path = ${checkout}`;
      expect(yield* Effect.flip(lookup)).toMatchObject(hold);
    }

    yield* sql`UPDATE workspaces SET request_json = ${contents} WHERE canonical_path = ${checkout}`;
    const accepted = yield* lookup;
    expect(accepted?.stage).toBe("setup");
    expect(accepted?.request).toEqual(request);
    expect(accepted?.contents).toBe(contents);
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it("keeps the error code and the named file when a failure line is cut", () => {
  const file = `/${"deep/".repeat(300)}file.json`;
  const text = failureText(
    new Error("read failed", {
      cause: Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), {
        stderr: Buffer.from(`\nfatal: ${"x".repeat(2000)}\nsecond line`),
      }),
    }),
  );
  expect(text).toMatch(
    /^read failed: ENOENT: no such file or directory, open '\/deep\/[^…]*…[^…]*\/deep\/file\.json': fatal: x+…x+$/,
  );
  expect(text).toHaveLength("read failed".length + 2 * (": ".length + 1024));
});

const sealedCheckout = (
  options: {
    inPlace?: true;
    longRoot?: true;
    createdBy?: GitVcsDriver.GitVcsDriver["Service"];
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const gitDriver = yield* GitVcsDriver.GitVcsDriver;
    const temporary = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-release-" }),
    );
    // Keeps every path a hold reports long on any machine. Windows stays short: Git there needs
    // core.longpaths beyond 260 characters.
    const longRoot = options.longRoot && !isWindowsHost;
    const root = longRoot ? path.join(temporary, "r".repeat(200)) : temporary;
    if (longRoot) yield* fs.makeDirectory(root);
    const project = path.join(root, "project");
    const checkout = path.join(root, "worktree");
    const git = (cwd: string, ...args: string[]) =>
      gitDriver
        .execute({ operation: "test.worktreeRelease", cwd, args })
        .pipe(Effect.map(({ stdout }) => stdout.trimEnd()));
    yield* git(root, "init", "-b", "main", project);
    yield* fs.writeFileString(
      path.join(project, ".gitignore"),
      "node_modules/\n.t3/\ndist/\n.env\n",
    );
    yield* git(project, "add", ".gitignore");
    yield* git(
      project,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "base",
    );
    if (options.createdBy) {
      yield* options.createdBy.createWorktree({
        cwd: project,
        path: checkout,
        refName: "main",
        newRefName: "feature",
      });
    } else yield* git(project, "worktree", "add", "-b", "feature", checkout);
    const modules = path.join(checkout, "node_modules");
    yield* fs.makeDirectory(modules);
    yield* fs.writeFileString(path.join(modules, "installed.js"), "package contents");
    yield* fs.makeDirectory(path.join(checkout, ".t3"));
    const marker = "1a2b3c4d-1234-4567-8910-1a2b3c4d5e6f\n";
    yield* fs.writeFileString(path.join(checkout, ".t3/setup-done"), marker);
    // Windows setup links no env file here: creating a symlink there needs a privilege.
    const env = path.join(project, ".env");
    const link = path.join(checkout, ".env");
    if (!isWindowsHost) {
      yield* fs.writeFileString(env, "test workspace secret");
      yield* fs.symlink(env, link);
    }
    const admin = yield* git(checkout, "rev-parse", "--absolute-git-dir");
    const head = yield* git(checkout, "rev-parse", "HEAD");
    yield* Effect.promise(async (signal) =>
      writeSetupProof(admin, path.join(admin, "staging-proof"), {
        root: project,
        checkout: setupFileStamp(
          await NodeFSP.lstat(path.join(checkout, ".git"), { bigint: true }),
        ),
        head,
        marker,
        ...(await sealSetupTrees(checkout, ["node_modules"], signal)),
        markerMetadataV1: await sealSetupMarkers(checkout, "setup-done", signal),
        ...(options.inPlace ? { inPlace: true as const } : {}),
        links: isWindowsHost
          ? []
          : [{ name: ".env", stamp: setupFileStamp(await NodeFSP.lstat(link, { bigint: true })) }],
      }),
    );
    return { fs, path, root, project, checkout, modules, admin, head, git };
  });

const queueRelease = (fixture: { root: string; checkout: string }, runId = "finished") =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return yield* queueWorktreeRelease({
      stateDir: path.join(fixture.root, "state"),
      threadId: "thread",
      runId,
      worktreePath: fixture.checkout,
      durableRef: "refs/heads/main",
    });
  });

it.live.skipIf(isWindowsHost)(
  "retains metadata already on a tracked file when release is queued",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, checkout, project } = fixture;
      const tracked = path.join(checkout, ".gitignore");
      const darwin = (yield* HostProcess.Platform) === "darwin";
      const fork = tracked + "/..namedfork/rsrc";
      if (darwin) yield* fs.writeFileString(fork, "owner data");
      else
        yield* Effect.promise(() =>
          runFile("/usr/bin/python3", [
            "-I",
            "-c",
            "import os,sys; os.setxattr(sys.argv[1], 'user.codeship', b'owner data')",
            tracked,
          ]),
        );
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      expect(yield* releaseHold(request, project)).toContain(
        darwin ? 'resource fork at ".gitignore"' : 'extended attributes or ACL at ".gitignore"',
      );
      if (darwin) {
        expect(yield* fs.readFileString(fork)).toBe("owner data");
        yield* Effect.promise(() =>
          runFile("/usr/bin/xattr", ["-d", "com.apple.ResourceFork", tracked]),
        );
      } else
        yield* Effect.promise(() =>
          runFile("/usr/bin/python3", [
            "-I",
            "-c",
            "import os,sys; assert os.getxattr(sys.argv[1], 'user.codeship') == b'owner data'; os.removexattr(sys.argv[1], 'user.codeship')",
            tracked,
          ]),
        );
      expect(yield* releaseHold(request, project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each([
  "another branch",
  "a branch with a trailing non-breaking space",
  "a symbolic branch alias",
  "detached HEAD",
  "a different reachable commit",
] as const)("holds the queued checkout when its HEAD switches to %s", (change) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { git, project, checkout, head } = fixture;
    const store = yield* WorktreeOwnershipStore;
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(yield* releaseHold(request, project)).toBeNull();
    if (change === "a different reachable commit") {
      yield* git(
        project,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "new durable commit",
      );
      yield* git(checkout, "reset", "--hard", "main");
      expect(yield* git(checkout, "rev-parse", "HEAD")).not.toBe(head);
    } else {
      if (change === "another branch") yield* git(checkout, "switch", "-c", "other");
      else if (change === "a branch with a trailing non-breaking space")
        yield* git(checkout, "switch", "-c", "feature\u00a0");
      else if (change === "detached HEAD") yield* git(checkout, "switch", "--detach", head);
      else {
        yield* git(checkout, "symbolic-ref", "refs/heads/alias", "refs/heads/feature");
        yield* git(checkout, "symbolic-ref", "HEAD", "refs/heads/alias");
      }
      expect(yield* git(checkout, "rev-parse", "HEAD")).toBe(head);
    }
    expect(yield* releaseHold(request, project)).toBe(
      change === "a different reachable commit"
        ? "checkout HEAD changed since release was queued"
        : "checkout branch changed since release was queued",
    );
    expect((yield* store.getWorkspace(checkout))?.releaseStage).toBe("queued");
    if (change === "a branch with a trailing non-breaking space") {
      yield* store.withdrawRelease({ worktreePath: checkout });
      yield* queueRelease(fixture);
      const exact = yield* readQueuedRequest(checkout);
      expect(exact.branch).toBe("feature\u00a0");
      expect(yield* releaseHold(exact, project)).toBeNull();
    }
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a newly set pull request base after an absent base was queued", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(fixture.checkout);
    yield* driver.execute({
      operation: "test.setBase",
      cwd: fixture.project,
      args: ["config", "--local", "branch.feature.t3-merge-base", "main"],
    });
    expect(yield* releaseHold(request, fixture.project)).toBe(
      "the recorded pull request base changed",
    );
    const { branchBase: _branchBase, ...unrecorded } = request;
    expect(yield* releaseHold(unrecorded, fixture.project)).toBe(
      "the release receipt predates base recording; queue the release again",
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["refs/heads/main", "refs/remotes/origin/main"] as const)(
  "queues an explicit local or remote base ref: %s",
  (ref) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({
        operation: "test.setBase",
        cwd: fixture.project,
        args: ["config", "--local", "branch.feature.t3-merge-base-ref", ref],
      });
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(fixture.checkout);
      expect(request.branchBase?.ref).toBe(ref);
      expect(yield* releaseHold(request, fixture.project)).toBeNull();
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("release-queue lists a queued release by the name the queue prints, not as a file", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const stateDir = fixture.path.join(fixture.root, "state");
    const { file } = yield* queueRelease(fixture);
    const pending = yield* readWorktreeReleaseQueueHealth(stateDir);
    expect({
      listed: pending.map((entry) => entry.file),
      requestFile: yield* fixture.fs.exists(
        fixture.path.join(stateDir, WORKTREE_RELEASE_DIRECTORY, file),
      ),
    }).toEqual({ listed: [file], requestFile: false });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it("the ship skill confirms a queued release through release-queue, not a request file", async () => {
  const shipSkill = await NodeFSP.readFile(
    new URL("../../../../.agents/skills/ship/SKILL.md", import.meta.url),
    "utf8",
  );
  const releaseStep = shipSkill.slice(
    shipSkill.indexOf("## 7. Release the topic checkout"),
    shipSkill.indexOf("## 8. Report and settle"),
  );
  expect({
    namesQueueCheck: releaseStep.includes("`t3 thread release-queue --json`"),
    namesRequestDirectory: releaseStep.includes(WORKTREE_RELEASE_DIRECTORY),
  }).toEqual({ namesQueueCheck: true, namesRequestDirectory: false });
});

const withGitStderr = (stderr: string) =>
  Effect.updateService(GitVcsDriver.GitVcsDriver, (driver) => ({
    ...driver,
    execute: (input) =>
      driver
        .execute(input)
        .pipe(Effect.map((result) => ({ ...result, stderr: result.stderr + stderr }))),
  }));

it.live("refuses a checkout whose Git inspection printed stderr, without quoting its values", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      queueRelease(yield* sealedCheckout()).pipe(
        withGitStderr("warning: https://token@example.com/repo\n"),
      ),
    );
    expect(error).toMatchObject({
      _tag: "GitCommandError",
      detail: "Incomplete Git inspection",
      diagnostics: "Git said: warning: (message withheld)",
    });
  }).pipe(Effect.scoped, Effect.provide(layerWorktreeReleaseTest)),
);

it.live.each([
  { name: "invalid base name", property: "t3-merge-base", value: "bad..name" },
  { name: "invalid legacy name", property: "gh-merge-base", value: "bad..legacy" },
  { name: "wrong ref prefix", property: "t3-merge-base-ref", value: "refs/tags/main" },
  { name: "invalid local ref", property: "t3-merge-base-ref", value: "refs/heads/bad..name" },
] as const)("names invalid branch configuration: $name", ({ property, value }) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const key = `branch.feature.${property}`;
    yield* driver.execute({
      operation: "test.invalidBase",
      cwd: fixture.project,
      args: ["config", "--local", key, value],
    });
    const error = yield* Effect.flip(queueRelease(fixture));
    expect(error).toMatchObject({ _tag: "GitCommandError", detail: expect.stringContaining(key) });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["empty", "multiple"] as const)("rejects %s branch base configuration", (mode) =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const command = (value: string) =>
      driver.execute({
        operation: "test.setBase",
        cwd: fixture.project,
        args: ["config", "--local", "--add", "branch.feature.t3-merge-base", value],
      });
    yield* command(mode === "empty" ? "" : "main");
    if (mode === "multiple") yield* command("other");
    const error = yield* Effect.flip(queueRelease(fixture));
    expect(error).toMatchObject({
      _tag: "GitCommandError",
      detail: expect.stringContaining("exactly one nonempty value"),
    });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["saved cache", "installed dependency", "setup proof"] as const)(
  "keeps an interrupted removal claimed after losing its %s",
  (lost) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout, admin, modules } = fixture;
      const cache = path.join(modules, ".vite-temp");
      if (lost === "saved cache") {
        yield* fs.makeDirectory(cache);
        yield* fs.writeFileString(path.join(cache, "private.txt"), "local build contents");
      }
      const store = yield* WorktreeOwnershipStore;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      const backupDirectory = path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY);
      const verify = recoverInterruptedWorktree(checkout, project, "feature", {
        original: { ...request, backupDirectory },
      });
      yield* verify;
      if (lost === "saved cache") yield* fs.remove(cache, { recursive: true });
      else if (lost === "installed dependency")
        yield* fs.remove(path.join(modules, "installed.js"));
      else yield* fs.remove(path.join(admin, setupProofName));
      expect(yield* Effect.isFailure(verify)).toBe(true);
      expect((yield* store.getWorkspace(checkout))?.releaseStage).toBe("releasing");
      if (request.savedFiles) {
        expect(
          yield* fs.readFileString(
            path.join(request.savedFiles, "node_modules/.vite-temp/private.txt"),
          ),
        ).toBe("local build contents");
      }
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live.each(["index.lock", "index.t3-refresh.lock", "locked"] as const)(
  "refuses an interrupted removal while another process holds %s",
  (lock) =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const { fs, path, project, checkout, admin, git } = fixture;
      const store = yield* WorktreeOwnershipStore;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      const backupDirectory = path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY);
      const verify = recoverInterruptedWorktree(checkout, project, "feature", {
        original: { ...request, backupDirectory },
      });
      yield* verify;
      if (lock === "locked") yield* git(project, "worktree", "lock", checkout);
      else yield* fs.writeFileString(path.join(admin, lock), "");
      expect(yield* Effect.flip(verify)).toMatchObject({
        detail: "The restored checkout is locked.",
      });
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

// The driver holds the checkout's background index refresh with its copy in the admin folder.
// Both checks must wait it out: inspecting first, they would find the copy and end before it.
it.live.each(["no other lock", "index.lock"] as const)(
  "inspects a new checkout only after its background index refresh ends (%s)",
  (lock) =>
    Effect.gen(function* () {
      const held = yield* makeDriverHoldingIndexRefresh;
      const fixture = yield* sealedCheckout({ createdBy: held.driver });
      const { fs, path, project, checkout, admin } = fixture;
      const store = yield* WorktreeOwnershipStore;
      yield* queueRelease(fixture);
      const request = yield* readQueuedRequest(checkout);
      yield* store.setReleaseStage({
        worktreePath: checkout,
        state: "quarantined",
        releaseStage: "releasing",
      });
      const backupDirectory = path.join(fixture.root, "state", WORKTREE_RELEASE_DIRECTORY);
      yield* Deferred.await(held.atCopy);
      yield* Deferred.succeed(held.copyAllowed, undefined);
      yield* Deferred.await(held.copied);
      if (lock === "index.lock") yield* fs.writeFileString(path.join(admin, lock), "");
      const check = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const waiting = yield* Deferred.make<void>();
          const fiber = yield* Effect.forkChild(
            effect.pipe(
              Effect.provideService(GitVcsDriver.GitVcsDriver, {
                ...held.driver,
                awaitWorktreeIndexRefresh: (gitDir) =>
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.andThen(held.driver.awaitWorktreeIndexRefresh(gitDir)),
                  ),
              }),
            ),
          );
          const waited = yield* Effect.raceFirst(
            Deferred.await(waiting).pipe(Effect.as(true)),
            Fiber.await(fiber).pipe(Effect.as(false)),
          );
          return { fiber, waited };
        });
      const recovery = yield* check(
        Effect.result(
          recoverInterruptedWorktree(checkout, project, "feature", {
            original: { ...request, backupDirectory },
          }),
        ),
      );
      const holding = yield* check(releaseHold(request, project));
      expect([recovery.waited, holding.waited]).toEqual([true, true]);
      yield* Deferred.succeed(held.finish, undefined);
      const recovered = yield* Fiber.join(recovery.fiber);
      const hold = yield* Fiber.join(holding.fiber);
      if (lock === "index.lock") {
        expect(recovered).toMatchObject({
          failure: { detail: "The restored checkout is locked." },
        });
        expect(hold).toContain("index.lock");
        // The refresh never takes over or removes a lock another process holds.
        expect(yield* fs.exists(path.join(admin, lock))).toBe(true);
      } else {
        expect(recovered).toMatchObject({ _tag: "Success" });
        expect(hold).toBeNull();
      }
      expect(
        (yield* fs.readDirectory(admin)).filter((name) => name.includes("t3-refresh")),
      ).toEqual([]);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("retains unknown ignored build files without relinking installed dependencies", () =>
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const fixture = yield* sealedCheckout({ longRoot: true });
    const { fs, path, root, project, checkout, modules, admin, head } = fixture;
    const generated = path.join(checkout, "dist");
    yield* fs.makeDirectory(generated, { mode: 0o750 });
    // Two entries make APFS report a three-digit directory size, padding ls's provenance column.
    yield* fs.writeFileString(path.join(generated, "bundle.js"), "generated");
    yield* fs.writeFileString(
      path.join(generated, "private.txt"),
      "user data in generated directory",
    );
    const cache = path.join(modules, ".vite-temp");
    yield* fs.makeDirectory(cache);
    yield* fs.writeFileString(path.join(cache, "private.txt"), "user data in dependency cache");
    const astro = path.join(modules, ".astro");
    yield* fs.makeDirectory(astro);
    yield* fs.writeFileString(path.join(astro, "data-store.json"), "generated Astro data");
    const store = yield* WorktreeOwnershipStore;
    const release = yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(release.savedFiles).toBeTruthy();
    // Windows reports allocation too, but a sparse-free fixture cannot pin its value.
    if (!isWindowsHost) expect(request.savedAllocatedBytes).toBeGreaterThan(0);
    const saved = release.savedFiles!;
    expect(yield* fs.readFileString(path.join(saved, "dist/private.txt"))).toBe(
      "user data in generated directory",
    );
    expect(yield* fs.readFileString(path.join(saved, "node_modules/.vite-temp/private.txt"))).toBe(
      "user data in dependency cache",
    );
    expect(yield* fs.readFileString(path.join(saved, "node_modules/.astro/data-store.json"))).toBe(
      "generated Astro data",
    );
    expect(yield* fs.exists(path.join(saved, "node_modules/installed.js"))).toBe(false);
    expect(yield* fs.exists(path.join(saved, ".env"))).toBe(false);
    const refs = path.join(admin, "refs");
    yield* fs.makeDirectory(refs, { recursive: true });
    expect(yield* releaseHold(request, project)).toBeNull();
    const lateCache = path.join(modules, ".vite");
    yield* fs.makeDirectory(lateCache);
    const missingCopy = yield* releaseHold(request, project);
    expect(missingCopy).toMatch(ignoredHold);
    expect(missingCopy).toContain(path.join(saved, "node_modules", ".vite"));
    yield* Effect.promise(() => NodeFSP.rmdir(lateCache));
    const lateChange = path.join(cache, "created-after-request.txt");
    yield* fs.writeFileString(lateChange, "new local data");
    expect(yield* releaseHold(request, project)).toMatch(ignoredHold);
    expect(yield* fs.readFileString(lateChange)).toBe("new local data");
    yield* fs.remove(lateChange);
    // Windows keeps its extra data in alternate streams, which the setup scenarios cover.
    if (!isWindowsHost) {
      yield* Effect.promise(() =>
        platform === "darwin"
          ? runFile("/usr/bin/xattr", ["-w", "com.example.codeship", "private data", cache])
          : runFile("python3", [
              "-c",
              "import os, sys; os.setxattr(sys.argv[1], 'user.codeship', b'private data')",
              cache,
            ]),
      );
      expect(yield* releaseHold(request, project)).toMatch(metadataHold);
      yield* Effect.promise(() =>
        platform === "darwin"
          ? runFile("/usr/bin/xattr", ["-d", "com.example.codeship", cache])
          : runFile("python3", [
              "-c",
              "import os, sys; os.removexattr(sys.argv[1], 'user.codeship')",
              cache,
            ]),
      );
    }
    if (platform === "darwin") {
      const savedCache = path.join(saved, "node_modules/.vite-temp");
      const { stdout: attributes } = yield* Effect.promise(() =>
        runFile("/usr/bin/xattr", [cache]),
      );
      if (attributes.split("\n").includes("com.apple.provenance")) {
        const stamp = (directory: string) =>
          runFile("/usr/bin/xattr", ["-px", "com.apple.provenance", directory]);
        const [sourceStamp, savedStamp] = yield* Effect.promise(() =>
          Promise.all([stamp(cache), stamp(savedCache)]),
        );
        expect(savedStamp.stdout).toBe(sourceStamp.stdout);
      }
      const acl = "everyone allow readattr";
      // Select Apple's chmod even when the package runner supplies a portable binary.
      const changeAcl = (operation: string) =>
        runFile("/usr/bin/python3", [
          "-I",
          "-c",
          "import os, sys; os.execv('/bin/chmod', ['chmod', *sys.argv[1:]])",
          operation,
          acl,
          savedCache,
        ]);
      yield* Effect.promise(() => changeAcl("+a"));
      expect(yield* releaseHold(request, project)).toMatch(metadataHold);
      yield* Effect.promise(() => changeAcl("-a"));
    }
    expect(yield* releaseHold(request, project)).toBeNull();
    const editMessage = path.join(admin, "COMMIT_EDITMSG");
    yield* fs.writeFileString(editMessage, "\0".repeat(95));
    expect(yield* releaseHold(request, project)).toBeNull();
    yield* fs.writeFileString(editMessage, "a message no commit kept\n");
    expect(yield* releaseHold(request, project)).toBe(
      "worktree contains an unpreserved commit message",
    );
    yield* fs.remove(editMessage);
    const privateRefs = path.join(refs, "worktree");
    yield* fs.makeDirectory(privateRefs);
    yield* fs.writeFileString(path.join(privateRefs, "local-work"), head + "\n");
    expect(yield* releaseHold(request, project)).toBe("worktree has private refs");
    yield* store.withdrawRelease({ worktreePath: checkout });
    yield* fs.writeFileString(path.join(generated, "second.txt"), "second release contents");
    const second = yield* queueRelease(fixture, "finished-again");
    yield* store.withdrawRelease({ worktreePath: checkout });
    const state = path.join(root, "state");
    const orphan = path.join(path.dirname(saved), "saved-orphan");
    yield* fs.makeDirectory(orphan);
    const inventory = yield* listWorktreeBackups(state);
    for (const [backup, runId] of [
      [release, "finished"],
      [second, "finished-again"],
    ] as const) {
      expect(inventory.find((entry) => entry.savedFiles === backup.savedFiles)).toMatchObject({
        threadId: "thread",
        runId,
        worktreePath: checkout,
        savedFiles: backup.savedFiles,
        savedAllocatedBytes: backup.savedAllocatedBytes,
      });
    }
    expect(inventory.find((entry) => entry.savedFiles === orphan)).toMatchObject({
      threadId: null,
      runId: null,
      savedAllocatedBytes: null,
    });
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds an original installed file that the owner changed after setup", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const { fs, path, project, modules, checkout } = fixture;
    yield* fs.writeFileString(path.join(modules, "installed.js"), "edited by the owner");
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(yield* releaseHold(request, project)).toBe(
      "standard setup output changed or could not be verified",
    );
    expect(yield* fs.readFileString(path.join(modules, "installed.js"))).toBe(
      "edited by the owner",
    );
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a checkout whose dependencies were installed in place", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout({ inPlace: true });
    const { fs, path, project, modules, checkout } = fixture;
    yield* queueRelease(fixture);
    const request = yield* readQueuedRequest(checkout);
    expect(request.savedSetupExtras).toBeFalsy();
    expect(yield* releaseHold(request, project)).toBe(
      "worktree contains tracked, untracked or ignored local data",
    );
    expect(yield* fs.readFileString(path.join(modules, "installed.js"))).toBe("package contents");
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "workspacePathOverlaps fails closed on dangling links while allowing external ENOTDIR paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-path-overlaps-" });
      const stage = path.join(base, "stage");
      const external = path.join(base, "external");
      const externalFile = path.join(external, "plain.txt");
      const stageAlias = path.join(base, "stage-alias");
      const danglingAlias = path.join(base, "dangling-alias");
      yield* fs.makeDirectory(stage);
      yield* fs.makeDirectory(external);
      yield* fs.writeFileString(externalFile, "data");
      yield* linkDirectory(stage, stageAlias);
      yield* linkDirectory(path.join(base, "does-not-exist"), danglingAlias);

      expect(yield* workspacePathOverlaps(stage, stage)).toBe(true);
      expect(yield* workspacePathOverlaps(stage, path.join(stage, "nested", "missing"))).toBe(true);
      expect(yield* workspacePathOverlaps(stage, stageAlias)).toBe(true);
      expect(yield* workspacePathOverlaps(stage, path.join(stageAlias, "missing"))).toBe(true);
      expect(yield* workspacePathOverlaps(stage, external)).toBe(false);
      expect(yield* workspacePathOverlaps(stage, path.join(external, "missing", "dir"))).toBe(
        false,
      );
      expect(yield* workspacePathOverlaps(stage, path.join(externalFile, "child"))).toBe(false);
      expect(yield* workspacePathOverlaps(stage, danglingAlias)).toBe(true);
      expect(yield* workspacePathOverlaps(stage, path.join(danglingAlias, "child"))).toBe(true);
      expect(yield* workspacePathOverlaps(stage, "relative/path")).toBe(true);
      expect(yield* workspacePathOverlaps(stage, "")).toBe(true);
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

const familyOwnerId = ThreadId.make("owner");
const familyOwnerRunId = "run:owner:1";

// The projection rows observeFamily reads for threads sharing one checkout; the owner has a run.
const checkoutFamilyDatabase = (fixture: { root: string; checkout: string }) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const dbPath = NodePath.join(fixture.root, "statev2.sqlite");
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          deleted_at TEXT,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_runs (
          run_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE orchestration_v2_projection_subagents (
          subagent_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          run_id TEXT,
          child_thread_id TEXT,
          origin TEXT NOT NULL,
          status TEXT NOT NULL,
          completed_at TEXT,
          updated_at TEXT NOT NULL
        );
      `);
      const insertThread = db.prepare(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, deleted_at, payload_json) VALUES (?, ?, NULL, ?)`,
      );
      const insertRun = db.prepare(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status) VALUES (?, ?, 1, 'completed')`,
      );
      const insertSubagent = db.prepare(
        `INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, child_thread_id, origin, status, completed_at, updated_at) VALUES (?, ?, ?, ?, 'provider_native', ?, ?, ?)`,
      );
      const depths = new Map<string, number>();
      const addThread = (threadId: string, parentThreadId: string | null) => {
        const depth = parentThreadId === null ? 0 : (depths.get(parentThreadId) ?? 0) + 1;
        depths.set(threadId, depth);
        insertThread.run(
          threadId,
          ProjectId.make("project-1"),
          JSON.stringify({
            worktreePath: fixture.checkout,
            branch: "feature",
            lineage: {
              rootThreadId: familyOwnerId,
              parentThreadId,
              relationshipToParent: parentThreadId === null ? null : "subagent",
              depth,
              sideChat: false,
            },
          }),
        );
      };
      const addRun = (runId: string, threadId: string) => insertRun.run(runId, threadId);
      const addNativeSubagent = (input: {
        subagentId: string;
        parentThreadId: string;
        parentRunId: string | null;
        childThreadId: string;
        status: string;
      }) =>
        insertSubagent.run(
          input.subagentId,
          input.parentThreadId,
          input.parentRunId,
          input.childThreadId,
          input.status,
          "2026-12-08T19:00:00.000Z",
          "2026-12-08T19:00:00.000Z",
        );
      const setStatus = (subagentId: string, status: string, completedAt: string | null) =>
        db
          .prepare(
            `UPDATE orchestration_v2_projection_subagents SET status = ?, completed_at = ? WHERE subagent_id = ?`,
          )
          .run(status, completedAt, subagentId);
      const queue = () =>
        queueWorktreeRelease({
          stateDir: NodePath.join(fixture.root, "state"),
          dbPath,
          threadId: familyOwnerId,
          runId: familyOwnerRunId,
          worktreePath: fixture.checkout,
          durableRef: "refs/heads/main",
        });
      addThread(familyOwnerId, null);
      addRun(familyOwnerRunId, familyOwnerId);
      return { db, addThread, addRun, addNativeSubagent, setStatus, queue };
    }),
    ({ db }) => Effect.sync(() => db.close()),
  );

it.live(
  "queues a checkout shared with finished provider-native subagents and holds running or unrecorded ones",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const family = yield* checkoutFamilyDatabase(fixture);
      const delegateId = "delegate";
      const delegateRunId = "run:delegate:1";
      const completedNativeId = "thread:subagent:completed";
      const idleNativeId = "thread:subagent:idle";
      family.addThread(delegateId, familyOwnerId);
      family.addRun(delegateRunId, delegateId);
      family.addThread(completedNativeId, familyOwnerId);
      family.addNativeSubagent({
        subagentId: "subagent:completed",
        parentThreadId: familyOwnerId,
        parentRunId: familyOwnerRunId,
        childThreadId: completedNativeId,
        status: "completed",
      });
      family.addThread(idleNativeId, delegateId);
      family.addNativeSubagent({
        subagentId: "subagent:idle",
        parentThreadId: delegateId,
        parentRunId: delegateRunId,
        childThreadId: idleNativeId,
        status: "idle",
      });

      const store = yield* WorktreeOwnershipStore;
      yield* family.queue();
      const request = yield* readQueuedRequest(fixture.checkout);
      expect(request.family).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: completedNativeId, runId: familyOwnerRunId }),
          expect.objectContaining({ threadId: idleNativeId, runId: delegateRunId }),
        ]),
      );

      yield* store.withdrawRelease({ worktreePath: fixture.checkout });
      family.setStatus("subagent:completed", "running", null);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");

      family.setStatus("subagent:completed", "idle", null);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");

      family.db
        .prepare(`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ?`)
        .run("subagent:completed");
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live(
  "queues a checkout shared with finished nested provider-native subagents under their ancestor's run and holds unfinished or unrecorded ones",
  () =>
    Effect.gen(function* () {
      const fixture = yield* sealedCheckout();
      const family = yield* checkoutFamilyDatabase(fixture);
      const workflowId = "thread:subagent:workflow";
      const criticId = "thread:subagent:critic";
      family.addThread(workflowId, familyOwnerId);
      family.addNativeSubagent({
        subagentId: "subagent:workflow",
        parentThreadId: familyOwnerId,
        parentRunId: familyOwnerRunId,
        childThreadId: workflowId,
        status: "completed",
      });
      family.addThread(criticId, workflowId);
      family.addNativeSubagent({
        subagentId: "subagent:critic",
        parentThreadId: workflowId,
        parentRunId: null,
        childThreadId: criticId,
        status: "completed",
      });

      const store = yield* WorktreeOwnershipStore;
      yield* family.queue();
      const request = yield* readQueuedRequest(fixture.checkout);
      expect(request.family).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: workflowId, runId: familyOwnerRunId }),
          expect.objectContaining({ threadId: criticId, runId: familyOwnerRunId }),
        ]),
      );

      yield* store.withdrawRelease({ worktreePath: fixture.checkout });
      family.setStatus("subagent:critic", "running", null);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");

      family.setStatus("subagent:critic", "completed", "2026-12-08T19:00:00.000Z");
      family.setStatus("subagent:workflow", "running", null);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");

      family.setStatus("subagent:workflow", "completed", "2026-12-08T19:00:00.000Z");
      family.addRun("run:workflow:1", workflowId);
      expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");
    }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);

it.live("holds a checkout whose runless provider-native subagents name each other as parents", () =>
  Effect.gen(function* () {
    const fixture = yield* sealedCheckout();
    const family = yield* checkoutFamilyDatabase(fixture);
    family.addThread("thread:subagent:a", "thread:subagent:b");
    family.addThread("thread:subagent:b", "thread:subagent:a");
    family.addNativeSubagent({
      subagentId: "subagent:a",
      parentThreadId: "thread:subagent:b",
      parentRunId: null,
      childThreadId: "thread:subagent:a",
      status: "completed",
    });
    family.addNativeSubagent({
      subagentId: "subagent:b",
      parentThreadId: "thread:subagent:a",
      parentRunId: null,
      childThreadId: "thread:subagent:b",
      status: "completed",
    });

    expect(failureText(yield* Effect.flip(family.queue()))).toContain("no run to release");
  }).pipe(Effect.provide(layerWorktreeReleaseTest), Effect.scoped),
);
