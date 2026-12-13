import { withPendingScratchProjects } from "@t3tools/client-runtime/state/projects";
import { useGT } from "gt-react-native";

import { useProjects, useServerConfigs } from "../../state/entities";

/** Projects a new task can start in, with No project's stand-in where it does not exist yet. */
export function useNewTaskProjects() {
  const gt = useGT();
  return withPendingScratchProjects(useProjects(), useServerConfigs(), gt`No project`);
}
