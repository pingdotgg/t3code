import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { WorkBuddySettings } from "./settings.ts";

export const workBuddyClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("workbuddy"),
  label: "WorkBuddy",
  acpRegistryAgentIds: ["codebuddy-code"],
  settingsSchema: WorkBuddySettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#00B578", dark: "#00C88C" },
    paths: [
      {
        d: "M12 2L20.66 7V17L12 22L3.34 17V7L12 2ZM12 5.2L6.1 8.6V15.4L12 18.8L17.9 15.4V8.6L12 5.2Z",
        fillRule: "evenodd",
      },
      {
        d: "M12 8.2C14.1 8.2 15.8 9.9 15.8 12C15.8 14.1 14.1 15.8 12 15.8C9.9 15.8 8.2 14.1 8.2 12C8.2 9.9 9.9 8.2 12 8.2Z",
      },
    ],
  },
});
