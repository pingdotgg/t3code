import { createCaptainShowsRoleAtom } from "@t3tools/client-runtime/state/captain";

import { environmentProjects } from "./projects";
import { environmentThreadShells } from "./threads";

export const captainShowsRoleAtom = createCaptainShowsRoleAtom({
  captainProjectRefsAtom: environmentThreadShells.captainProjectRefsAtom,
  projectAtom: environmentProjects.projectAtom,
});
