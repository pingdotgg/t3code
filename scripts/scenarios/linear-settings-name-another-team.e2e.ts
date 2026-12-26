// oxlint-disable-next-line effecttsgo/node-builtin-import -- a fake Linear API for the server to call
import * as NodeHttp from "node:http";

import { expect } from "e2e";

import { SCENARIO_LINEAR_PORT } from "./start-app.ts";
import { test, WEB } from "./t3.ts";

// Connecting reads only the viewer, the workspace and its teams.
const VIEWER = {
  data: {
    viewer: {
      id: "user-1",
      name: "Scenario User",
      displayName: "scenario",
      email: "user@example.com",
      avatarUrl: null,
    },
    organization: { urlKey: "acme" },
    teams: {
      nodes: [
        { id: "team-eng", key: "ENG", name: "Engineering" },
        { id: "team-ops", key: "OPS", name: "Operations" },
      ],
    },
  },
};

test(
  "Linear settings say agents can file new issues in another bound team",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const linear = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(VIEWER));
    });
    await new Promise<void>((resolve) => linear.listen(SCENARIO_LINEAR_PORT, "127.0.0.1", resolve));
    try {
      await t3.project("demo");
      await t3.open("/settings/source-control");

      await screen.getByRole("button", "Linear", { exact: true }).tap();
      const dialog = screen.getByRole("dialog", "Connect Linear", { exact: true });
      await browser.locator('[role=dialog] input[id$="-token"]').fill("lin_api_scenario");
      await browser.keyboard.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await screen.getByRole("button", "Open Linear", { exact: true }).tap();
      await expect(
        screen.getByText("Pick the Linear teams each project shows issues from", { exact: false }),
      ).toBeVisible();
      await app.screenshot("linear-projects");

      await expect(
        screen.getByText("agents file new issues in the first one unless asked for another", {
          exact: false,
        }),
      ).toBeVisible();
    } finally {
      await new Promise((resolve) => linear.close(resolve));
    }
  },
);
