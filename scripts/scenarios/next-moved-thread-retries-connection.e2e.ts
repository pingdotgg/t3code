/// <reference lib="dom" />
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { run } from "./shell.ts";
import { environmentId, makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodePairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

const repository = {
  ".git/config": '[remote "origin"]\nurl = https://example.com/team/repo.git\n',
};

test(
  "Opening a different moved thread retries connecting after network recovery",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("Source checkout", repository);
    await runPromise(run("git", ["switch", "-c", "work-in-progress"], { cwd: project }));
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host } = await server.ready;
      const remote = makeState(SECOND_HOME);
      await remote.state.project("Destination checkout", repository);
      const via = await runPromise(environmentId(origin));
      const linked = await runPromise(environmentId(host));
      await runPromise(
        Effect.gen(function* () {
          const primary = yield* rpcClient(T3_HOME, origin);
          const destination = yield* rpcClient(SECOND_HOME, host);
          for (const client of [primary, destination]) {
            yield* client["server.updateSettings"]({ patch: { linkedEnvironmentsEnabled: true } });
          }
          const pairing = yield* remote.cli(["auth", "pairing", "create", "--json"]);
          const { credential } = yield* decodePairing(pairing.stdout);
          yield* primary["peerLinks.link"]({
            url: host,
            pairingCode: credential,
            access: "full-access",
          });
        }).pipe(Effect.scoped),
      );
      const first = await t3.thread({ project, title: "First move", messages: ["First task"] });
      const second = await t3.thread({ project, title: "Second move", messages: ["Second task"] });
      const moved = await runPromise(
        Effect.gen(function* () {
          const primary = yield* rpcClient(T3_HOME, origin);
          const move = (threadId: string) =>
            primary["threadHandoff.start"]({
              threadId: ThreadId.make(threadId),
              environmentId: EnvironmentId.make(linked),
            });
          yield* move(first.threadId);
          return yield* move(second.threadId);
        }).pipe(Effect.scoped),
      );
      if (moved.state !== "departed") throw new Error("The second move did not complete.");

      // Only the browser loses connectivity to the destination. The source still reads over its link.
      await browser.addInitScript((destination) => {
        const fetchActual = globalThis.fetch;
        globalThis.fetch = (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input), location.href);
          if (
            url.origin === destination &&
            url.pathname === "/.well-known/t3/environment" &&
            !document.documentElement.hasAttribute("data-network-restored")
          ) {
            return Promise.reject(new TypeError("The destination is temporarily unreachable."));
          }
          // @effect-diagnostics-next-line globalFetch:off - This interception runs inside the browser.
          return fetchActual(input, init);
        };
      }, host);

      await t3.open(first);
      await screen.getByText(/is not reachable from this device/).waitFor();
      await browser.evaluate(() => {
        document.documentElement.setAttribute("data-network-restored", "");
        return null;
      });
      await browser.locator(`[data-sidebar-row="${via}:${second.threadId}"]`).tap();

      try {
        await expect
          .poll(() => browser.evaluate(() => location.pathname), { timeout: 10_000 })
          .toBe(`/${linked}/${encodeURIComponent(moved.threadId)}`);
      } finally {
        await app.screenshot("second-move-after-network-recovery");
      }
    } finally {
      await server.stop();
    }
  },
);
