import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { createSourceControlEnvironmentAtoms } from "@t3tools/client-runtime/state/source-control";

import { connectionAtomRuntime } from "../connection/runtime";
import { useProjectRailStore } from "../projectRailStore";

export function tapProjectRailCloneVisibility<A extends { readonly projectId: ProjectId }, E, R>(
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly projectId: ProjectId };
  },
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return effect.pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        if (result.projectId === target.input.projectId) {
          useProjectRailStore
            .getState()
            .setVisible(
              [{ environmentId: target.environmentId, projectId: result.projectId }],
              true,
            );
        }
      }),
    ),
  );
}

const commands = createSourceControlEnvironmentAtoms(connectionAtomRuntime);

export const sourceControlEnvironment = {
  ...commands,
  startProjectClone: {
    ...commands.startProjectClone,
    run: (...[registry, target]: Parameters<typeof commands.startProjectClone.run>) =>
      tapProjectRailCloneVisibility(target, commands.startProjectClone.run(registry, target)),
  },
};
