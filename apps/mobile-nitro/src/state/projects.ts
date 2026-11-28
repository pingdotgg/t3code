import { buildProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { preferencesAtom } from "./preferences.ts";
import { environmentProjects } from "./threads.ts";

export const projectEnvironment = createProjectEnvironmentAtoms(connectionAtomRuntime, {
  projectAtom: environmentProjects.projectAtom,
});

/** Projects across environments, grouped the way Settings → General says. */
export const projectGroupsAtom = Atom.make((get) =>
  buildProjectGroups({
    projects: get(environmentProjects.projectsAtom),
    settings: {
      sidebarProjectGroupingMode: get(preferencesAtom).projectGroupingMode,
      sidebarProjectGroupingOverrides: {},
    },
  }),
).pipe(Atom.withLabel("nitro:project-groups"));
