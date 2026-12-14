import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as ServerConfig from "../config.ts";
import type * as GitManager from "../git/GitManager.ts";
import { withGitSpawnBudget } from "../vcs/GitSpawnBudget.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { committedWorkOf, makeCommittedBranchCheck } from "./committedBranches.ts";

describe("committedWorkOf", () => {
  it("records the branches a chat committed to or pushed, and the folders it named", () => {
    const work = committedWorkOf(
      [
        {
          input: "cd ~/.agents && git commit -m 'Fix the inbox'",
          output: "lint ok\n[fix/inbox 1a2b3c4] Fix the inbox\n 1 file changed",
        },
        {
          input: "git -C /repos/polybot push -u origin HEAD",
          output: [
            "To example.test:owner/polybot.git",
            " * [new branch]      HEAD -> autopilot/ado-1",
            "   0a1b2c3..4d5e6f7  release -> refs/heads/release",
            " ! [rejected]        stale -> stale (non-fast-forward)",
            " * [new tag]         v1 -> v1",
          ].join("\n"),
        },
      ],
      "/home/agent",
    );
    assert.deepEqual([...work.branches].toSorted(), ["autopilot/ado-1", "fix/inbox", "release"]);
    assert.deepEqual([...work.folders].toSorted(), ["/home/agent/.agents", "/repos/polybot"]);
  });

  it("records nothing for commands that only read a repository", () => {
    const work = committedWorkOf(
      [
        { input: "cd /repos/other && git log --oneline", output: "[main 1a2b3c4] not a commit" },
        { input: "git commit -m x", output: "[detached HEAD 1a2b3c4] x" },
        { input: "git commit -m x", output: "[main~1 1a2b3c4] x" },
      ],
      "/home/agent",
    );
    assert.deepEqual([...work.branches], []);
  });
});

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-committed-branches-config-" }).pipe(
      Layer.provide(services),
    ),
  ),
  Layer.provideMerge(services),
);

const noPullRequest: GitManager.GitManager["Service"]["branchPullRequest"] = () =>
  Effect.succeed(null);

const pullRequestAt =
  (
    headSha: string,
    state: "open" | "closed" | "merged",
    baseRef = "main",
  ): GitManager.GitManager["Service"]["branchPullRequest"] =>
  () =>
    Effect.succeed({
      number: 7,
      title: "Feature",
      url: "https://example.test/owner/repository/pull/7",
      baseRef,
      headRef: "feature",
      state,
      repositoryKey: "example.test/owner/repository",
      updatedAt: "2026-12-10T00:00:00.000Z",
      headSha,
    });

/** A clone of a bare origin with `feature` one commit ahead of main, in a second checkout too. */
const repository = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-committed-branches-" });
  const origin = `${root}/origin.git`;
  const cwd = `${root}/clone`;
  const git = (args: ReadonlyArray<string>, at = cwd) =>
    driver
      .execute({ operation: "test.committedBranches", cwd: at, args: [...args] })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const commit = (message: string, at = cwd) =>
    git(
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", message],
      at,
    );
  const commitFile = (name: string, at = cwd) =>
    fileSystem
      .writeFileString(`${at}/${name}`, `${name}\n`)
      .pipe(
        Effect.andThen(git(["add", name], at)),
        Effect.andThen(
          git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", name], at),
        ),
      );
  yield* git(["init", "--bare", "-b", "main", origin], root);
  yield* git(["clone", origin, cwd], root);
  yield* commit("base");
  yield* git(["push", "origin", "main"]);
  yield* git(["switch", "-c", "feature"]);
  yield* commitFile("feature.txt");
  const tip = yield* git(["rev-parse", "HEAD"]);
  yield* git(["switch", "main"]);
  const check = (
    options: {
      readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
      readonly maxFolders?: { readonly named: number; readonly searched: number };
    } = {},
  ) =>
    makeCommittedBranchCheck({
      driver,
      branchPullRequest: options.branchPullRequest ?? noPullRequest,
      accountedTips: new Set(),
      maxFolders: options.maxFolders ?? { named: 10, searched: 10 },
    });
  return { root, origin, cwd, git, commit, commitFile, tip, check };
});

const feature = new Set(["feature"]);

/** Whether an effect starts more git processes than `budget`, which the budget logs. */
const exceedsGitSpawns = <A, E, R>(effect: Effect.Effect<A, E, R>, budget: number) =>
  Effect.gen(function* () {
    let exceeded = false;
    const logger = Logger.make(({ message }) => {
      if (JSON.stringify(message).includes("git spawn budget")) exceeded = true;
    });
    yield* effect.pipe(withGitSpawnBudget("test", budget), Effect.provide(Logger.layer([logger])));
    return exceeded;
  });

