import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitHubChangeRequestTemplate from "./gitHubChangeRequestTemplate.ts";

const TEMPLATE_DIRECTORIES = [
  ".github/PULL_REQUEST_TEMPLATE",
  ".github/Pull_Request_Template",
  ".GITHUB/PULL_REQUEST_TEMPLATE",
  "Docs/Pull_Request_Template",
] as const;

const layerPrTemplateDetectionTest = Layer.merge(
  TestSourceControlHost.layerWithRealGit(),
  NodeServices.layer,
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { git } = yield* SourceControlHost.SourceControlHost;
    return yield* git.execute({
      operation: "PrTemplateDetection.test.runGit",
      cwd,
      args,
    });
  });

const runWithTempDirectory = <A, E, R>(
  test: (cwd: string) => Effect.Effect<A, E, R | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pr-template-" });
      yield* runGit(cwd, ["init", "--initial-branch=main"]);
      yield* runGit(cwd, ["config", "user.email", "test@example.com"]);
      yield* runGit(cwd, ["config", "user.name", "Test User"]);
      return yield* test(cwd);
    }),
  ).pipe(Effect.provide(layerPrTemplateDetectionTest));

const writeTemplate = (cwd: string, relativePath: string, contents: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const templatePath = path.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(templatePath), { recursive: true });
    yield* fileSystem.writeFileString(templatePath, contents);
    return templatePath;
  });

const commitTemplates = (cwd: string) =>
  Effect.gen(function* () {
    yield* runGit(cwd, ["add", "-A"]);
    yield* runGit(cwd, ["commit", "--allow-empty", "-m", "Add pull request templates"]);
  });

const detectTemplate = (cwd: string, treeish = "HEAD") =>
  Effect.gen(function* () {
    const { git } = yield* SourceControlHost.SourceControlHost;
    return yield* GitHubChangeRequestTemplate.detect(cwd, treeish, git.execute);
  });

it.effect("reads templates from the requested base tree", () =>
  runWithTempDirectory((cwd) =>
    Effect.gen(function* () {
      yield* writeTemplate(cwd, "README.md", "initial\n");
      yield* commitTemplates(cwd);
      yield* runGit(cwd, ["branch", "feature"]);
      yield* writeTemplate(cwd, ".github/pull_request_template.md", "base template");
      yield* commitTemplates(cwd);
      yield* runGit(cwd, ["checkout", "feature"]);

      assert.isTrue(Option.isNone(yield* detectTemplate(cwd)));
      assert.strictEqual(
        Option.getOrUndefined(yield* detectTemplate(cwd, "main")),
        "base template",
      );
    }),
  ),
);

it.effect.each(TEMPLATE_DIRECTORIES)("recognizes the $0 directory", (relativeDirectory) =>
  runWithTempDirectory((cwd) =>
    Effect.gen(function* () {
      yield* writeTemplate(cwd, `${relativeDirectory}/template.MD`, "directory template");
      yield* commitTemplates(cwd);

      const template = yield* detectTemplate(cwd);
      assert.strictEqual(Option.getOrUndefined(template), "directory template");
    }),
  ),
);

it.effect.skipIf(!symlinksSupported)(
  "rejects a committed template symlink escaping the repository",
  () =>
    runWithTempDirectory((cwd) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outsideDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-pr-template-outside-",
        });
        const outsideTemplate = path.join(outsideDirectory, "secret.md");
        yield* fileSystem.writeFileString(outsideTemplate, "LOCAL_SECRET_SENTINEL");
        const escapedTemplatePath = path.join(cwd, ".github", "pull_request_template.md");
        yield* fileSystem.makeDirectory(path.dirname(escapedTemplatePath), { recursive: true });
        yield* fileSystem.symlink(outsideTemplate, escapedTemplatePath);
        yield* writeTemplate(cwd, "pull_request_template.md", "safe template");
        yield* commitTemplates(cwd);

        const template = yield* detectTemplate(cwd);
        assert.strictEqual(Option.getOrUndefined(template), "safe template");
        assert.notInclude(
          Option.getOrElse(template, () => ""),
          "LOCAL_SECRET_SENTINEL",
        );
      }),
    ),
);

