import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "A message sent after changing permissions mid-turn reaches the thread",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    // The showcase recording streams for several seconds, long enough to send into its turn.
    const thread = await t3.thread({
      project,
      title: "Long work",
      messages: ["Show me around"],
      model: "showcase",
    });
    await t3.open(thread);

    const composer = screen.getByRole("textbox");
    await composer.tap();
    await composer.pressSequentially("Show me again");
    await composer.press("Enter");
    await expect(screen.getByRole("button", "Stop generation")).toBeVisible();

    // The model picker holds the permission control while the thread is in its default mode.
    await screen.getByRole("button", /showcase/i).tap();
    await screen.getByRole("button", "Permissions: Full access").tap();
    await screen.getByRole("menuitemradio", "Supervised").tap();
    await composer.press("Escape");
    await composer.tap();
    await composer.pressSequentially("Then say hi");
    // Still mid-turn: the send button offers to steer.
    await screen.getByRole("button", "Steer message").waitFor();
    await composer.press("Enter");

    const { cli } = makeState(T3_HOME);
    const savedThread = () =>
      runPromise(cli(["thread", "show", thread.threadId, "--json"])).then(({ stdout }) => stdout);
    await app.screenshot("follow-up-sent");
    await expect.poll(savedThread, { timeout: 15_000 }).toContain("Then say hi");
  },
);
