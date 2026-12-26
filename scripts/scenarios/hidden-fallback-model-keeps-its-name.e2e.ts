import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Settings names the saved fallback model after it is hidden",
  WEB,
  async ({ t3, app, screen, browser }) => {
    // A finished turn means the replay provider lists its real models.
    const project = await t3.project("demo");
    await t3.thread({ project, title: "Warm up", messages: ["Start"] });
    const savedFallback = () =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl);
          const settings = yield* client["server.getSettings"]({});
          return settings.fallbackModelSelection?.model ?? null;
        }).pipe(Effect.scoped),
      );
    const fallback = screen.getByRole("button", "Fallback model", { exact: true });

    await t3.open("/settings/threads");
    await fallback.tap();
    await browser.keyboard.type("Multi turn");
    await screen.getByRole("option", /Multi turn/).tap();
    await fallback.getByText("Multi turn").waitFor();
    await app.screenshot("before-hiding");

    await t3.open("/settings/providers?instanceId=devReplay");
    const shown = screen.getByRole("switch", "Show Multi turn in the model picker");
    await shown.tap();
    await expect(shown).not.toBeChecked();

    await t3.open("/settings/threads");
    await fallback.waitFor();
    await app.screenshot("after-hiding");
    expect(await savedFallback()).toBe("multi-turn");
    await expect(fallback).toHaveText("Multi turn");
  },
);
