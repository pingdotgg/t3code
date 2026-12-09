import * as Workspace from "@t2code/client-runtime/state/workspace";

import { mSource } from "gt-react-native";
import type { WorkspaceState } from "../../state/workspaceModel";

export type { WorkspaceConnectionStatusPresentation } from "@t2code/client-runtime/state/workspace";

export function workspaceConnectionStatusPresentation(
  state: WorkspaceState,
  resolve = mSource,
  syncingRows = false,
) {
  return Workspace.workspaceConnectionStatusPresentation(state, resolve, syncingRows);
}
