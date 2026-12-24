#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"] as const;
const root = NodePath.resolve(import.meta.dirname, "..");

const checkCatalogs = Effect.fn("i18nCheck")(function* (apps: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  let failed = false;
  let drifted = false;

  for (const app of apps) {
    const cwd = NodePath.join(root, app);
    if (!(yield* fs.exists(NodePath.join(cwd, "node_modules/gt/bin/main.js")))) {
      failed = true;
      yield* Console.error(
        `${app}: GT CLI is missing. Install this app's dependencies before checking catalogs.`,
      );
      continue;
    }
    // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
    const gt = NodeChildProcess.spawnSync(
      process.execPath,
      ["node_modules/gt/bin/main.js", "generate", "--check"],
      { cwd, encoding: "utf8" },
    );
    if (gt.status !== 0) {
      failed = true;
      if (gt.error || gt.signal) {
        yield* Console.error(
          `${app}: GT check did not complete: ${gt.error?.message ?? gt.signal}`,
        );
        continue;
      }
      drifted = true;
      yield* Console.error(`${app}: catalog check failed\n${gt.stdout}${gt.stderr}`);
    }
  }

  if (failed) {
    if (drifted) {
      yield* Console.error(
        "\nIf catalogs drifted, run `vp run i18n:generate` in the app and translate any new keys.",
      );
    }
    process.exitCode = 1;
  } else {
    yield* Console.log(`i18n catalogs match the source in ${apps.join(", ")}.`);
  }
});

const command = Command.make(
  "i18n-check",
  {
    apps: Argument.Literals("app", APPS).pipe(
      Argument.withDescription("Apps to check. Defaults to all of them."),
      Argument.variadic(),
    ),
  },
  ({ apps }) => checkCatalogs(apps.length > 0 ? apps : APPS),
).pipe(Command.withDescription("Check that committed GT catalogs match the source."));

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
