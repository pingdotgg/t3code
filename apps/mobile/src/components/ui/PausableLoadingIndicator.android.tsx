import { LinearProgressIndicator, LoadingIndicator } from "@expo/ui/jetpack-compose";
import { use, type ComponentProps } from "react";

import { useAppActive } from "../../lib/appState";
import { PaneHiddenContext } from "./Pane";

// The native indicators stop for what a view can see for itself (detached, transparent, off
// screen, animations off). These add what it cannot: a covered pane and a paused activity.
// They are components so that only a control that is loading subscribes.
function usePaused() {
  const paneHidden = use(PaneHiddenContext);
  const appActive = useAppActive();
  return paneHidden || !appActive;
}

export function PausableLoadingIndicator(props: ComponentProps<typeof LoadingIndicator>) {
  return <LoadingIndicator {...props} paused={usePaused()} />;
}

export function PausableLinearProgressIndicator(
  props: ComponentProps<typeof LinearProgressIndicator>,
) {
  return <LinearProgressIndicator {...props} paused={usePaused()} />;
}
