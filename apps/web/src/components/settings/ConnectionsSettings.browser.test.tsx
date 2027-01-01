import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { installFakeEnvironment } from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";
import { stubGlobal } from "../../../test/render";

it("shows why the app's own environment does not answer in the list of a narrow window", async () => {
  using _environment = installFakeEnvironment([]);
  // Nothing listens on port 1, so the app's real connection driver fails at once.
  using _socket = stubGlobal(
    "WebSocket",
    class extends WebSocket {
      constructor() {
        super("ws://127.0.0.1:1");
      }
    },
  );
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(600, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await using _app = await openApp("/settings/connections");

  await page.getByRole("button", { name: "Details" }).click();
  await expect
    .element(page.getByText("Render scenarios could not establish a WebSocket connection."))
    .toBeVisible();
});
