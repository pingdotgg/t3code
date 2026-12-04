import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { DoubaoSettings } from "./settings.ts";

// Doubao's speech-bubble mark: a rounded bubble with a spark, in Doubao blue.
const BUBBLE =
  "M12 2.4C6.36 2.4 2.4 6.03 2.4 10.86c0 2.72 1.4 5.13 3.62 6.7V21.6l3.53-2.03c.78.16 1.6.25 2.45.25 5.64 0 9.6-3.63 9.6-8.46S17.64 2.4 12 2.4Z";
const SPARK = "M12 6.1l1.28 3.02 3.02 1.28-3.02 1.28L12 14.7l-1.28-3.02L7.7 10.4l3.02-1.28L12 6.1Z";

export const doubaoClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("doubao"),
  label: "Doubao",
  featured: false,
  badgeLabel: "Beta",
  settingsSchema: DoubaoSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#2E6BFF", dark: "#5B8CFF" },
    paths: [{ d: BUBBLE }, { d: SPARK, fill: { light: "#FFFFFF", dark: "#0B1220" } }],
  },
});
