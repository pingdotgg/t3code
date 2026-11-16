import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T2_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t2.ts";

test(
  "An escaped paragraph break does not qualify a live file link",
  WEB,
  async ({ t2, app, screen }) => {
    const project = await t2.project("file links", {
      "old/a.ts": "export const old = 1;\n",
      "new/a.ts": "export const current = 2;\n",
    });
    // t2.thread starts a replay turn, so wait for its model to be available.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T2_HOME, app.baseUrl!);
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
    const thread = await t2.thread({
      project,
      title: "Module entry points",
      messages: ["Example [unfinished label\\\n\n](./old/a.ts)\n\nOpen [a.ts](./new/a.ts)."],
    });
    await t2.open(thread);
    await screen.getByRole("button", /^Agent Example/).tap();
    const link = screen.getByRole("link", /^a\.ts/);
    await link.waitFor();
    await app.screenshot("file-link-after-escaped-paragraph-break");
    await expect.poll(() => link.textContent()).toBe("a.ts");
  },
);
