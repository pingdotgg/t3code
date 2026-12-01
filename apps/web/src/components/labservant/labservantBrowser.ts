import type { LabServantBrowser } from "@t3tools/contracts";

export const LABSERVANT_BROWSER_NAMES = {
  chrome: "Chrome",
  safari: "Safari",
  firefox: "Firefox",
  arc: "Arc",
  edge: "Edge",
  brave: "Brave",
} as const satisfies Record<Exclude<LabServantBrowser, "default">, string>;
