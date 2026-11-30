/// <reference lib="dom" />
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

declare global {
  interface Window {
    pendingStashCancellation: {
      requested: Promise<void>;
      forward: () => Promise<string>;
    };
  }
}

test(
  "Stashing a queued edit warns if the original message has already started",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const previousMode = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const previous = (yield* client["server.getSettings"]({})).defaultRuntimeMode;
        yield* client["server.updateSettings"]({
          patch: { defaultRuntimeMode: "approval-required" },
        });
        return previous;
      }).pipe(Effect.scoped),
    );

    try {
      // Replay can briefly advertise only the ACP fallback model while discovery starts.
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          const instanceId = ProviderInstanceId.make("devReplay");
          yield* client["server.refreshProviders"]({ instanceId, cwd: project, fresh: true }).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("1 second"),
              until: ({ providers }) => {
                const replay = providers.find((provider) => provider.instanceId === instanceId);
                const models =
                  replay?.workspaceSnapshots?.find(({ cwd }) => cwd === project)?.models ??
                  replay?.models;
                return models?.some(({ slug }) => slug === "approval") === true;
              },
            }),
            Effect.timeout("45 seconds"),
          );
        }).pipe(Effect.scoped),
      );
      const thread = await t3.thread({
        project,
        title: "Queued work",
        messages: ["Change the file"],
        model: "approval",
      });
      const { cli } = makeState(T3_HOME);
      await runPromise(cli(["thread", "send", thread.threadId, "Original queued prompt"]));

      await browser.addInitScript(() => {
        const requested = Promise.withResolvers<void>();
        const replied = Promise.withResolvers<string>();
        let forward = () => {};
        const send = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          if (typeof data !== "string" || !data.includes('"queued-run.cancel"')) {
            return send.call(this, data);
          }
          const request = JSON.parse(data);
          if (
            request.tag !== "orchestration.dispatchCommand" ||
            request.payload?.type !== "queued-run.cancel"
          ) {
            return send.call(this, data);
          }
          this.addEventListener("message", (event) => {
            const exit = [JSON.parse(String(event.data))]
              .flat()
              .find(
                (frame) => frame._tag === "Exit" && String(frame.requestId) === String(request.id),
              );
            if (exit) replied.resolve(String(exit.exit?._tag));
          });
          forward = () => send.call(this, data);
          requested.resolve();
        };
        window.pendingStashCancellation = {
          requested: requested.promise,
          forward: () => {
            forward();
            return replied.promise;
          },
        };
      });

      await t3.open(thread);
      await screen.getByRole("button", "Edit queued message").tap();
      const composer = screen.getByRole("textbox");
      await composer.fill("Edited queued prompt");
      await composer.press("Control+s");

      // Let the first turn release the queue while the cancellation is in transit.
      await browser.evaluate(() => window.pendingStashCancellation.requested.then(() => null));
      // Approve from a second client while the browser's command is still in transit.
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          const threadId = ThreadId.make(thread.threadId);
          const projection = yield* client["orchestration.getThreadProjection"]({ threadId });
          const request = projection.runtimeRequests.find(({ status }) => status === "pending");
          if (!request) throw new Error("The first turn did not stop for approval");
          yield* client["orchestration.dispatchCommand"]({
            type: "runtime-request.respond",
            commandId: CommandId.make(yield* (yield* SecureRandom.SecureRandom).uuidV4()),
            threadId,
            requestId: request.id,
            decision: "accept",
          });
        }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
      );
      await browser
        .locator('[data-message-role="user"]')
        .filter({ hasText: "Original queued prompt" })
        .waitFor();
      const reply = await browser.evaluate(() => window.pendingStashCancellation.forward());
      if (reply !== "Failure") throw new Error("The server did not reject the late cancellation");
      await screen.getByRole("button", "Stashed prompts: 1. Open stash.").tap();
      await app.screenshot("stash-with-original-message-already-sent");
      await expect(
        browser.locator('[data-slot="toast-title"]').filter({
          hasText:
            /already (?:sent|started)|started before|no longer queued|could not (?:cancel|move|remove|stash)/i,
        }),
      ).toBeVisible({ timeout: 3000 });
      const stash = browser.locator('[aria-label="Stashed prompts"]');
      await expect(stash.filter({ hasText: "Edited queued prompt" })).toBeVisible();
      await expect(
        browser.locator('[data-slot="toast-description"]').filter({
          hasText: /^The original message may still be sent or may have already started\.$/,
        }),
      ).toBeVisible();
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({ patch: { defaultRuntimeMode: previousMode } });
        }).pipe(Effect.scoped),
      );
    }
  },
);
