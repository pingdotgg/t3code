import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test("Send now runs a held command after an agent's turn", WEB, async ({ t3, app, screen }) => {
  const project = await t3.project("demo");
  // The showcase recording streams for several seconds, long enough to act during its turn.
  const thread = await t3.thread({
    project,
    title: "Long work",
    messages: ["Show me around"],
    model: "showcase",
  });
  await t3.open(thread);

  const composer = screen.getByRole("textbox");
  const stop = screen.getByRole("button", "Stop generation");
  const queued = screen.getByRole("button", "Edit queued message");
  await composer.tap();
  await composer.pressSequentially("Show me again");
  await composer.press("Enter");
  await stop.waitFor();
  // The trailing space closes the slash menu so Enter sends instead of picking a command.
  await composer.pressSequentially("/compact ");
  await composer.press("Enter");
  await queued.waitFor();

  // Stop holds the queue. A send from the CLI counts as an agent's, so it keeps the hold.
  await stop.tap();
  await screen.getByRole("button", "Resume thread").waitFor();
  await runPromise(makeState(T3_HOME).cli(["thread", "send", thread.threadId, "Agent work"]));
  await stop.waitFor();
  await screen.getByRole("button", "Send now").tap();
  await app.screenshot("send-now-pressed");

  await stop.waitFor({ state: "hidden", timeout: 60_000 });
  // Captured on both sides: without the fix the command is still queued after this wait.
  await queued.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => undefined);
  await app.screenshot("after-the-turn");
  await expect(queued).toBeHidden();
});
