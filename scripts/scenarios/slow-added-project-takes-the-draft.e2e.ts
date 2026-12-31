/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "A newly added project takes the draft when the project list updates late",
  WEB,
  async ({ dume, app, screen, browser }) => {
    const workspace = await dume.project("demo", { "next/README.md": "" });
    await browser.addInitScript(() => {
      let creating: { requestId: string; projectId: string } | undefined;
      const reply = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      document.addEventListener("release-project-update", () => released.resolve(), {
        once: true,
      });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          for (const request of [JSON.parse(data)].flat()) {
            if (
              request?._tag === "Request" &&
              request.tag === "projects.mutate" &&
              request.payload.type === "project.create"
            ) {
              creating = { requestId: String(request.id), projectId: request.payload.projectId };
            }
          }
        }
        return send.call(this, data);
      };

      const listen = WebSocket.prototype.addEventListener;
      WebSocket.prototype.addEventListener = function (
        this: WebSocket,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type !== "message" || typeof listener !== "function") {
          return listen.call(this, type, listener, options);
        }
        return listen.call(
          this,
          type,
          (event: Event) => {
            const { data } = event as MessageEvent;
            const frames = typeof data === "string" ? [JSON.parse(data)].flat() : [];
            if (
              frames.some(
                (frame) =>
                  frame?._tag === "Exit" &&
                  frame.exit?._tag === "Success" &&
                  String(frame.requestId) === creating?.requestId,
              )
            ) {
              document.documentElement.dataset.createdProject = creating?.projectId;
              reply.resolve();
            }
            if (
              frames.some(
                (frame) =>
                  frame?._tag === "Chunk" &&
                  [frame.values]
                    .flat()
                    .some(
                      (value) =>
                        value?.kind === "project.updated" &&
                        value.project?.id === creating?.projectId,
                    ),
              )
            ) {
              // Hold the project list back until the test releases it, after the reply.
              void Promise.all([reply.promise, released.promise]).then(() =>
                listener.call(this, event),
              );
            } else {
              listener.call(this, event);
            }
          },
          options,
        );
      } as typeof WebSocket.prototype.addEventListener;
    });

    await dume.open();
    const composer = screen.getByRole("textbox");
    const draftText = "Plan the next project";
    await composer.fill(draftText);
    await browser.locator("[data-draft-project-trigger]").tap();
    await screen.getByRole("option", "Add project").tap();
    await screen.getByText("Local folder").tap();
    await screen.getByRole("combobox").fill(`${workspace}/next`);
    await browser.keyboard.press("Enter");

    const created = browser.locator("html[data-created-project]");
    await created.waitFor();
    dume.trackProject((await created.getAttribute("data-created-project"))!);
    await browser.locator("[data-command-palette]").waitFor({ state: "hidden" });
    await browser.evaluate(() => {
      document.dispatchEvent(new Event("release-project-update"));
      return null;
    });
    await expect(browser.locator("[data-draft-project-trigger]")).toHaveText("next");
    await app.screenshot("composer-after-late-project-update");
    await expect(composer).toContainText(draftText);
  },
);
