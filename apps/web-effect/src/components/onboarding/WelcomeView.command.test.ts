import { CommandId, ProjectId } from "@t3tools/contracts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as EnvironmentsFixtures from "../../services/Environments.test-fixtures.ts";
import * as OnboardingApi from "../../services/OnboardingApi.ts";
import * as SettingsCoreApiFixtures from "../../services/SettingsCoreApi.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { WelcomeMessage, RunImport } from "./WelcomeView.ts";
import { EMPTY_IMPORT_PROGRESS } from "./welcomeLogic.ts";

const created: Array<{ readonly projectId: ProjectId; readonly commandId: CommandId }> = [];
const imported: Array<string> = [];
// The first import of "/work/b" fails, as a dropped connection would.
let failB = true;

// The project an earlier Start added is listed once it was created.
const listed = new Map<string, ProjectId>();
const onboarding = Layer.mock(OnboardingApi.OnboardingApi, {
  projectAt: (_environmentId, path) => Effect.succeed(Option.fromNullishOr(listed.get(path))),
  createProject: (input) =>
    Effect.sync(() => {
      created.push({ projectId: input.projectId, commandId: input.commandId });
      listed.set(input.workspaceRoot, input.projectId);
    }),
  importThreads: (input) =>
    Effect.suspend(() => {
      imported.push(input.workspaceRoot);
      if (input.workspaceRoot === "/work/b" && failB) {
        failB = false;
        return Effect.die("lost");
      }
      return Effect.succeed({ importedCount: 2, skippedCount: 0 });
    }),
});

layer(
  RunImport.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        onboarding,
        SettingsCoreApiFixtures.makeMemory(),
        EnvironmentsFixtures.makeMemory([]),
        Layer.mock(EnvironmentServices.EnvironmentServices, {
          get: () =>
            Layer.effectContext<EnvironmentServices.EnvironmentServiceSet, never, never>(
              Effect.die("no other environment"),
            ),
        }),
      ),
    ),
  ),
)("RunImport", (it) => {
  it.effect("a second Start resumes the import with the same project ids, as apps/web", () =>
    Effect.gen(function* () {
      const projects = [
        { path: "/work/a", title: "a", projectId: null },
        { path: "/work/b", title: "b", projectId: null },
      ];
      const first = yield* RunImport.make({
        environmentId: null,
        listedIn: LOCAL_ENVIRONMENT_ID,
        projects,
        progress: EMPTY_IMPORT_PROGRESS,
      }).effect;
      assert.strictEqual(first._tag, "FinishedImport");
      if (first._tag !== "FinishedImport") return;
      assert.strictEqual(first.importedProjects, 1);
      assert.deepStrictEqual(Object.keys(first.progress.imported), ["/work/a"]);

      const second = yield* RunImport.make({
        environmentId: null,
        listedIn: LOCAL_ENVIRONMENT_ID,
        projects,
        progress: first.progress,
      }).effect;
      assert.strictEqual(second._tag, "FinishedImport");
      if (second._tag !== "FinishedImport") return;
      // "/work/a" is not added or imported again; "/work/b" is the project the first Start added.
      assert.deepStrictEqual(imported, ["/work/a", "/work/b", "/work/b"]);
      assert.lengthOf(created, 2);
      assert.strictEqual(second.progress.imported["/work/b"], created[1]?.projectId);
      assert.strictEqual(second.importedProjects, 2);
      assert.deepStrictEqual(
        second,
        WelcomeMessage.FinishedImport({
          progress: second.progress,
          selection: ["/work/a", "/work/b"],
          importedProjects: 2,
          skippedThreads: 0,
        }),
      );
    }),
  );
});
