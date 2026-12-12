/// <reference lib="dom" />
import { expect } from "e2e";

import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, test, WEB } from "./t3.ts";

test(
  "Settings lists No project once across machines, like the sidebar",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const here = await t3.project("No project");
    await t3.thread({ project: here, title: "Scratch here", messages: ["Start"] });
    const server = startSecondServer(app.baseUrl ?? "");
    try {
      const { host, token } = await server.ready;
      const second = makeState(SECOND_HOME).state;
      const there = await second.project("No project");
      await second.project("remote-demo");

      // The scenario homes are inside a Git checkout, where servers disable native scratch.
      // Advertise each machine's seeded workspace as its scratch folder.
      await browser.addInitScript(
        ({ primaryRoot, secondRoot, secondHost }) => {
          const configRequests = new WeakMap<WebSocket, string>();
          const send = WebSocket.prototype.send;
          WebSocket.prototype.send = function (data) {
            if (typeof data === "string") {
              for (const request of [JSON.parse(data)].flat()) {
                if (request?._tag === "Request" && request.tag === "subscribeServerConfig") {
                  configRequests.set(this, String(request.id));
                }
              }
            }
            return send.call(this, data);
          };
          const addEventListener = WebSocket.prototype.addEventListener;
          WebSocket.prototype.addEventListener = function (
            this: WebSocket,
            type: string,
            listener: EventListenerOrEventListenerObject,
            options?: boolean | AddEventListenerOptions,
          ) {
            if (type !== "message" || typeof listener !== "function") {
              return addEventListener.call(this, type, listener, options);
            }
            const root = new URL(this.url).host === secondHost ? secondRoot : primaryRoot;
            return addEventListener.call(
              this,
              type,
              (event: Event) => {
                const data = (event as MessageEvent).data;
                if (typeof data !== "string") return listener.call(this, event);
                const parsed = JSON.parse(data);
                let changed = false;
                for (const message of [parsed].flat()) {
                  if (
                    message?._tag !== "Chunk" ||
                    String(message.requestId) !== configRequests.get(this)
                  )
                    continue;
                  for (const value of message.values) {
                    if (value.type === "snapshot" || value.type === "compactSnapshot") {
                      value.config.scratchWorkspaceRoot = root;
                      changed = true;
                    }
                  }
                }
                return listener.call(
                  this,
                  changed ? new MessageEvent("message", { data: JSON.stringify(parsed) }) : event,
                );
              },
              options,
            );
          } as typeof WebSocket.prototype.addEventListener;
        },
        { primaryRoot: here, secondRoot: there, secondHost: new URL(host).host },
      );

      await t3.open("/settings/connections");
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });

      await t3.open("/settings/threads");
      await screen.getByRole("button", "Project scope: All projects").tap();
      // A machine's projects load together: once remote-demo shows, its No project has too.
      await screen.getByRole("menuitemradio", /^remote-demo/).waitFor({ timeout: 60_000 });
      try {
        await expect(screen.getByRole("menuitemradio", /^No project/)).toHaveCount(1);
      } finally {
        await app.screenshot("settings-project-scope-menu");
      }
    } finally {
      await server.stop();
    }
  },
);
