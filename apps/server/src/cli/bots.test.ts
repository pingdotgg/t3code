// oxlint-disable effecttsgo/node-builtin-import -- CLI integration reads export files from disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ROUTINE_SELF_EXPORT_FORMAT } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { cli } from "../binCli.ts";

const HEADER =
  "owner,sand_agent_id,automation_id,name,other_names,state,trigger_type,scope,execution_runtime,creation_source,created_in_window,first_seen,last_seen,last_action,events,owner_inferred";
const row = (id: string, name: string, state: string, trigger: string) =>
  `owner-a@example.test,bot-a,${id},${name},,${state},${trigger},user,sand,unknown,True,2026-11-01T00:00:00.000Z,2026-11-02T00:00:00.000Z,create,1,`;

it.effect("t3 bots import-plan prints dry-run counts and changes nothing", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-bots-cli-"));
    const inventory = NodePath.join(dir, "routines_inventory.csv");
    const selfExport = NodePath.join(dir, "bot-a.json");
    NodeFS.writeFileSync(
      inventory,
      [
        HEADER,
        row("r-1", "Morning digest", "enabled", "cron"),
        row("r-2", "Gone", "deleted", "cron"),
        row("r-3", "Primary intro", "enabled", "unknown"),
      ].join("\n"),
    );
    NodeFS.writeFileSync(
      selfExport,
      JSON.stringify({
        format: ROUTINE_SELF_EXPORT_FORMAT,
        bot: { id: "bot-a", name: "Synthetic Bot" },
        routines: [
          {
            automation_id: "r-1",
            name: "Morning digest",
            enabled: true,
            instruction: "Post the morning digest.",
            trigger: { type: "schedule", cron: "30 9 * * 1-5", timezone: "America/Denver" },
          },
        ],
      }),
    );
    yield* Command.runWith(cli, { version: "0.0.0" })([
      "bots",
      "import-plan",
      "--inventory",
      inventory,
      "--export",
      selfExport,
    ]);
    const output = JSON.parse((yield* TestConsole.logLines).join("\n"));
    // No T3 bot is mapped from the CLI, so the routine that would otherwise be created waits on a mapping.
    assert.deepStrictEqual(output, {
      bots: 1,
      botsWithSelfExport: 1,
      create: 0,
      skip: { deleted: 1, platform_default: 1 },
      attention: { unmapped_bot: 1 },
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        TestConsole.layer,
      ),
    ),
  ),
);
