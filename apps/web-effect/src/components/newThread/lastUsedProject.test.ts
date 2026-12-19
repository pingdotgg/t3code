import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { memoryStorage } from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import type { ProjectItem } from "../../model.ts";
import { AppRoute } from "../../routes.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { NewThreadViewNoDeps } from "../NewThreadView.ts";
import { rememberLastUsedProject, routeProjectOf, saveLastUsedProject } from "./lastUsedProject.ts";

const KEY = "t3code:last-used-project:v1";

const project = (id: string): ProjectItem => ({
  id: ProjectId.make(id),
  environmentId: memoryEnvironmentId,
  title: id,
  workspaceRoot: `/workspace/${id}`,
  defaultProvider: ProviderInstanceId.make("codex"),
  defaultModel: "gpt-5",
});

const withStorage = (entries: Record<string, string>) =>
  Effect.gen(function* () {
    const { storage, values } = memoryStorage(entries);
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    return values;
  });

it.effect("a new thread opened without a project starts in the one apps/web used last", () =>
  Effect.gen(function* () {
    // apps/web's scopedProjectKey, as its useLocalStorage writes it.
    yield* withStorage({ [KEY]: JSON.stringify(`${memoryEnvironmentId}:other`) });
    const s = Story.start(NewThreadViewNoDeps, {
      projects: [project("app"), project("other")],
      primaryEnvironmentId: memoryEnvironmentId,
      modelOptions: [],
    });
    assert.strictEqual(s.current.model.selectedProjectId, "other");
  }),
);

it.effect("the project of the thread or draft on screen is the one remembered", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("studio");
    const thread = { environmentId, projectId: ProjectId.make("p-thread") };
    assert.deepStrictEqual(
      routeProjectOf(
        AppRoute.EnvironmentThread({ params: { environmentId, threadId: ThreadId.make("t") } }),
        thread,
        memoryEnvironmentId,
      ),
      thread,
    );
    assert.deepStrictEqual(
      routeProjectOf(
        AppRoute.NewThread({ search: { project: ProjectId.make("p-new") } }),
        null,
        memoryEnvironmentId,
      ),
      { environmentId: memoryEnvironmentId, projectId: "p-new" },
    );
    assert.isNull(routeProjectOf(AppRoute.Usage(), null, memoryEnvironmentId));
    assert.isFalse(rememberLastUsedProject(null));
    const values = yield* withStorage({});
    yield* saveLastUsedProject(scopedProjectKey(thread));
    assert.strictEqual(values.get(KEY), JSON.stringify("studio:p-thread"));
  }),
);
