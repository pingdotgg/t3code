import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoSourceControlProvider from "./ForgejoSourceControlProvider.ts";

const templateRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { git } = yield* SourceControlHost.SourceControlHost;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-forgejo-pr-template-" });
  const runGit = (args: ReadonlyArray<string>) =>
    git.execute({ operation: "forgejoChangeRequestTemplate.test.git", cwd, args });
  yield* runGit(["init", "--initial-branch=main", "--template="]);
  yield* runGit(["config", "user.email", "test@example.com"]);
  yield* runGit(["config", "user.name", "Test User"]);
  const provider = yield* ForgejoSourceControlProvider.make;

  return {
    runGit,
    writeTemplate: (relativePath: string, body: string) =>
      Effect.gen(function* () {
        const file = path.join(cwd, relativePath);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, body);
      }),
    commit: Effect.gen(function* () {
      yield* runGit(["add", "-A"]);
      yield* runGit(["commit", "--allow-empty", "-m", "Set pull request template"]);
    }),
    read: (treeish: string) =>
      provider.readChangeRequestTemplate?.({ cwd, treeish }) ?? Effect.succeedNone,
  };
});

const testLayer = Layer.mergeAll(
  TestSourceControlHost.layerWithRealGit(),
  Layer.mock(ForgejoCli.ForgejoCli)({}),
  NodeServices.layer,
);

it.live("reads the Gitea template committed to the target branch", () =>
  Effect.gen(function* () {
    const repo = yield* templateRepository;
    yield* repo.commit;
    yield* repo.runGit(["branch", "feature"]);
    yield* repo.writeTemplate(".gitea/pull_request_template.md", "## Expected on the PR");
    yield* repo.commit;
    yield* repo.runGit(["checkout", "feature"]);
    yield* repo.writeTemplate(".gitea/pull_request_template.md", "## Working tree only");

    assert.deepStrictEqual(yield* repo.read("main"), Option.some("## Expected on the PR"));
    assert.deepStrictEqual(yield* repo.read("HEAD"), Option.none());
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
