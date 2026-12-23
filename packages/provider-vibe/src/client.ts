import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { VibeSettings } from "./settings.ts";

export const vibeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("vibe"),
  label: "Vibe",
  featured: false,
  modelFamilies: ["Mistral ", "Devstral"],
  acpRegistryAgentIds: ["mistral-vibe"],
  settingsSchema: VibeSettings,
  badgeLabel: "Early Access",
  environmentFields: [
    {
      name: "MISTRAL_API_KEY",
      label: "Mistral API key",
      description:
        "Optional. La Plateforme API key used by vibe-app-server instead of an interactive login.",
      placeholder: "Paste API key",
      sensitive: true,
    },
  ],
  icon: {
    viewBox: "0 0 32 32",
    fill: { light: "#FA500F", dark: "#FA500F" },
    paths: [
      {
        d: "M6 6h4v4h4v4h4v-4h4V6h4v16h4v4H18v-4h4v-4h-4v4h-4v-4h-4v4h4v4H2v-4h4V6Z",
      },
    ],
  },
});
