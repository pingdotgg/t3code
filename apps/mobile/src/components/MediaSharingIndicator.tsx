import { useGT } from "gt-react-native";
import { View } from "react-native";

import { cn } from "../lib/cn";
import { AppActivityIndicator } from "./ui/AppActivityIndicator";

/** Drawn over a picture whose long-press menu, closed by now, started the download for a share. */
export function MediaSharingIndicator(props: {
  readonly sharing: boolean;
  /** Covers a tile too small for the corner badge. */
  readonly compact?: boolean;
}) {
  const gt = useGT();
  if (!props.sharing) return null;
  return (
    <View
      pointerEvents="none"
      className={cn(
        "absolute items-center justify-center bg-black/60",
        props.compact ? "inset-0" : "right-2 top-2 size-9 rounded-full",
      )}
    >
      <AppActivityIndicator color="#ffffff" accessibilityLabel={gt`Opening share sheet…`} />
    </View>
  );
}
