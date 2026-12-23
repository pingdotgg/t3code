/// <reference lib="dom" />
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A settled thread group's menu does not offer Snooze group",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const open = await t3.thread({ project, title: "Open thread", messages: ["Start"] });
    const settled = [
      await t3.thread({ project, title: "Review one", messages: ["Start"] }),
      await t3.thread({ project, title: "Review two", messages: ["Start"] }),
    ];
    await runPromise(
      rpcClient(T3_HOME, app.baseUrl ?? "").pipe(
        Effect.flatMap((client) =>
          Effect.gen(function* () {
            yield* client["server.updateSettings"]({ patch: { threadGroupsEnabled: true } });
            for (const thread of settled) {
              const threadId = ThreadId.make(thread.threadId);
              yield* client["orchestration.dispatchCommand"]({
                type: "thread.group.set",
                commandId: CommandId.make(`scenario:group:${threadId}`),
                threadId,
                group: { id: "reviewer", name: "reviewer" },
              });
              yield* client["orchestration.dispatchCommand"]({
                type: "thread.settle",
                commandId: CommandId.make(`scenario:settle:${threadId}`),
                threadId,
              });
            }
          }),
        ),
        Effect.scoped,
      ),
    );

    await browser.addInitScript(() => {
      localStorage.setItem("t3code:sidebar:settled-expanded", "true");
    });
    await t3.open(open);
    await browser.locator('[data-sidebar-row="group:settled:reviewer"]').hover();
    await browser.locator('[data-sidebar-action-for="group:settled:reviewer"]').tap();
    await screen.getByText("Reopen group", { exact: true }).waitFor();
    await app.screenshot("settled-group-menu");
    await expect(screen.getByText("Snooze group", { exact: true })).toHaveCount(0);
  },
);
