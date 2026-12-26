import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { memoryStorage } from "../../../testkit/fixtures/AppsWebDrafts.ts";
import { DraftId } from "../../routes.ts";
import { draftSessionStore, moveProjectDraftSessions, type DraftSession } from "./draftSession.ts";

const session = (environmentId: string, projectId: string): DraftSession => ({
  environmentId: EnvironmentId.make(environmentId),
  projectId: ProjectId.make(projectId),
  scratch: false,
  pickedModel: null,
  extraModels: [],
  interactionMode: "default",
  runtimeMode: null,
  envMode: "local",
  selectedBranch: null,
  startFromOrigin: false,
  worktreePath: null,
  worktreeRepositories: null,
  environmentSelection: "auto",
  loadBalancedEnvironmentId: EnvironmentId.make("laptop"),
});

it.effect("removing a checkout moves all its drafts, thread groups too (#51481)", () =>
  Effect.gen(function* () {
    const { storage } = memoryStorage({});
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const plain = DraftId.make("plain");
    const group = DraftId.make("group");
    const other = DraftId.make("other");
    draftSessionStore(plain).write(session("laptop", "app"));
    draftSessionStore(group).write(session("laptop", "app"));
    draftSessionStore(other).write(session("laptop", "docs"));

    yield* moveProjectDraftSessions(
      { environmentId: EnvironmentId.make("laptop"), projectId: ProjectId.make("app") },
      { environmentId: EnvironmentId.make("desktop"), projectId: ProjectId.make("app-2") },
    );

    for (const id of [plain, group]) {
      const moved = Option.getOrThrow(draftSessionStore(id).read());
      assert.deepStrictEqual(
        [moved.environmentId, moved.projectId, moved.environmentSelection],
        ["desktop", "app-2", "manual"],
      );
      assert.isNull(moved.loadBalancedEnvironmentId);
    }
    assert.strictEqual(Option.getOrThrow(draftSessionStore(other).read()).projectId, "docs");
  }).pipe(Effect.scoped),
);
