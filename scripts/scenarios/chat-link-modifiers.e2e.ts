// @effect-diagnostics nodeBuiltinImport:off -- Seed a local recording for the dev Replay agent.
/// <reference lib="dom" />
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const url = "https://example.com/";

const transcript = [
  { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
  {
    type: "emit_inbound",
    frame: {
      kind: "notification",
      method: "session/update",
      params: {
        sessionId: "<session-id>",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `See [the docs](${url}) for details.` },
        },
      },
    },
  },
  {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

test(
  "Shift-click and Alt-click on a chat link stay with the browser when links open in T3 Code",
  WEB,
  async ({ t3, app, browser }) => {
    const replayAgent = await NodeFSP.readFile(
      new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
      "utf8",
    );
    const project = await t3.project("demo", {
      "replay/dev-replay-agent.ts": replayAgent,
      "replay/dev-replay/showcase_transcript.ndjson": transcript,
    });
    const instanceId = ProviderInstanceId.make("scenario-chat-link-agent");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("acpRegistry"),
              displayName: "Chat link fixture",
              enabled: true,
              config: {
                source: "local",
                commandPath: process.execPath,
                commandArgs: [NodePath.join(project, "replay/dev-replay-agent.ts")],
              },
            },
          },
        });
      }).pipe(Effect.scoped),
    );
    const { cli } = makeState(T3_HOME);
    const started = await runPromise(
      cli([
        "thread",
        "start",
        project,
        "Show the link.",
        "--title",
        "Open a link",
        "--provider",
        instanceId,
        "--model",
        "default",
        "--wait",
        "--json",
      ]),
    );
    const thread = JSON.parse(started.stdout) as { threadId: string };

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
      const close = browser.locator('button[aria-label="Toggle right panel"][aria-pressed="true"]');
      if (await close.count()) await close.tap();
      const preview = browser.locator('[data-workspace-area="panel"]');
      await preview.waitFor({ state: "hidden" });
      // Record whether the app took the click away from the browser, after React's handler ran.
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
      if (prevented) await preview.waitFor({ state: "visible" });
      results.push({ modifier, prevented, panel: await preview.isVisible() });
      await app.screenshot(`${modifier.toLowerCase()}-click`);
    }
    expect(results).toEqual([
      { modifier: "Shift", prevented: false, panel: false },
      { modifier: "Alt", prevented: false, panel: false },
      { modifier: "plain", prevented: true, panel: true },
    ]);
  },
);
