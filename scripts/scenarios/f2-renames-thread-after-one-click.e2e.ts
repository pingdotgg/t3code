import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "F2 renames a thread after one click on its sidebar row",
  WEB,
  async ({ t3, app, browser, screen }) => {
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
    const open = await t3.thread({ project, title: "Release notes", messages: ["first"] });
    await t3.thread({ project, title: "Login redirect", messages: ["first"] });
    await t3.open(open);

    await screen.getByRole("button", "Login redirect", { exact: false }).tap();
    await browser.locator('[data-testid="composer-editor"]:focus').waitFor();
    await browser.keyboard.press("F2");
    await app.screenshot("after-f2");

    await expect(screen.getByRole("textbox", "Thread title")).toBeFocused();
  },
);
