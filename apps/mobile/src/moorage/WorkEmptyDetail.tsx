/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { View } from "react-native";

import { EmptyState } from "../components/ui/EmptyState";
import { ScreenContent } from "../components/ui/ScreenContent";

/** Beside the Work list on a tablet, while no item is open. */
export function WorkEmptyDetail() {
  return (
    <ScreenContent surface="screen">
      <View className="flex-1 items-center justify-center bg-screen px-10">
        <EmptyState
          title="Select an item"
          detail="Choose an item from the sidebar to read it."
          variant="plain"
        />
      </View>
    </ScreenContent>
  );
}
