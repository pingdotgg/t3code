import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodePairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

test(
  "A move can return to cloning after picking an existing project",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const source = await t3.project("Source checkout", {
      ".git/config": '[remote "origin"]\nurl = https://example.com/team/repo.git\n',
    });
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host, token } = await server.ready;
      const remote = makeState(SECOND_HOME);
      await remote.state.project("Other checkout", {
        ".git/config": '[remote "origin"]\nurl = https://example.com/team/other.git\n',
      });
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

      await browser.setViewport({ width: 1920, height: 1000 });
      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const pairing = screen.getByRole("dialog");
      await pairing.getByPlaceholder("backend.example.com").fill(host);
      await pairing.getByPlaceholder("PAIRCODE").fill(token);
      await pairing.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor();

      const thread = await t3.thread({
        project: source,
        title: "Ready to move",
        messages: ["Start"],
      });
      await t3.open(thread);
      await screen.getByRole("button", "Thread actions for Ready to move").tap();
      await screen.getByRole("menuitem", "Continue on another machine…").tap();
      await screen.getByRole("button", "Add project and move").waitFor();
      await app.screenshot("clone-offered");
      await screen.getByRole("combobox", "Choose a project").tap();
      await screen.getByRole("option", /^Other checkout/).tap();
      await screen.getByRole("button", /^Move to /).waitFor();
      await screen.getByRole("combobox", "Choose a project").tap();
      await screen.getByRole("option", /^Other checkout/).waitFor();
      await app.screenshot("picker-after-choosing-project");
      await expect(screen.getByRole("option", /Add|Clone/)).toBeVisible();
      await screen.getByRole("option", /Add|Clone/).tap();
      await screen.getByRole("button", "Add project and move").waitFor();
    } finally {
      await server.stop();
    }
  },
);
