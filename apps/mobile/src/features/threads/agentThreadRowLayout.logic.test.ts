import { expect, it } from "vite-plus/test";

import { newestAgentThreadRowLayout } from "./agentThreadRowLayout.logic";

const config = (setAt: string) => ({
  settings: { defaultSidebarRowLayout: { top: [setAt] }, defaultSidebarRowLayoutSetAt: setAt },
});

it("takes the newest agent set across environments, and none older than a local edit", () => {
  const configs = ["2026-11-27", "2026-11-29", "2026-11-28"].map(config);
  expect(newestAgentThreadRowLayout(configs, undefined)).toEqual({
    layout: { top: ["2026-11-29"] },
    setAt: "2026-11-29",
  });
  expect(newestAgentThreadRowLayout(configs, "2026-11-29")).toBeNull();
  expect(newestAgentThreadRowLayout([config("")], undefined)).toBeNull();
});
