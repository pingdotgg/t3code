import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import { it } from "@effect/vitest";

import { useProjectRailStore } from "../projectRailStore";
import { tapProjectRailCloneVisibility } from "./sourceControl";

it.effect("shows client-initiated clones without overriding reused projects or failed clones", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("clone-machine");
    const existingId = ProjectId.make("existing");
    const newId = ProjectId.make("new");
    const previous = useProjectRailStore.getState();
    try {
      useProjectRailStore.setState({
        byEnvironment: {
          [environmentId]: { initialized: true, visibility: { existing: false, new: false } },
        },
      });
      const target = {
        environmentId,
        input: { projectId: newId },
      };
      yield* Effect.exit(
        tapProjectRailCloneVisibility(
          target,
          Effect.succeed({ projectId: existingId, cwd: "/work/repo" }),
        ),
      );
      expect(useProjectRailStore.getState().byEnvironment[environmentId]?.visibility.existing).toBe(
        false,
      );

      yield* Effect.exit(
        tapProjectRailCloneVisibility(target, Effect.fail("clone failed" as const)),
      );
      expect(useProjectRailStore.getState().byEnvironment[environmentId]?.visibility.new).toBe(
        false,
      );

      yield* Effect.exit(
        tapProjectRailCloneVisibility(
          target,
          Effect.succeed({ projectId: newId, cwd: "/work/repo" }),
        ),
      );
      expect(useProjectRailStore.getState().byEnvironment[environmentId]?.visibility.new).toBe(
        true,
      );
    } finally {
      useProjectRailStore.setState(previous);
    }
  }),
);
