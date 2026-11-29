import { ProviderDriverKind, ProviderInstanceId, WS_METHODS } from "@t3tools/contracts";
import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const model = "synthetic-unlisted-codey-gateway-model";

test("Codey usage is visible even without a model price", WEB, async ({ t3, app, screen }) => {
  const timestamp = DateTime.formatIso(await runPromise(DateTime.now));
  const entries = [
    { type: "session", id: "codey-usage", timestamp, version: 3 },
    {
      type: "message",
      id: "codey-call",
      parentId: null,
      timestamp,
      message: {
        role: "assistant",
        provider: "litellm",
        model,
        usage: { input: 120, output: 30, cacheRead: 200, cacheWrite: 0, cost: { total: 0 } },
      },
    },
  ];
  const project = await t3.project("Codey usage fixture", {
    "history/codey.jsonl": entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  });
  const instanceId = ProviderInstanceId.make("usage-codey-fixture");
  const setInstance = (operation: "upsert" | "remove") =>
    runPromise(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: {},
          providerInstanceMutation:
            operation === "remove"
              ? { operation, instanceId }
              : {
                  operation,
                  instanceId,
                  instance: {
                    driver: ProviderDriverKind.make("codey"),
                    enabled: false,
                    config: { sessionDir: path.join(project, "history") },
                  },
                },
        });
      }).pipe(Effect.scoped),
    );
  await setInstance("upsert");
  try {
    await t3.open("/usage");
    await screen.getByRole("group", "Usage metric").getByRole("button", "Cost").tap();
    const row = screen.getByRole("row").filter({ hasText: `litellm/${model}` });
    await expect(row.getByText("Unpriced", { exact: true })).toBeVisible();
    await expect(row.getByText("350", { exact: true })).toBeVisible();
    await app.screenshot("codey-unpriced-usage");
  } finally {
    await setInstance("remove");
  }
});
