/**
 * context-agent's client definition: settings form, label, and glyph.
 * Browser- and React Native-safe.
 *
 * @module provider-context-agent/client
 */
import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { ContextAgentSettings } from "./settings.ts";

export const contextAgentClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("contextAgent"),
  label: "context-agent",
  featured: false,
  settingsSchema: ContextAgentSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#101010", dark: "#F5F5F5" },
    paths: [
      {
        d: "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2Zm4.5 13.5h-9v-2h9v2Zm0-5h-9v-2h9v2Z",
      },
    ],
  },
});
