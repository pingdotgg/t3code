/// <reference lib="dom" />
// @effect-diagnostics-next-line nodeBuiltinImport:off -- The scenario temporarily overrides its isolated server settings.
import * as NodeFSP from "node:fs/promises";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

declare global {
  interface Window {
    queueCancelRejected: Promise<void>;
  }
}

test(
  "A failed queue removal does not leave the same prompt both stashed and queued",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const settingsPath = `${T3_HOME}/userdata/settings.json`;
    const original = await NodeFSP.readFile(settingsPath, "utf8");
    try {
      await NodeFSP.writeFile(
        settingsPath,
        JSON.stringify({
          ...JSON.parse(original),
          defaultRuntimeMode: "approval-required",
        }),
      );
      const project = await t3.project("demo");
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl!);
          yield* client["server.updateSettings"]({
            patch: { defaultRuntimeMode: "approval-required" },
          });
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
                  provider.models?.some((model) => model.slug === "approval"),
              );
            }),
            Stream.runHead,
          );
        }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
      );
      const thread = await t3.thread({
        project,
        title: "Waiting work",
        messages: ["Change the file"],
        model: "approval",
      });
      const { cli } = makeState(T3_HOME);
      await runPromise(cli(["thread", "send", thread.threadId, "Original queued prompt"]));
      await browser.addInitScript(() => {
        const rejected = Promise.withResolvers<void>();
        window.queueCancelRejected = rejected.promise;
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          const request: {
            _tag: string;
            id: string;
            tag: string;
            payload?: { type: string; commandId: string };
          } | null = typeof data === "string" ? JSON.parse(data) : null;
          if (
            request?._tag !== "Request" ||
            request.tag !== "orchestration.dispatchCommand" ||
            request.payload?.type !== "queued-run.cancel"
          ) {
            return send.call(this, data);
          }
          const { commandId } = request.payload;
          queueMicrotask(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  _tag: "Exit",
                  requestId: request.id,
                  exit: {
                    _tag: "Failure",
                    cause: [
                      {
                        _tag: "Fail",
                        error: {
                          _tag: "OrchestrationV2DispatchCommandError",
                          commandId,
                          commandType: "queued-run.cancel",
                          message: "Could not cancel the queued prompt.",
                        },
                      },
                    ],
                  },
                }),
              }),
            );
            rejected.resolve();
          });
        };
      });

      await t3.open(thread);
      const edit = screen.getByRole("button", "Edit queued message");
      await expect(edit).toBeEnabled({ timeout: 60_000 });
      await edit.tap();
      const composer = screen.getByRole("textbox");
      await composer.press("End");
      await composer.pressSequentially(" with edits");
      await composer.press("ControlOrMeta+s");
      await browser.evaluate(async () => {
        await window.queueCancelRejected;
        return null;
      });
      await browser.locator('[data-chat-composer-form="true"]:not([inert] *)').waitFor();
      const stash = screen.getByRole("button", /^Stashed prompts: 1\./);
      if (await stash.count()) await stash.tap();
      await app.screenshot("queued-edit-after-cancel-failed");

      const hasStashedEdit =
        (await screen
          .getByRole("button", /Restore stashed prompt: Original queued prompt with edits/)
          .count()) > 0;
      const hasQueuedOriginal =
        (await screen.getByText("Original queued prompt", { exact: true }).count()) > 0;
      expect(hasStashedEdit && hasQueuedOriginal).toBe(false);
      expect(await stash.count()).toBe(0);
      expect(hasQueuedOriginal).toBe(true);
      await expect(composer).toContainText("Original queued prompt with edits");
    } finally {
      await NodeFSP.writeFile(settingsPath, original);
    }
  },
);
