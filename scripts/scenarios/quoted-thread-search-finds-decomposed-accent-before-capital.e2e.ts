import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Quoted message search finds a word with a separate accent before a capital",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) => {
            const providers =
              event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : [];
            return providers.some(
              (provider) =>
                provider.instanceId === "devReplay" &&
                provider.models?.some((model) => model.slug === "multi-turn"),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
    );

    for (const [title, message] of [
      ["First notes", "Open CaféTools"],
      ["Second notes", "Open Cafe\u0301Tools"],
    ] as const) {
      const thread = await t3.thread({ project, title, messages: ["Start"] });
      await t3.open(thread);
      await screen.getByText("first fixture turn complete").waitFor();
      const composer = screen.getByRole("textbox");
      await composer.fill(message);
      await composer.press("Enter");
      await screen.getByText("second fixture turn complete").waitFor();
    }

    await screen.getByRole("combobox", "Search threads").fill('"open cafe"');
    const results = screen.getByRole("listbox", "Thread search results");
    await results.getByText("First notes", { exact: true }).waitFor();
    await app.screenshot("quoted-message-results-before-a-capital");
    await expect(results.getByText("Second notes", { exact: true })).toBeVisible();
  },
);
