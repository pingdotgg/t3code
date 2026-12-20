// oxlint-disable effecttsgo/node-builtin-import -- writes template files into a real temp git checkout synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { GitCommandError } from "@t3tools/contracts";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";

const withRepository = <A, E>(
  test: (input: {
    readonly git: (...args: string[]) => Effect.Effect<string, GitCommandError>;
    readonly write: (path: string, contents: string) => Effect.Effect<void>;
    readonly commit: Effect.Effect<void, GitCommandError>;
    readonly readTemplate: (treeish?: string) => Effect.Effect<Option.Option<string>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const host = yield* SourceControlHost.SourceControlHost;
    const cwd = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-azure-template-"))),
      (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );
    const git = (...args: string[]) =>
      host.git
        .execute({ operation: "AzureDevOpsTemplate.test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const write = (path: string, contents: string) =>
      Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, path)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(cwd, path), contents);
      });
    const commit = Effect.gen(function* () {
      yield* git("add", "-A");
      yield* git("commit", "--allow-empty", "-m", "Add pull request templates");
    });
    yield* git("init", "--initial-branch=main");
    yield* git("config", "user.email", "test@example.com");
    yield* git("config", "user.name", "Test User");
    yield* git("config", "core.autocrlf", "false");
    yield* git("remote", "add", "origin", cwd);
    const provider = yield* AzureDevOpsSourceControlProvider.make.pipe(
      Effect.provide(Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({})),
    );
    return yield* test({
      git,
      write,
      commit,
      readTemplate: (treeish = "main") => provider.readChangeRequestTemplate!({ cwd, treeish }),
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      TestSourceControlHost.layerWithRealGit({
        git: { resolvePrimaryRemoteName: () => Effect.succeed("origin") },
      }),
    ),
  );

const publishMain = (git: (...args: string[]) => Effect.Effect<string, GitCommandError>) =>
  Effect.gen(function* () {
    yield* git("update-ref", "refs/remotes/origin/main", "main");
    yield* git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  });

it.effect("reads the default-branch template whatever branch the pull request targets", () =>
  withRepository(({ git, write, commit, readTemplate }) =>
    Effect.gen(function* () {
      const templatePath = ".azuredevops/pull_request_template.md";
      yield* write(templatePath, "Default branch template");
      yield* commit;
      yield* publishMain(git);
      yield* git("checkout", "-b", "release");
      yield* write(templatePath, "Release branch template");
      yield* commit;
      yield* write(templatePath, "Uncommitted template");

      assert.deepStrictEqual(
        yield* readTemplate("release"),
        Option.some("Default branch template"),
      );
    }),
  ),
);

it.effect.each([
  [
    "falls back to a non-empty .txt template in the same directory",
    [
      [".azuredevops/pull_request_template.md", "   \n\t\n"],
      [".azuredevops/pull_request_template.txt", "Fallback text template"],
    ],
    Option.some("Fallback text template"),
  ],
  [
    "falls back to a lower-priority directory when higher-priority templates are empty",
    [
      [".azuredevops/pull_request_template.md", "   \n"],
      ["docs/pull_request_template.md", "Docs template"],
    ],
    Option.some("Docs template"),
  ],
  [
    "returns none when every matching template is empty or whitespace-only",
    [
      [".azuredevops/pull_request_template.md", ""],
      [".azuredevops/pull_request_template.txt", "   \n\t"],
      ["docs/pull_request_template.md", "\n"],
    ],
    Option.none(),
  ],
] as const)("%s", ([, files, expected]) =>
  withRepository(({ git, write, commit, readTemplate }) =>
    Effect.gen(function* () {
      for (const [path, contents] of files) {
        yield* write(path, contents);
      }
      yield* commit;
      yield* publishMain(git);

      assert.deepStrictEqual(yield* readTemplate(), expected);
    }),
  ),
);