it.effect.each(["docs/PuLl_ReQuEsT_TeMpLaTe.Md"])(
  "reads committed text and mixed-case template $0 from a subdirectory",
  (relativePath) =>
    runWithTempDirectory((cwd) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* runGit(cwd, ["config", "grep.patternType", "fixed"]);
        yield* runGit(cwd, ["config", "color.grep", "always"]);
        yield* writeTemplate(cwd, relativePath, "committed template");
        yield* writeTemplate(cwd, "nested/README.md", "project");
        for (let index = 0; index < 600; index += 1) {
          yield* writeTemplate(cwd, `docs/${index}-${"a".repeat(180)}.md`, "guide");
        }
        yield* commitTemplates(cwd);
        yield* writeTemplate(cwd, relativePath, "uncommitted template");

        assert.strictEqual(
          Option.getOrUndefined(yield* detectTemplate(path.join(cwd, "nested"))),
          "committed template",
        );
      }),
    ),
);

it.effect(
  "reads a mixed-case template directory from a subdirectory while ignoring nested and empty files",
  () =>
    runWithTempDirectory((cwd) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* runGit(cwd, ["config", "grep.patternType", "fixed"]);
        yield* runGit(cwd, ["config", "color.grep", "always"]);
        yield* writeTemplate(cwd, ".GITHUB/PULL_REQUEST_TEMPLATE/only.txt", "only txt template");
        yield* writeTemplate(cwd, ".github/Pull_Request_Template/nested/ignored.md", "nested");
        yield* writeTemplate(cwd, ".github/pull_request_template/empty.md", "");
        yield* writeTemplate(cwd, "Docs/Pull_Request_Template/default.md", "docs template");
        yield* writeTemplate(cwd, "nested/README.md", "project");
        yield* commitTemplates(cwd);

        assert.strictEqual(
          Option.getOrUndefined(yield* detectTemplate(path.join(cwd, "nested"))),
          "only txt template",
        );
      }),
    ),
);

it.effect("treats templates split across differently-cased directory variants as ambiguous", () =>
  runWithTempDirectory((cwd) =>
    Effect.gen(function* () {
      yield* writeTemplate(cwd, ".github/Pull_Request_Template/a.md", "first");
      yield* writeTemplate(cwd, ".github/pull_request_template/b.txt", "second");
      yield* writeTemplate(cwd, "docs/pull_request_template/fallback.md", "fallback");
      yield* commitTemplates(cwd);

      assert.isTrue(Option.isNone(yield* detectTemplate(cwd)));
    }),
  ),
);

it.effect("ignores nested-only mixed-case directories and falls through in precedence order", () =>
  runWithTempDirectory((cwd) =>
    Effect.gen(function* () {
      yield* writeTemplate(cwd, ".github/Pull_Request_Template/nested/ignored.md", "nested");
      yield* writeTemplate(cwd, "Docs/Pull_Request_Template/default.md", "docs template");
      yield* commitTemplates(cwd);

      assert.strictEqual(Option.getOrUndefined(yield* detectTemplate(cwd)), "docs template");
    }),
  ),
);

it.effect.skipIf(!symlinksSupported)(
  "ignores a committed symlink inside a mixed-case template directory",
  () =>
    runWithTempDirectory((cwd) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outsideDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-pr-template-outside-",
        });
        const outsideTemplate = path.join(outsideDirectory, "secret.md");
        yield* fileSystem.writeFileString(outsideTemplate, "LOCAL_SECRET_SENTINEL");
        const escapedTemplatePath = path.join(cwd, ".github", "Pull_Request_Template", "link.md");
        yield* fileSystem.makeDirectory(path.dirname(escapedTemplatePath), { recursive: true });
        yield* fileSystem.symlink(outsideTemplate, escapedTemplatePath);
        yield* writeTemplate(cwd, ".github/Pull_Request_Template/bug.md", "bug template");
        yield* commitTemplates(cwd);

        const template = yield* detectTemplate(cwd);
        assert.strictEqual(Option.getOrUndefined(template), "bug template");
      }),
    ),
);
