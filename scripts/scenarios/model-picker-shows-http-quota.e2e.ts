// oxlint-disable-next-line effecttsgo/node-builtin-import -- Local quota endpoint for the real server's HTTP client.
import * as NodeHttp from "node:http";
import { UsageLimitSourceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "The model picker shows the selected provider's HTTP daily quota",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const service = NodeHttp.createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          version: 1,
          accounts: [
            {
              id: "daily-account",
              label: "Daily account",
              providerInstanceId: "devReplay",
              windows: [
                {
                  id: "daily",
                  kind: "other",
                  label: "Daily",
                  labels: { "zh-CN": "日额度" },
                  usedPercent: 68.3,
                },
              ],
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const address = service.address();
    if (address === null || typeof address === "string") throw new Error("Missing fixture port");
    const sourceId = UsageLimitSourceId.make("scenario-quota");
    try {
      await runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
            yield* client["server.updateSettings"]({
              patch: {
                usageLimitSources: {
                  [sourceId]: {
                    kind: "http",
                    url: `http://127.0.0.1:${address.port}/usage`,
                    managementKey: "",
                    enabled: true,
                  },
                },
              },
            });
            yield* client["server.refreshProviders"]({ limitsOnly: true });
          }),
        ),
      );
      const project = await t3.project("quota");
      const thread = await t3.thread({ project, title: "HTTP quota", messages: ["hello"] });
      await t3.open(thread);
      await browser.locator("[data-chat-provider-model-picker]").click();
      await browser.locator("[data-model-picker-content]").waitFor();
      await app.screenshot("http-quota-in-model-picker");
      await expect(screen.getByRole("button", /Replay \(dev\).*(Daily|日额度).*32%/)).toBeVisible();
    } finally {
      service.closeAllConnections();
      service.close();
      await runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
            yield* client["server.updateSettings"]({
              patch: { usageLimitSources: { [sourceId]: null } },
            });
          }),
        ),
      );
    }
  },
);
