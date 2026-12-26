import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Run on stops offering a machine that disconnects while the picker is open",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const repository = {
      ".git/config": '[remote "origin"]\n\turl = https://github.com/scenario/demo.git\n',
    };
    await t3.project("demo", repository);
    const second = makeState(SECOND_HOME);
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      await second.state.project("demo", repository);

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("dialog", { name: "Backend added" }).waitFor();

      await app.open("/");
      await screen.getByRole("textbox").fill("Plan the next change");
      // Both machines are named Scenario, so rows are told apart by environment ID.
      const row = async (origin: string) => {
        const { environmentId } = await runPromise(
          HttpClient.get(`${origin}/.well-known/t3/environment`).pipe(
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: Schema.String })),
            ),
            Effect.provide(FetchHttpClient.layer),
          ),
        );
        return browser.locator(`[role="option"][data-pin-item-id="${environmentId}"]`);
      };
      const first = await row(app.baseUrl ?? "");
      const stopped = await row(host);
      const runOn = screen.getByRole("combobox", "Run on");
      await runOn.tap();
      await first.tap();
      await expect(runOn).toHaveAttribute("aria-expanded", "false");
      await runOn.tap();
      await expect(first).toHaveAttribute("aria-selected", "true");
      await expect(stopped).toBeEnabled();
      await app.screenshot("run-on-while-connected");

      await server.stop();

      await expect(stopped).toBeDisabled({ timeout: 20_000 });
      await expect(first).toBeEnabled();
      await app.screenshot("run-on-after-the-machine-stopped");
    } finally {
      await server.stop();
    }
  },
);
