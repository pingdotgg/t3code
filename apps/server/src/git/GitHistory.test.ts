import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { GitHistoryDiffInput, GitHistoryLogInput } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { redactGitConsoleText } from "./gitHistoryParsing.ts";
import * as GitHistory from "./GitHistory.ts";

const decodeLogInput = Schema.decodeSync(GitHistoryLogInput);
const testLayer = GitHistory.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "git-history-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const history = yield* GitHistory.GitHistory;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const run = (args: readonly string[]) => git.execute({ operation: "test", cwd, args });
  yield* run(["init", "-b", "main"]);
  yield* run(["config", "user.name", "History Author"]);
  yield* run(["config", "user.email", "history@example.test"]);
  const commit = Effect.fn("fixture.commit")(function* (
    path: string,
    content: string,
    message: string,
  ) {
    yield* fs.writeFileString(`${cwd}/${path}`, content);
    yield* run(["add", "--", path]);
    yield* run(["commit", "-m", message]);
    return (yield* run(["rev-parse", "HEAD"])).stdout.trim();
  });
  return { fs, cwd, run, commit, history };
});

it.live("reads empty repositories, full messages, literal paths and root diffs", () =>
  Effect.gen(function* () {
    const { cwd, run, commit, history } = yield* fixture;
    assert.isNull((yield* history.repository({ cwd })).head);
    const sha = yield* commit("[literal].txt", "hello\n", "First\n\nCafé正文\n\nTrailer: yes");
    yield* run(["config", "i18n.logOutputEncoding", "ISO-8859-1"]);
    const repository = yield* history.repository({ cwd });
    assert.equal(repository.head, sha);
    assert.equal(repository.branch, "main");
    const log = yield* history.log({ cwd, tips: [sha], offset: 0, query: "详细" });
    assert.lengthOf(log.commits, 0);
    const found = yield* history.log({
      cwd,
      tips: [sha],
      offset: 0,
      query: "正文",
      author: "history@",
      path: "[literal].txt",
    });
    assert.equal(found.commits[0]?.sha, sha);
    const detail = yield* history.detail({ cwd, revision: sha.slice(0, 10) });
    assert.include(detail.message, "Café正文");
    assert.isNull(detail.parent);
    assert.equal(detail.files[0]?.path, "[literal].txt");
    assert.include(
      (yield* history.diff({ cwd, revision: sha, path: "[literal].txt" })).patch,
      "+hello",
    );
    const failed = yield* Effect.result(history.diff({ cwd, revision: sha, path: "missing" }));
    assert.equal(failed._tag, "Failure");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("preserves parent identities, supports merge comparisons and renamed files", () =>
  Effect.gen(function* () {
    const { cwd, run, commit, history } = yield* fixture;
    const root = yield* commit("old.txt", "original\n", "Root");
    yield* run(["checkout", "-b", "topic"]);
    const topic = yield* commit("topic.txt", "topic\n", "Topic");
    yield* run(["checkout", "main"]);
    const main = yield* commit("main.txt", "main\n", "Main");
    yield* run(["merge", "--no-ff", "topic", "-m", "Merge"]);
    const merged = (yield* run(["rev-parse", "HEAD"])).stdout.trim();
    const detail = yield* history.detail({ cwd, revision: merged });
    assert.deepEqual(detail.commit.parents, [main, topic]);
    assert.equal(detail.parent, main);
    assert.equal(detail.files[0]?.path, "topic.txt");
    assert.equal(
      (yield* history.detail({ cwd, revision: merged, parent: topic })).files[0]?.path,
      "main.txt",
    );
    assert.equal(
      (yield* Effect.result(history.detail({ cwd, revision: merged, parent: root })))._tag,
      "Failure",
    );
    yield* run(["mv", "old.txt", "new.txt"]);
    yield* run(["commit", "-m", "Rename"]);
    const renamed = (yield* run(["rev-parse", "HEAD"])).stdout.trim();
    assert.deepEqual((yield* history.detail({ cwd, revision: renamed })).files[0], {
      status: "R100",
      oldPath: "old.txt",
      path: "new.txt",
    });
    assert.include(
      (yield* history.diff({ cwd, revision: renamed, path: "new.txt" })).patch,
      "rename from old.txt",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("lists remote refs and tags, fetches without pruning, and rejects arbitrary remotes", () =>
  Effect.gen(function* () {
    const { fs, cwd, run, commit, history } = yield* fixture;
    const sha = yield* commit("file.txt", "file\n", "Root");
    const remote = yield* fs.makeTempDirectoryScoped();
    yield* run(["clone", "--bare", cwd, remote]);
    yield* run(["remote", "add", "origin", remote]);
    yield* run(["tag", "-a", "v1", "-m", "Version"]);
    yield* run(["update-ref", "refs/remotes/origin/deleted", sha]);
    yield* run(["config", "fetch.prune", "true"]);
    yield* run(["config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*"]);
    assert.deepEqual(yield* history.fetch({ cwd, remote: "origin" }), [
      { remote: "origin", error: null },
    ]);
    const repo = yield* history.repository({ cwd });
    assert.isTrue(repo.refs.some((ref) => ref.name === "refs/remotes/origin/deleted"));
    assert.isTrue(repo.refs.some((ref) => ref.name === "refs/tags/v1" && ref.sha === sha));
    assert.equal((yield* Effect.result(history.fetch({ cwd, remote: remote })))._tag, "Failure");
    yield* run(["checkout", "--detach", sha]);
    assert.isNull((yield* history.repository({ cwd })).branch);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps shallow parent identities and never presents their changes as a root diff", () =>
  Effect.gen(function* () {
    const { cwd, fs, run, commit, history } = yield* fixture;
    const parent = yield* commit("file.txt", "before\n", "Before");
    const sha = yield* commit("file.txt", "after\n", "After");
    const shallow = yield* fs.makeTempDirectoryScoped();
    yield* run(["clone", "--depth=1", `file://${cwd}`, shallow]);
    const detail = yield* history.detail({ cwd: shallow, revision: sha });
    assert.deepEqual(detail.commit.parents, [parent]);
    assert.deepEqual(
      (yield* history.log({ cwd: shallow, tips: [sha], offset: 0 })).commits[0]?.parents,
      [parent],
    );
    assert.equal(detail.parent, parent);
    assert.isTrue(detail.comparisonUnavailable);
    assert.lengthOf(detail.files, 0);
    assert.include(detail.message, "After");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps root-relative paths when the project is a repository subdirectory", () =>
  Effect.gen(function* () {
    const { cwd, fs, commit, history } = yield* fixture;
    yield* fs.makeDirectory(`${cwd}/sub`);
    yield* commit("sub/file.txt", "before\n", "Before");
    const sha = yield* commit("sub/file.txt", "after\n", "After");
    assert.lengthOf(
      (yield* history.log({ cwd: `${cwd}/sub`, tips: [sha], offset: 0, path: "sub/file.txt" }))
        .commits,
      2,
    );
    assert.include(
      (yield* history.diff({ cwd: `${cwd}/sub`, revision: sha, path: "sub/file.txt" })).patch,
      "+after",
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("does not fetch missing blobs while browsing a partial clone", () =>
  Effect.gen(function* () {
    const { cwd, fs, run, commit, history } = yield* fixture;
    const sha = yield* commit("file.txt", "missing blob\n", "Root");
    yield* run(["config", "uploadpack.allowFilter", "true"]);
    const partial = yield* fs.makeTempDirectoryScoped();
    yield* run(["clone", "--filter=blob:none", "--no-checkout", `file://${cwd}`, partial]);
    assert.equal(
      (yield* Effect.result(history.diff({ cwd: partial, revision: sha, path: "file.txt" })))._tag,
      "Failure",
    );
    const git = yield* GitVcsDriver.GitVcsDriver;
    const missing = yield* git.execute({
      operation: "test",
      cwd: partial,
      args: ["rev-list", "--objects", "--missing=print", "HEAD"],
      env: { GIT_NO_LAZY_FETCH: "1" },
    });
    assert.include(missing.stdout, "?");
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live("keeps pagination on its original tips when another commit is added", () =>
  Effect.gen(function* () {
    const { cwd, commit, history } = yield* fixture;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const records = Array.from({ length: 102 }, (_, index) => {
      const message = `Commit ${index}`;
      return `commit refs/heads/main\ncommitter History <history@example.test> 1700000000 +0000\ndata ${message.length}\n${message}\n\n`;
    }).join("");
    yield* git.execute({
      operation: "test",
      cwd,
      args: ["fast-import", "--quiet"],
      stdin: records,
    });
    const head = (yield* history.repository({ cwd })).head!;
    const first = yield* history.log({ cwd, tips: [head], offset: 0 });
    assert.lengthOf(first.commits, 100);
    assert.equal(first.nextOffset, 100);
    yield* commit("new.txt", "new\n", "New commit");
    const second = yield* history.log({ cwd, tips: [head], offset: 100 });
    assert.lengthOf(second.commits, 2);
    assert.isNull(second.nextOffset);
    assert.equal(new Set([...first.commits, ...second.commits].map((item) => item.sha)).size, 102);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it("rejects revision expressions, escaping paths and unbounded pagination", () => {
  const sha = "a".repeat(40);
  const decodeDiff = Schema.decodeUnknownSync(GitHistoryDiffInput);
  for (const path of ["../private", "/etc/passwd", "C:\\secret", "a/../secret", "a\0b"]) {
    assert.throws(() => decodeDiff({ cwd: "/repo", revision: sha, path }));
  }
  assert.throws(() => decodeDiff({ cwd: "/repo", revision: "HEAD:secret", path: "file" }));
  assert.throws(() => decodeLogInput({ cwd: "/repo", tips: [sha], offset: -1 }));
  assert.throws(() =>
    decodeLogInput({ cwd: "/repo", tips: [sha], offset: 0, since: 20, until: 10 }),
  );
});

it.live(
  "hydrates full-file diff blobs across root commits, renames, and working tree while guarding binary and >2MB files",
  () =>
    Effect.gen(function* () {
      const { cwd, fs, run, commit, history } = yield* fixture;
      const originalText = "line1\nline2\nline3\nline4\nline5\n";
      const editedText = "line1\nline2-edited\nline3\nline4\nline5\n";
      const rootSha = yield* commit("alpha.txt", originalText, "Root");
      const rootContents = yield* history.fileContents({
        cwd,
        revision: rootSha,
        path: "alpha.txt",
      });
      assert.deepEqual(rootContents, {
        oldContents: "",
        newContents: originalText,
        isBinary: false,
        truncated: false,
      });

      yield* run(["mv", "alpha.txt", "beta.txt"]);
      yield* fs.writeFileString(`${cwd}/beta.txt`, editedText);
      yield* run(["add", "beta.txt"]);
      yield* run(["commit", "-m", "Rename and edit"]);
      const renameSha = (yield* run(["rev-parse", "HEAD"])).stdout.trim();
      const renameDetail = yield* history.detail({ cwd, revision: renameSha });
      assert.equal(renameDetail.files[0]?.oldPath, "alpha.txt");
      const renameContents = yield* history.fileContents({
        cwd,
        revision: renameSha,
        path: "beta.txt",
      });
      assert.equal(renameContents.oldContents, originalText);
      assert.equal(renameContents.newContents, editedText);

      yield* fs.writeFileString(`${cwd}/untracked.txt`, "brand new\n");
      yield* fs.writeFile(`${cwd}/bin.dat`, new Uint8Array([0x89, 0x50, 0x00, 0x0a]));
      yield* fs.writeFileString(`${cwd}/huge.txt`, "x".repeat(2 * 1024 * 1024 + 32));

      const untrackedDiff = yield* history.diff({
        cwd,
        workingTree: true,
        path: "untracked.txt",
      });
      assert.include(untrackedDiff.patch, "+brand new");

      const binaryContents = yield* history.fileContents({
        cwd,
        workingTree: true,
        path: "bin.dat",
        status: "?",
      });
      assert.isTrue(binaryContents.isBinary);
      assert.equal(binaryContents.newContents, "");

      const hugeContents = yield* history.fileContents({
        cwd,
        workingTree: true,
        path: "huge.txt",
        status: "?",
      });
      assert.isTrue(hugeContents.truncated);
      assert.equal(hugeContents.newContents, "");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.live(
  "executes branch warnings, partial commits, amend, stash, rollback, conflict resolution, and redacts console secrets",
  () =>
    Effect.gen(function* () {
      const { cwd, fs, commit, history } = yield* fixture;
      const base = yield* commit("shared.txt", "base\n", "Base");

      assert.equal(
        (yield* history.mutate({
          cwd,
          action: { kind: "createBranch", name: "feature/work", startPoint: base },
        })).status,
        "ok",
      );
      yield* fs.writeFileString(`${cwd}/shared.txt`, "feature-change\n");
      yield* fs.writeFileString(`${cwd}/other.txt`, "keep-uncommitted\n");
      const partialCommit = yield* history.mutate({
        cwd,
        action: { kind: "commit", message: "feat: partial", paths: ["shared.txt"] },
      });
      assert.equal(partialCommit.status, "ok");

      const wtAfterPartial = yield* history.workingTree({ cwd });
      assert.deepEqual(
        wtAfterPartial.unversioned.map((item) => item.path),
        ["other.txt"],
      );

      assert.equal(
        (yield* history.mutate({
          cwd,
          action: { kind: "commit", message: "feat: amended subject", paths: [], amend: true },
        })).status,
        "ok",
      );
      assert.equal((yield* history.workingTree({ cwd })).headMessage, "feat: amended subject");

      assert.equal(
        (yield* history.mutate({
          cwd,
          action: { kind: "stashSave", message: "wip untracked", includeUntracked: true },
        })).status,
        "ok",
      );
      const wtStashed = yield* history.workingTree({ cwd });
      assert.lengthOf(wtStashed.stashes, 1);
      assert.include(
        (yield* history.stashFiles({ cwd, stashRef: "stash@{0}" })).patch,
        "keep-uncommitted",
      );
      assert.equal(
        (yield* history.mutate({
          cwd,
          action: { kind: "stashAction", operation: "pop", stashRef: "stash@{0}" },
        })).status,
        "ok",
      );
      assert.equal(
        (yield* history.mutate({ cwd, action: { kind: "rollback", paths: ["other.txt"] } })).status,
        "ok",
      );
      assert.isFalse(yield* fs.exists(`${cwd}/other.txt`));

      assert.equal(
        (yield* history.mutate({ cwd, action: { kind: "checkout", ref: "main" } })).status,
        "ok",
      );
      const deleteWarn = yield* history.mutate({
        cwd,
        action: { kind: "deleteRef", refKind: "local", name: "feature/work" },
      });
      assert.equal(deleteWarn.status, "unmerged_branch_warning");
      assert.equal(deleteWarn.unmergedCount, 1);

      yield* commit("shared.txt", "main-change\n", "Main diverge");
      const mergeConflict = yield* history.mutate({
        cwd,
        action: { kind: "merge", ref: "feature/work" },
      });
      assert.equal(mergeConflict.status, "failed");
      const conflictWt = yield* history.workingTree({ cwd });
      assert.deepEqual(conflictWt.conflict, { operation: "merge", files: ["shared.txt"] });

      assert.equal(
        (yield* history.mutate({
          cwd,
          action: {
            kind: "conflictResolve",
            operation: "accept-theirs",
            path: "shared.txt",
          },
        })).status,
        "ok",
      );
      assert.equal(
        (yield* history.mutate({
          cwd,
          action: { kind: "conflictResolve", operation: "continue" },
        })).status,
        "ok",
      );
      assert.isNull((yield* history.workingTree({ cwd })).conflict);

      const redacted = redactGitConsoleText(
        "fatal: https://alice:ghp_1234567890abcdefghijklmnop@github.com/org/repo.git Authorization: Bearer supersecret12345",
      );
      assert.notInclude(redacted, "ghp_");
      assert.notInclude(redacted, "alice:");
      assert.notInclude(redacted, "supersecret12345");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
