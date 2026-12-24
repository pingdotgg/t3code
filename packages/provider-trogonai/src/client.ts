/**
 * TrogonAI's client definition: settings form, label, and glyph.
 * Browser- and React Native-safe.
 *
 * @module provider-trogonai/client
 */
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { TrogonAiSettings } from "./settings.ts";

const TILE =
  "M260 0H940A260 260 0 0 1 1200 260V940A260 260 0 0 1 940 1200H260A260 260 0 0 1 0 940V260A260 260 0 0 1 260 0Z";
const LETTER_T = "M300 300H900V440H670V900H530V440H300Z";

export const trogonAiClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("trogonai"),
  label: "TrogonAI",
  featured: false,
  badgeLabel: "Early Access",
  settingsSchema: TrogonAiSettings,
  environmentFields: [
    {
      name: "AI_GATEWAY_API_KEY",
      label: "AI Gateway API key",
      description: "Optional. Signs in without `trogonai-agent login`.",
      placeholder: "Paste API key",
      sensitive: true,
    },
  ],
  icon: {
    viewBox: "0 0 1200 1200",
    fill: { light: "#1E3A45", dark: "#1E3A45" },
    paths: [
      // The letter is a hole in the tile, so a monochrome icon still shows it.
      { d: `${TILE}${LETTER_T}`, fillRule: "evenodd" },
      { d: LETTER_T, fill: { light: "#FFFFFF", dark: "#FFFFFF" } },
    ],
  },
});
