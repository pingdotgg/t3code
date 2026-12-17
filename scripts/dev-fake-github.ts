// Development only: serves client-metrics' fake GitHub Enterprise host until Ctrl-C, so pull
// request comments, reviews, and checks show in a dev server without a real forge account.
// Usage: vp run dev:fake-github <new project dir>; then source <dir>.env before `vp run dev`.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { DIFF_FILES, pullRequestDetail, sourceFile } from "./metrics/core/fixture.ts";
import { serveFakeGitHub } from "./metrics/core/forge.ts";
import { run, ScenarioError } from "./scenarios/shell.ts";

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = process.argv[2];
  if (target === undefined) {
    return yield* new ScenarioError({ message: "usage: vp run dev:fake-github <new project dir>" });
  }
  const project = path.resolve(target);
  if (yield* fs.exists(project)) {
    return yield* new ScenarioError({ message: `${project} already exists; pass a new directory` });
  }
  const forge = yield* serveFakeGitHub({ detail: pullRequestDetail() });
  const git = (args: ReadonlyArray<string>) => run("git", args, { cwd: project });
  yield* fs.makeDirectory(path.join(project, "src"), { recursive: true });
  yield* fs.writeFileString(path.join(project, "README.md"), "# fake github project\n");
  for (let index = 0; index < DIFF_FILES; index++) {
    yield* fs.writeFileString(
      path.join(project, `src/module${index}.ts`),
      sourceFile(index, "before"),
    );
  }
  yield* git(["init", "-q", "-b", "main"]);
  yield* git(["add", "."]);
  yield* git(["-c", "user.email=bench@t3.codes", "-c", "user.name=bench", "commit", "-qm", "init"]);
  for (let index = 0; index < DIFF_FILES; index++) {
    yield* fs.writeFileString(
      path.join(project, `src/module${index}.ts`),
      sourceFile(index, "after"),
    );
  }
  yield* forge.setupProject(project);
  const envFile = `${project}.env`;
  yield* fs.writeFileString(
    envFile,
    Object.entries(forge.env)
      .map(([name, value]) => `export ${name}='${value}'`)
      .join("\n") + "\n",
  );
  yield* Console.log(
    [
      `Fake GitHub Enterprise host ${forge.host} is up. Project: ${project} (branch bench/feature, PR #1).`,
      `In another shell: source ${envFile} && vp run dev   (a fresh T3CODE_HOME is best),`,
      `then add the project. Ctrl-C here stops the host.`,
    ].join("\n"),
  );
  return yield* Effect.never;
});

program.pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain);