it.layer(layer)("makeCommittedBranchCheck", (it) => {
  it.effect("finds a committed branch that main does not hold", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, tip, check } = yield* repository;
        assert.deepEqual(
          yield* check().findUnlanded({
            namedFolders: [cwd],
            searchedFolders: [],
            branches: feature,
          }),
          {
            folder: cwd,
            branch: "feature",
            tip,
          },
        );
      }),
    ),
  );

  it.effect("holds nothing for a branch the chat never committed to", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, check } = yield* repository;
        const result = yield* check().findUnlanded({
          namedFolders: [cwd],
          searchedFolders: [],
          branches: new Set(["other"]),
        });
        assert.equal(result, null);
      }),
    ),
  );

  it.effect("lets go once the branch is merged, rebased onto main or deleted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const merged = yield* repository;
        yield* merged.git(["merge", "--ff-only", "feature"]);
        yield* merged.git(["push", "origin", "main"]);
        const rebased = yield* repository;
        yield* rebased.commit("main moved on");
        yield* rebased.git([
          "-c",
          "user.email=t@t",
          "-c",
          "user.name=t",
          "cherry-pick",
          rebased.tip,
        ]);
        yield* rebased.git(["push", "origin", "main"]);
        const deleted = yield* repository;
        yield* deleted.git(["branch", "-D", "feature"]);

        for (const { cwd, check } of [merged, rebased, deleted]) {
          assert.equal(
            yield* check().findUnlanded({
              namedFolders: [cwd],
              searchedFolders: [],
              branches: feature,
            }),
            null,
          );
        }
      }),
    ),
  );

  it.effect("fetches main before holding, so work landed from elsewhere is seen", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, origin, cwd, git, tip, check } = yield* repository;
        const elsewhere = `${root}/elsewhere`;
        yield* git(["clone", origin, elsewhere], root);
        yield* git(["fetch", cwd, `feature:feature`], elsewhere);
        yield* git(["merge", "--ff-only", tip], elsewhere);
        yield* git(["push", "origin", "main"], elsewhere);

        assert.equal(
          yield* check().findUnlanded({
            namedFolders: [cwd],
            searchedFolders: [],
            branches: feature,
          }),
          null,
        );
      }),
    ),
  );

  it.effect("lets a pull request at the tip account for the branch, unless merged elsewhere", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, tip, check } = yield* repository;
        const unlanded = { folder: cwd, branch: "feature", tip };

        for (const state of ["merged", "open", "closed"] as const) {
          const result = yield* check({
            branchPullRequest: pullRequestAt(tip, state),
          }).findUnlanded({ namedFolders: [cwd], searchedFolders: [], branches: feature });
          assert.equal(result, null, state);
        }
        for (const pullRequest of [
          pullRequestAt("older-head", "merged"),
          pullRequestAt(tip, "merged", "staging"),
        ]) {
          const result = yield* check({ branchPullRequest: pullRequest }).findUnlanded({
            namedFolders: [cwd],
            searchedFolders: [],
            branches: feature,
          });
          assert.deepEqual(result, unlanded);
        }
      }),
    ),
  );

  it.effect("finds a pushed branch that exists only on the remote", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, git, tip, check } = yield* repository;
        yield* git(["push", "origin", "feature"]);
        yield* git(["branch", "-D", "feature"]);
        assert.deepEqual(
          yield* check().findUnlanded({
            namedFolders: [cwd],
            searchedFolders: [],
            branches: feature,
          }),
          {
            folder: cwd,
            branch: "feature",
            tip,
          },
        );
      }),
    ),
  );

  it.effect("searches other folders for the branch while it has room", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { cwd, tip, check } = yield* repository;
        const plain = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-not-a-repo-" });

        assert.deepEqual(
          yield* check().findUnlanded({
            namedFolders: [plain],
            searchedFolders: [cwd],
            branches: feature,
          }),
          { folder: cwd, branch: "feature", tip },
        );
      }),
    ),
  );

  it.effect("counts a default branch ahead of its remote only in a folder the chat named", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, git, commit, check } = yield* repository;
        yield* commit("local only");
        const tip = yield* git(["rev-parse", "HEAD"]);
        const main = new Set(["main"]);

        assert.equal(
          yield* check().findUnlanded({ namedFolders: [], searchedFolders: [cwd], branches: main }),
          null,
        );
        assert.deepEqual(
          yield* check().findUnlanded({ namedFolders: [cwd], searchedFolders: [], branches: main }),
          { folder: cwd, branch: "main", tip },
        );
      }),
    ),
  );

  it.effect("lists each folder with one git process and checks a landed branch with one more", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { root, origin, cwd, git, commit, tip, check } = yield* repository;
        const others = [`${root}/a`, `${root}/b`, `${root}/c`];
        for (const other of others) yield* git(["clone", origin, other], root);
        yield* commit("main moved on");
        yield* git(["-c", "user.email=t@t", "-c", "user.name=t", "cherry-pick", tip]);
        yield* git(["push", "origin", "main"]);

        const nowhere = check().findUnlanded({
          namedFolders: [cwd],
          searchedFolders: others,
          branches: new Set(["missing"]),
        });
        const landed = check().findUnlanded({
          namedFolders: [cwd],
          searchedFolders: [],
          branches: feature,
        });
        assert.isFalse(yield* exceedsGitSpawns(nowhere, 4));
        assert.isFalse(yield* exceedsGitSpawns(landed, 2));
      }),
    ),
  );

  it.effect("defers only a folder the chat named that it could not read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { cwd, check } = yield* repository;
        const plain = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-not-a-repo-" });
        const limited = () => check({ maxFolders: { named: 1, searched: 1 } });

        assert.equal(
          yield* check().findUnlanded({
            namedFolders: [plain, `${plain}/gone`],
            searchedFolders: [],
            branches: feature,
          }),
          null,
        );
        assert.equal(
          yield* limited().findUnlanded({
            namedFolders: [plain],
            searchedFolders: [`${plain}/gone`, cwd],
            branches: feature,
          }),
          null,
        );
        assert.equal(
          yield* limited().findUnlanded({
            namedFolders: [plain, cwd],
            searchedFolders: [],
            branches: feature,
          }),
          "deferred",
        );
      }),
    ),
  );
});
