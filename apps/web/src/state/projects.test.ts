import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import { it } from "@effect/vitest";

import { useProjectRailStore } from "../projectRailStore";
import { tapProjectRailVisibility } from "./projects";

it.effect("marks client-created projects visible in the rail only on success", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("create-machine");
    const createdId = ProjectId.make("created");
    const failedId = ProjectId.make("failed");
    const previous = useProjectRailStore.getState();
    try {
      useProjectRailStore.setState({
        byEnvironment: {
          [environmentId]: {
            initialized: true,
            visibility: { created: false, failed: false },
          },
        },
      });
      yield* Effect.exit(
        tapProjectRailVisibility(
          () => ({ environmentId, projectId: failedId }),
          Effect.fail("create failed" as const),
        ),
      );
      expect(useProjectRailStore.getState().byEnvironment[environmentId]?.visibility.failed).toBe(
        false,
      );

      yield* Effect.exit(
        tapProjectRailVisibility(
          (result) => ({ environmentId, projectId: result.projectId }),
          Effect.succeed({ projectId: createdId }),
        ),
      );
      expect(useProjectRailStore.getState().byEnvironment[environmentId]?.visibility.created).toBe(
        true,
      );
    } finally {
      useProjectRailStore.setState(previous);
    }
  }),
);
