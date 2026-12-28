import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import type * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";

import { makeCli, runCliWith } from "./binCli.ts";

const CliTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

it.effect("root help stubs describe each subcommand like the subcommand itself", () =>
  Effect.gen(function* () {
    const describe = (cli: Command.Command.Any) =>
      cli.subcommands
        .flatMap((group) => group.commands)
        .map(({ name, description, shortDescription }) => ({
          name,
          description,
          shortDescription,
        }));
    const stubs = describe(yield* makeCli({ args: [], cloudEnabled: true }));
    const loaded = describe(yield* makeCli({ cloudEnabled: true }));
    assert.deepStrictEqual(stubs, loaded);
  }),
);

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

    assert.include(output, `${INSTALL_IDENTITY.cliBinName} service`);
    assert.include(output, "install");
    assert.include(output, "status");
  }).pipe(Effect.provide(Layer.merge(CliTestLayer, Layer.fresh(TestConsole.layer)))),
);
