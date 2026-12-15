import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";

import { inspectCliArgs, makeCli, runCliWith } from "./binCli.ts";

const CliTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

it("inspectCliArgs handles wizard flags and separate boolean flag literals", () => {
  for (const args of [
    ["--wizard"],
    ["--wizard=true"],
    ["--wizard", "true"],
    ["--wizard=false", "service"],
    ["--wizard", "false", "service"],
    ["--no-wizard", "service"],
    ["service", "--wizard=true"],
    ["--wizard", "service"],
  ]) {
    assert.deepStrictEqual(
      inspectCliArgs(args),
      { loadAll: true, targetSubcommand: undefined },
      `Expected loadAll=true for ${JSON.stringify(args)}`,
    );
  }

  for (const [args, expectedTarget] of [
    [["--help", "true", "service"], "service"],
    [["--h", "true", "service"], "service"],
    [["-h", "false", "service"], "service"],
    [["--v", "false", "service"], "service"],
    [["--lan", "false", "project", "add", "/tmp/example"], "project"],
    [["--lan", "project", "add", "/tmp/example"], "project"],
    [["--lan=false", "project", "add", "/tmp/example"], "project"],
    [["--log-ws-events", "on", "service"], "service"],
    [["-hv", "true", "service"], "service"],
    [["--", "service"], undefined],
  ] as const) {
    assert.deepStrictEqual(
      inspectCliArgs(args),
      { loadAll: false, targetSubcommand: expectedTarget },
      `Unexpected selection for ${JSON.stringify(args)}`,
    );
  }
});

it.effect("makeCli eagerly loads real subcommands for --wizard=true", () =>
  Effect.gen(function* () {
    const cli = yield* makeCli({ args: ["--wizard=true"] });
    const serviceSubcommand = cli.subcommands
      .flatMap((group) => group.commands)
      .find((command) => command.name === "service");
    assert.isDefined(serviceSubcommand);
    const nestedNames = serviceSubcommand.subcommands.flatMap((group) =>
      group.commands.map((command) => command.name),
    );
    assert.include(nestedNames, "status");
    assert.include(nestedNames, "install");
  }),
);

it.effect("runCliWith renders full subcommand help for `t3 --help true service`", () =>
  Effect.gen(function* () {
    yield* runCliWith(["--help", "true", "service"], { version: "0.0.0" });
    const output = (yield* TestConsole.logLines).map(String).join("\n");

    assert.include(output, "t3 service");
    assert.include(output, "install");
    assert.include(output, "status");
  }).pipe(Effect.provide(Layer.merge(CliTestLayer, Layer.fresh(TestConsole.layer)))),
);
