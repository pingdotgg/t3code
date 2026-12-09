import * as Effect from "effect/Effect";

import { createSourceControlEnvironmentAtoms } from "@t3tools/client-runtime/state/source-control";

import { connectionAtomRuntime } from "../connection/runtime";
import { useProjectRailStore } from "../projectRailStore";

const commands = createSourceControlEnvironmentAtoms(connectionAtomRuntime);

export const sourceControlEnvironment = {
  ...commands,
  startProjectClone: {
    ...commands.startProjectClone,
    run: (...[registry, target]: Parameters<typeof commands.startProjectClone.run>) =>
      commands.startProjectClone.run(registry, target).pipe(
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
      ),
  },
};
