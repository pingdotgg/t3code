import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Thread actions keep focus when the find shortcut is pressed",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const workspaceRoot = await t3.project("keyboard");
    const title = "Shortcut check";
    const threadId = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl);
        const item = yield* client["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
        if (item._tag !== "Some" || item.value.kind !== "snapshot") throw new Error("No snapshot");
        const project = item.value.snapshot.projects.find(
          (entry) => entry.workspaceRoot === workspaceRoot,
        );
        if (!project) throw new Error("The scenario project is missing");
        const random = yield* SecureRandom.SecureRandom;
        const threadId = ThreadId.make(yield* random.uuidV4());
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.create",
          commandId: CommandId.make(yield* random.uuidV4()),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: project.id,
          title,
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "multi-turn" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
        });
        return threadId;
      }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
    );

    await t3.open({ threadId });

    await screen.getByRole("button", `Thread actions for ${title}`).tap();
    const menuItem = screen.getByRole("menuitem", "Find in thread", { exact: true });
    const find = screen.getByRole("searchbox", "Find in thread", { exact: true });
    await menuItem.waitFor();

    await browser.keyboard.press("ControlOrMeta+f");
    await app.screenshot("find-key-with-thread-actions-open");
    await expect(find).toHaveCount(0);
    await expect(menuItem).toBeVisible();

    await browser.keyboard.press("Escape");
    await menuItem.waitFor({ state: "hidden" });
    await browser.keyboard.press("ControlOrMeta+f");
    await expect(find).toBeFocused();
  },
);
