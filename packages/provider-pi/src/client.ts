import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { CodeySettings, PiSettings } from "./settings.ts";

export const piClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("pi"),
  label: "Pi",
  acpRegistryAgentIds: ["pi-acp"],
  settingsSchema: PiSettings,
  icon: {
    viewBox: "165.29 165.29 469.43 469.43",
    fill: { light: "#0F0F0F", dark: "#F5F5F5" },
    paths: [
      {
        d: "M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z",
        fillRule: "evenodd",
      },
      { d: "M517.36 400H634.72V634.72H517.36Z" },
    ],
  },
});

export const codeyClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("codey"),
  label: "Codey",
  settingsSchema: CodeySettings,
  // Upstream codey-mark.svg as filled outlines for the shared web and native renderer.
  icon: {
    viewBox: "0 0 256 256",
    fill: { light: "#465266", dark: "#465266" },
    paths: [
      {
        d: "M62 6H194A56 56 0 0 1 250 62V194A56 56 0 0 1 194 250H62A56 56 0 0 1 6 194V62A56 56 0 0 1 62 6Z",
      },
      {
        d: "M62 8H194A54 54 0 0 1 248 62V194A54 54 0 0 1 194 248H62A54 54 0 0 1 8 194V62A54 54 0 0 1 62 8Z",
        fill: { light: "#151B24", dark: "#151B24" },
      },
      {
        d: "M159.598 71.263A66 66 0 1 0 159.598 184.737A9 9 0 0 0 150.402 169.263A48 48 0 1 1 150.402 86.737A9 9 0 0 0 159.598 71.263Z",
        fill: { light: "#F2F5F8", dark: "#F2F5F8" },
      },
      {
        d: "M159.395 98.432 187.395 121.432A8.5 8.5 0 0 1 187.395 134.568L159.395 157.568A8.5 8.5 0 0 1 148.605 144.432L168.609 128 148.605 111.568A8.5 8.5 0 0 1 159.395 98.432Z",
        fill: { light: "#FFB865", dark: "#FFB865" },
      },
    ],
  },
});
