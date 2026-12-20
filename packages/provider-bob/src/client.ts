/**
 * IBM Bob's client definition: settings form, label, and glyph.
 * Browser- and React Native-safe.
 *
 * @module provider-bob/client
 */
import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { BobSettings } from "./settings.ts";

// Bob's mark from https://bob.ibm.com/icon.svg: a hard hat over a face.
const HARD_HAT =
  "M29.718 15.25a13.67 13.67 0 0 0-9.991-12.476A1.747 1.747 0 0 0 18 1.25h-4c-.887 0-1.615.667-1.727 1.524A13.67 13.67 0 0 0 2.282 15.25H0v1.5h32v-1.5h-2.282zM12.25 4.337V13h1.5V3a.25.25 0 0 1 .25-.25h4a.25.25 0 0 1 .25.25v10h1.5V4.337a12.183 12.183 0 0 1 8.468 10.913H3.782A12.183 12.183 0 0 1 12.25 4.337z";
const HEAD =
  "M24 30.75H8a4.756 4.756 0 0 1-4.69-4H3c-.965 0-1.75-.785-1.75-1.75v-6h1.5v6c0 .138.112.25.25.25h1.75V26A3.254 3.254 0 0 0 8 29.25h16A3.254 3.254 0 0 0 27.25 26v-.75H29a.25.25 0 0 0 .25-.25v-6h1.5v6c0 .965-.785 1.75-1.75 1.75h-.31a4.756 4.756 0 0 1-4.69 4z";
const LEFT_EYE = "M8 21a2 2 0 1 0 4 0a2 2 0 1 0-4 0z";
const RIGHT_EYE = "M20 21a2 2 0 1 0 4 0a2 2 0 1 0-4 0z";
const SMILE =
  "M16 27.75a5.695 5.695 0 0 1-3.451-1.15.75.75 0 0 1 .903-1.199c1.476 1.111 3.617 1.111 5.099 0a.75.75 0 1 1 .901 1.199 5.696 5.696 0 0 1-3.45 1.15z";

export const bobClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("bob"),
  label: "IBM Bob",
  settingsSchema: BobSettings,
  environmentFields: [
    {
      name: "BOB_API_KEY",
      label: "Bob API key",
      description: "Optional. Signs in without a browser, for servers and shared machines.",
      placeholder: "Paste API key",
      sensitive: true,
    },
    {
      name: "BOB_GATEWAY_URL",
      label: "Bob gateway URL",
      description: "Optional. Uses your on-premises Bob gateway.",
      placeholder: "https://bob.example.com",
      sensitive: false,
    },
  ],
  icon: {
    viewBox: "0 0 32 32",
    fill: { light: "#001D6C", dark: "#F4F4F4" },
    paths: [
      {
        d: HARD_HAT,
        gradient: {
          x1: 0,
          y1: 32,
          x2: 32,
          y2: 0,
          stops: [
            { offset: 0.1, color: "#A16EFB" },
            { offset: 0.9, color: "#0E61FA" },
          ],
        },
      },
      { d: `${HEAD}${LEFT_EYE}${RIGHT_EYE}${SMILE}` },
    ],
  },
});
