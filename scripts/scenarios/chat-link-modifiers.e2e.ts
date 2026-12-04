// @effect-diagnostics nodeBuiltinImport:off -- The scenario rewrites a dev Replay recording.
/// <reference lib="dom" />
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const url = "https://example.com/";

test(
  "Shift-click and Alt-click on a chat link stay with the browser when links open in T3 Code",
  WEB,
  async ({ t3, app, browser }) => {
    const project = await t3.project("demo");
    const fixture = NodePath.join(
      APP_DIR,
      "apps/server/scripts/dev-replay/command_output_transcript.ndjson",
    );
    const original = await NodeFSP.readFile(fixture, "utf8");
    await NodeFSP.writeFile(
      fixture,
      original
        .split("\n")
        .filter((line) => !line.includes('"toolCallId":"command-output-json"'))
        .join("\n")
        .replace("The command printed one JSON line.", `See ${url} for details.`),
    );
    try {
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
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
                  provider.models?.some((model) => model.slug === "command-output"),
              );
            }),
            Stream.runHead,
          );
        }).pipe(Effect.scoped, Effect.timeout("45 seconds")),
      );
      const thread = await t3.thread({
        project,
        title: "Open a link",
        messages: ["Show the link."],
        model: "command-output",
      });
      // The settings control is desktop-only, so seed the stored web preference directly.
      await t3.open(thread);
      await browser.evaluate(() => {
        localStorage.setItem(
          "t3code:client-settings:v1",
          JSON.stringify({ browserLinkTarget: "app" }),
        );
        return null;
      });
      const results = [];
      for (const modifier of ["Shift", "Alt", "plain"] as const) {
        await t3.open(thread);
        const link = browser.locator(`a[href="${url}"]`).last();
        await link.waitFor();
        const close = browser.locator(
          'button[aria-label="Toggle right panel"][aria-pressed="true"]',
        );
        if (await close.count()) await close.tap();
        await browser.locator('[data-workspace-area="panel"]').waitFor({ state: "hidden" });
        await browser.evaluate((href) => {
          document.documentElement.removeAttribute("data-link-prevented");
          document.addEventListener(
            "click",
            (event) => {
              if (!(event.target instanceof Element) || !event.target.closest(`a[href="${href}"]`))
                return;
              // @effect-diagnostics-next-line globalTimers:off - This callback runs inside the browser.
              setTimeout(() => {
                document.documentElement.setAttribute(
                  "data-link-prevented",
                  String(event.defaultPrevented),
                );
              }, 0);
            },
            { once: true, capture: true },
          );
          return null;
        }, url);
        if (modifier !== "plain") await browser.keyboard.down(modifier);
        try {
          await link.tap();
        } finally {
          if (modifier !== "plain") await browser.keyboard.up(modifier);
        }
        await browser.locator("html[data-link-prevented]").waitFor({ state: "attached" });
        const prevented = await browser.evaluate(
          () => document.documentElement.getAttribute("data-link-prevented") === "true",
        );
        const preview = browser.locator('[data-workspace-area="panel"]');
        if (prevented) await preview.waitFor({ state: "visible" });
        const panel = await preview.isVisible();
        results.push({ modifier, prevented, panel });
        await app.screenshot(`${modifier.toLowerCase()}-click`);
      }
      expect(results).toEqual([
        { modifier: "Shift", prevented: false, panel: false },
        { modifier: "Alt", prevented: false, panel: false },
        { modifier: "plain", prevented: true, panel: true },
      ]);
    } finally {
      await NodeFSP.writeFile(fixture, original);
    }
  },
);
