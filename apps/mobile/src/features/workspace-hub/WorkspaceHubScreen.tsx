import { useGT } from "gt-react-native";
import { View } from "react-native";

import { EmptyState } from "../../components/ui/EmptyState";

/** Halo's Workspace tab on iPhone. */
export function WorkspaceHubScreen() {
  const gt = useGT();
  return (
    <View className="flex-1 justify-center">
      <EmptyState variant="plain" title={gt`Workspace`} detail="" />
    </View>
  );
}
