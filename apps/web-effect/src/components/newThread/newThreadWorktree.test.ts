import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { memoryStorage } from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import {
  rememberChoice,
  rememberedChoiceOf,
  worktreeChoiceKey,
  worktreeChoicesStore,
} from "./newThreadWorktree.ts";
import { filteredRepositories } from "./WorktreeRepositoriesControl.ts";

it("the repository filter finds names typed without their accents, as apps/web (#52027)", () => {
  const choices = [
    { repositoryPath: "/work/café", name: "Café" },
    { repositoryPath: "/work/api", name: "api", relativePath: "services/résumé" },
    { repositoryPath: "/work/docs", name: "docs" },
  ];
  const names = (filter: string) =>
    filteredRepositories(choices, filter).map((choice) => choice.name);
  assert.deepStrictEqual(names(" cafe "), ["Café"]);
  assert.deepStrictEqual(names("RESUME"), ["api"]);
  assert.strictEqual(names("").length, 3);
});

const key = worktreeChoiceKey({
  environmentId: EnvironmentId.make("environment-local"),
  id: ProjectId.make("project-1"),
});

it.effect("a new worktree draft starts from the repositories last chosen in apps/web", () =>
  Effect.gen(function* () {
    // What apps/web's worktreeRepositoryChoiceStore persists.
    const appsWeb = {
      state: {
        chosenByProject: { [key]: ["packages/a"] },
        baseBranchByProject: { [key]: "main" },
      },
      version: 0,
    };
    const { storage, values } = memoryStorage({
      "t3code:worktree-repository-choices:v1": JSON.stringify(appsWeb),
    });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));

    const choices = Option.getOrUndefined(yield* worktreeChoicesStore.get);
    assert.deepStrictEqual(rememberedChoiceOf(choices, key), {
      repositories: ["packages/a"],
      baseBranch: "main",
    });

    yield* worktreeChoicesStore.set(rememberChoice(choices, key, { repositories: ["packages/b"] }));
    // Written back in apps/web's shape, which apps/web reads in turn.
    assert.deepStrictEqual(
      JSON.parse(values.get("t3code:worktree-repository-choices:v1") ?? "null"),
      { ...appsWeb, state: { ...appsWeb.state, chosenByProject: { [key]: ["packages/b"] } } },
    );
  }),
);
