import type { ProjectScript } from "@t3tools/contracts";
import { fileBasename } from "@t3tools/shared/path";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Syncing project actions replaces the destination list while retaining its shortcut",
  WEB,
  async ({ t3, app, screen }) => {
    const repository = {
      ".git/config": '[remote "origin"]\n\turl = https://github.com/scenario/action-sync.git\n',
    };
    const source = await t3.project("Source actions", repository);
    const sourceScripts: readonly ProjectScript[] = [
      {
        id: "source-dev",
        name: "Dev",
        command: "printf source-dev",
        icon: "play",
        runOnWorktreeCreate: false,
        stopOnSettle: true,
      },
      {
        id: "source-setup",
        name: "Setup",
        command: "printf source-setup",
        icon: "configure",
        runOnWorktreeCreate: true,
        async: false,
      },
    ];
    const withClient = <A, E>(
      home: string,
      origin: string,
      use: (client: Effect.Success<ReturnType<typeof rpcClient>>) => Effect.Effect<A, E>,
    ) => runPromise(Effect.scoped(Effect.flatMap(rpcClient(home, origin), use)));
    const previous = await withClient(T3_HOME, app.baseUrl, (client) =>
      client["server.getSettings"]({}),
    );
    const second = makeState(SECOND_HOME);
    const server = startSecondServer(app.baseUrl);
    try {
      const { host, token } = await server.ready;
      await second.state.project("Destination actions", repository);
      await withClient(T3_HOME, app.baseUrl, (client) =>
        client["server.updateSettings"]({ patch: { defaultProjectScripts: sourceScripts } }),
      );
      await withClient(SECOND_HOME, host, (client) =>
        Effect.gen(function* () {
          yield* client["server.updateSettings"]({
            patch: {
              defaultProjectScripts: [
                { ...sourceScripts[0]!, id: "local-dev", command: "printf destination-old" },
              ],
            },
          });
          yield* client["server.upsertKeybinding"]({
            key: "ctrl+alt+k",
            command: "script.local-dev.run",
          });
        }),
      );
      const before = await withClient(SECOND_HOME, host, (client) =>
        client["server.getConfig"]({}),
      );

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const connection = screen.getByRole("dialog");
      await connection.getByPlaceholder("backend.example.com").fill(host);
      await connection.getByPlaceholder("PAIRCODE").fill(token);
      await connection.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });

      await app.open("/settings/projects?project=github.com%2Fscenario%2Faction-sync");
      await screen.getByRole("button", "Sync actions", { exact: true }).tap();
      const sync = screen.getByRole("dialog", "Sync actions");
      await sync.getByRole("combobox", "Copy from").tap();
      await screen.getByRole("option", new RegExp(fileBasename(source))).tap();
      await app.screenshot("before-project-action-sync");
      await sync.getByRole("button", "Sync actions", { exact: true }).tap();
      await screen.getByText("Actions synced", { exact: true }).waitFor();
      await app.screenshot("after-project-action-sync");

      const after = await withClient(SECOND_HOME, host, (client) => client["server.getConfig"]({}));
      const copied = Object.values(after.settings.projectSettingsOverrides).flatMap(
        (entry) => entry.defaultProjectScripts ?? [],
      );
      expect(copied).toEqual([
        { ...sourceScripts[0], id: "local-dev" },
        expect.objectContaining({
          name: "Setup",
          command: "printf source-setup",
          runOnWorktreeCreate: true,
          async: false,
        }),
      ]);
      expect(after.keybindings).toEqual(before.keybindings);
    } finally {
      try {
        await withClient(T3_HOME, app.baseUrl, (client) =>
          client["server.updateSettings"]({
            patch: { defaultProjectScripts: previous.defaultProjectScripts },
          }),
        );
      } finally {
        await server.stop();
      }
    }
  },
);
