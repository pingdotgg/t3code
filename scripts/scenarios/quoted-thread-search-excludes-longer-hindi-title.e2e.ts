import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { L3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./l3.ts";

test(
  "Quoted thread search excludes title words with a following Hindi vowel sign",
  WEB,
  async ({ l3, app, screen }) => {
    const project = await l3.project("demo");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(L3_HOME, app.baseUrl);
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

    const longer = "Open किताबें";
    await l3.thread({ project, title: longer, messages: ["Start"] });
    const thread = await l3.thread({ project, title: "Open किताब", messages: ["Start"] });
    await l3.open(thread);

    await screen.getByRole("combobox", "Search threads").fill('"open किताब"');
    const results = screen.getByRole("listbox", "Thread search results");
    await results.getByText("Open किताब", { exact: true }).waitFor();
    await app.screenshot("quoted-hindi-title-results");
    await expect(results.getByText(longer, { exact: true })).toHaveCount(0);
  },
);
