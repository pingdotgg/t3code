import type { StaticScreenProps } from "@react-navigation/native";
import { AddProjectLocalFolderScreen, type WorkspaceFolderTarget } from "./AddProjectScreen";

type AddProjectLocalRouteParams = {
  readonly environmentId?: string | string[];
  readonly newProjectParent?: string | string[];
};

export function AddProjectLocalRoute({
  route,
}: StaticScreenProps<AddProjectLocalRouteParams | undefined>) {
  return <AddProjectLocalFolderScreen {...(route.params ?? {})} />;
}

export function ThreadWorkspaceFolderRoute({ route }: StaticScreenProps<WorkspaceFolderTarget>) {
  return <AddProjectLocalFolderScreen workspace={route.params} />;
}
