import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { EmpryoSettings } from "./settings.ts";

export const empryoClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("empryo"),
  label: "Empryo",
  featured: false,
  badgeLabel: "Early Access",
  settingsSchema: EmpryoSettings,
  icon: {
    viewBox: "0 0 160 160",
    fill: { light: "#0F0F0F", dark: "#F5F5F5" },
    paths: [
      {
        d: "M37.51 37.19L29.51 27.19A4.5 4.5 0 0 0 22.49 32.81L30.49 42.81A4.5 4.5 0 0 0 37.51 37.19ZM83.38 25.01L86.38 12.01A4.5 4.5 0 0 0 77.62 9.99L74.62 22.99A4.5 4.5 0 0 0 83.38 25.01ZM130.94 55.4L144.94 52.4A4.5 4.5 0 0 0 143.06 43.6L129.06 46.6A4.5 4.5 0 0 0 130.94 55.4ZM116.43 115.74L126.43 128.74A4.5 4.5 0 0 0 133.57 123.26L123.57 110.26A4.5 4.5 0 0 0 116.43 115.74ZM53.03 124.88L45.03 139.88A4.5 4.5 0 0 0 52.97 144.12L60.97 129.12A4.5 4.5 0 0 0 53.03 124.88ZM24.88 71.59L9.88 68.59A4.5 4.5 0 0 0 8.12 77.41L23.12 80.41A4.5 4.5 0 0 0 24.88 71.59Z",
      },
      {
        d: "M37 38C50 18 86 15 110 29C135 33 144 63 136 88C137 114 111 136 82 132C55 142 29 119 27 97C14 77 20 49 37 38ZM44 43C30 53 26 75 36 93C38 112 61 132 83 122C107 126 128 107 127 86C134 64 125 40 105 38C85 26 56 29 44 43Z",
        fillRule: "evenodd",
      },
      {
        d: "M124 66A25 25 0 1 1 74 66A25 25 0 1 1 124 66ZM109 66A10 10 0 1 0 89 66A10 10 0 1 0 109 66Z",
        fillRule: "evenodd",
      },
    ],
  },
});
