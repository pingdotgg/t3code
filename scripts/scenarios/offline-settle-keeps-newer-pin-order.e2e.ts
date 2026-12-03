/// <reference lib="dom" />
import { CommandId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "An offline settle leaves a newer pin reorder in place",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const startThread = (title: string) => {
      const input = { project, title, messages: ["Start"] };
      return t3.thread({ ...input, model: "default" }).catch((error: unknown) => {
        if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
          throw error;
        }
        return t3.thread(input);
      });
    };
    const moved = await startThread("First pinned thread");
    const other = await startThread("Second pinned thread");

    const withClient = <A, E>(
      use: (client: Effect.Success<ReturnType<typeof rpcClient>>) => Effect.Effect<A, E>,
    ) => runPromise(rpcClient(T3_HOME, app.baseUrl ?? "").pipe(Effect.flatMap(use), Effect.scoped));

    await withClient((client) =>
      Effect.gen(function* () {
        for (const [thread, orderKey] of [
          [moved, "g"],
          [other, "m"],
        ] as const) {
          yield* client["orchestration.dispatchCommand"]({
            type: "thread.pin",
            commandId: CommandId.make(`scenario:pin:${thread.threadId}`),
            threadId: ThreadId.make(thread.threadId),
            orderKey,
          });
        }
      }),
    );

    await browser.addInitScript(() => {
      localStorage.setItem("t3code:sidebar:settled-expanded", "true");
      const sockets = new Set<WebSocket>();
      let offline = false;
      Object.defineProperty(navigator, "onLine", { get: () => !offline });
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          if (new URL(url, location.href).pathname !== "/ws") return;
          sockets.add(this);
          this.addEventListener("close", () => sockets.delete(this), { once: true });
          if (offline) this.close();
        }
      };
      document.addEventListener("scenario-offline", () => {
        offline = true;
        window.dispatchEvent(new Event("offline"));
        for (const socket of sockets) socket.close();
      });
      document.addEventListener("scenario-online", () => {
        offline = false;
        window.dispatchEvent(new Event("online"));
      });
    });

    await t3.open(other);
    const row = browser.locator(`li[data-thread-item$=":${moved.threadId}"]`);
    await row.getByRole("button", "Unpin thread", { exact: true }).waitFor();
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("scenario-offline"));
      return null;
    });
    await screen.getByRole("button", "Environment disconnected", { exact: true }).waitFor();
    await row.hover();
    await row.getByRole("button", "Settle thread", { exact: true }).tap();
    const pending = row.getByText("Pending", { exact: true });
    await pending.waitFor();

    await withClient((client) =>
      client["orchestration.dispatchCommand"]({
        type: "thread.pin.reorder",
        commandId: CommandId.make(`scenario:reorder:${moved.threadId}`),
        threadId: ThreadId.make(moved.threadId),
        orderKey: "t",
      }),
    );
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("scenario-online"));
      return null;
    });
    await pending.waitFor({ state: "detached" });

    await app.screenshot("pin-after-reconnect");
    const section = await withClient((client) =>
      client["orchestration.getThreadProjection"]({ threadId: ThreadId.make(moved.threadId) }).pipe(
        Effect.map(({ thread }) =>
          thread.pinnedAt != null
            ? "Pinned"
            : thread.settledOverride === "settled"
              ? "Settled"
              : "Active",
        ),
      ),
    );
    expect(section).toBe("Pinned");
    const pinOrderKey = await withClient((client) =>
      client["orchestration.getThreadProjection"]({ threadId: ThreadId.make(moved.threadId) }),
    ).then(({ thread }) => thread.pinOrderKey);
    expect(pinOrderKey).toBe("t");
  },
);
