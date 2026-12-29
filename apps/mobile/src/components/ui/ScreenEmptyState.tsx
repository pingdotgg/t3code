import type { ComponentProps } from "react";

import { EmptyState } from "./EmptyState";
import { ScreenScrollView } from "./ScreenScrollView";

/** An empty state that is the whole screen. The scroll view keeps it clear of a translucent header. */
export function ScreenEmptyState(props: Omit<ComponentProps<typeof EmptyState>, "variant">) {
  return (
    <ScreenScrollView contentInsetAdjustmentBehavior="automatic">
      <EmptyState variant="plain" {...props} />
    </ScreenScrollView>
  );
}
