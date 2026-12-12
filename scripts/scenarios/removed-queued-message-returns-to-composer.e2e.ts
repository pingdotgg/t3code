import { CommandId, MessageId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Removing a queued message restores it beside the existing composer draft",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const threadId = ThreadId.make("scenario:remove-queued-message");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
        const projectId = projects.find((entry) => entry.workspaceRoot === project)?.id;
        if (!projectId) throw new Error("Scenario project is missing.");
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.create",
          commandId: CommandId.make("scenario:remove-queue:create"),
          threadId,
          projectId,
          title: "Waiting work",
          createdBy: "user",
          creationSource: "web",
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "approval" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* client["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("scenario:remove-queue:start"),
          threadId,
          messageId: MessageId.make("scenario:remove-queue:prompt"),
          createdBy: "user",
          creationSource: "web",
          text: "Change the file",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* client["orchestration.dispatchCommand"]({
          type: "message.dispatch",
          commandId: CommandId.make("scenario:remove-queue:queue"),
          threadId,
          messageId: MessageId.make("scenario:remove-queue:queued"),
          createdBy: "user",
          creationSource: "web",
          text: "Restore this queued text",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          explicitQueue: true,
        });
      }).pipe(Effect.scoped),
    );

    await t3.open({ threadId });
    await screen.getByText("Waiting for approval", { exact: true }).waitFor();
    const composer = screen.getByRole("textbox");
    const remove = screen.getByRole("button", "Remove queued message");
    await expect(remove).toBeEnabled();

    await composer.fill("Existing draft");
    await remove.tap();
    await expect(remove).not.toBeVisible();
    await app.screenshot("composer-after-removing-queued-message");
    await expect(composer).toContainText("Existing draft");
    await expect(composer).toContainText("Restore this queued text");
  },
);
