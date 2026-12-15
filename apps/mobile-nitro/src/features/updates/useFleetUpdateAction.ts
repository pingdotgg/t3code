import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { useTheme } from "../../ui/theme.ts";
import { useFleetUpdateIndicator } from "./fleetUpdateStore.ts";

export function useFleetUpdateAction() {
  const m = useMessages();
  const theme = useTheme();
  const indicator = useFleetUpdateIndicator();
  const action = { id: "fleet-update", systemImage: "arrow.up.circle" };
  switch (indicator) {
    case "available":
      return {
        ...action,
        title: m(msg("Fleet updates available")),
        tintColor: theme.appearance === "dark" ? "#34d399" : "#047857",
      };
    case "running":
      return { ...action, title: m(msg("Updating fleet")), tintColor: theme.primaryText };
    case "failed":
      return { ...action, title: m(msg("Fleet update failed")), tintColor: theme.danger };
    case "idle":
      return { ...action, title: m(msg("Update fleet")) };
  }
}
