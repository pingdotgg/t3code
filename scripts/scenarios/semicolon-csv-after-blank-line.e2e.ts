import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Semicolon CSV uses the first nonblank line as the header",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("Inventory", {
      "inventory.csv": "\r\nItem;Quantity\r\nWashers;12\r\nBolts;30\r\nNuts;8\r\n",
    });
    // A cold server can advertise only the Replay provider's default model at first.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl!);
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
    const thread = await t3.thread({
      project,
      title: "Check inventory",
      messages: ["Open [inventory.csv](./inventory.csv)."],
    });
    await t3.open(thread);
    await screen.getByRole("button", /^Agent Open/).tap();
    await screen.getByRole("link", "inventory.csv", { exact: true }).tap();

    const summary = screen.getByText(/\d+ rows · \d+ columns/);
    await summary.waitFor();
    await app.screenshot("inventory-table");
    await expect(summary).toHaveText(/^3 rows · 2 columns/);
    await expect(screen.getByRole("columnheader", "Item", { exact: true })).toBeVisible();
    await expect(screen.getByRole("columnheader", "Quantity", { exact: true })).toBeVisible();
  },
);
