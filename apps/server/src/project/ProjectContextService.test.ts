import { EnvironmentId, formatProjectContextForPrompt, ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectContextService from "./ProjectContextService.ts";

const makeTestLayer = () =>
  ProjectContextService.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(runMigrations()).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );

it.effect("stores, updates, clears, and formats project instructions per project", () =>
  Effect.gen(function* () {
    const service = yield* ProjectContextService.ProjectContextService;
    const projectA = ProjectId.make("project-a");
    const projectB = ProjectId.make("project-b");

    const empty = yield* service.get(projectA);
    expect(empty.instructions).toBe("");
    expect(empty.instructionsUpdatedAt).toBeNull();
    expect(yield* service.formatPromptContext({ projectId: projectA })).toBe("");

    const saved = yield* service.setInstructions({
      projectId: projectA,
      instructions: "  Always run targeted vp tests before committing.  ",
    });
    expect(saved.instructions).toBe("Always run targeted vp tests before committing.");
    expect(saved.updatedAt).not.toBeNull();

    const fetchedA = yield* service.get(projectA);
    const fetchedB = yield* service.get(projectB);
    expect(fetchedA.instructions).toBe("Always run targeted vp tests before committing.");
    expect(fetchedB.instructions).toBe("");

    const initialPrompt = yield* service.formatPromptContext({ projectId: projectA });
    expect(initialPrompt).toContain("<project_context>");
    expect(initialPrompt).toContain("<project_instructions>");
    expect(initialPrompt).toContain("Always run targeted vp tests before committing.");

    const unchangedPrompt = yield* service.formatPromptContext({
      projectId: projectA,
      sinceIso: saved.updatedAt,
    });
    expect(unchangedPrompt).toBe("");

    const remotePrompt = yield* service.formatPromptContext({
      projectId: projectA,
      remoteHome: {
        environmentId: EnvironmentId.make("env-home"),
        projectId: projectA,
      },
    });
    expect(remotePrompt).toContain('environmentId="env-home"');
    expect(remotePrompt).toContain('projectId="project-a"');

    const cleared = yield* service.setInstructions({
      projectId: projectA,
      instructions: "   ",
    });
    expect(cleared.instructions).toBe("");
    expect(cleared.updatedAt).toBeNull();
    expect(yield* service.formatPromptContext({ projectId: projectA })).toBe("");
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("truncates oversized project instructions to the prompt budget", () =>
  Effect.sync(() => {
    const longInstructions = "a".repeat(200);
    const formatted = formatProjectContextForPrompt({
      instructions: longInstructions,
      maxInstructionChars: 50,
    });
    expect(formatted).toContain("<project_instructions>");
    expect(formatted).toContain("...(truncated to fit context budget)");
    expect(formatted.length).toBeLessThan(200);
  }),
);
