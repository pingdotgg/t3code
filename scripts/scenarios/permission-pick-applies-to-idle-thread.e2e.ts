import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Picking Supervised on an idle Full access thread changes the thread's mode",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Mode work", messages: ["first"] });
    await t3.open(thread);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();

    // The permissions control sits in the model picker's footer.
    await screen.getByRole("button", "Multi turn").tap();
    await screen.getByRole("button", "Permissions: Full access").tap();
    await screen.getByRole("menuitemradio", "Supervised").tap();
    await expect(screen.getByRole("button", "Permissions: Supervised").first()).toBeVisible();
    await t3.open(thread);
    await expect(screen.getByText("Supervised").first()).toBeVisible();
    await app.screenshot("after-reload");

    const { cli } = makeState(T3_HOME);
    const shown = await runPromise(
      cli(["thread", "show", "--messages", "0", "--json", thread.threadId]),
    );
    expect(/"runtimeMode":\s*"([^"]+)"/.exec(shown.stdout)?.[1]).toBe("approval-required");
  },
);
