// @effect-diagnostics nodeBuiltinImport:off - builds real data homes on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { IN_PLACE_MODE, dataSourcePath, resolveDataHome } from "@l3tools/shared/dataHome";
import * as HostProcess from "@l3tools/shared/HostProcess";
import { LEGACY_DATA_COMMANDS, LEGACY_HOME_DIR_NAME } from "@l3tools/shared/legacyT3";
import * as NetService from "@l3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { cli } from "../binCli.ts";
import { type DataChoice, settleServerDataHome } from "./data.ts";

const makeHome = (withLegacyData = true) => {
  const homeDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "l3-data-cli-"));
  const legacyState = NodePath.join(homeDirectory, LEGACY_HOME_DIR_NAME, "userdata");
  if (withLegacyData) {
    NodeFS.mkdirSync(legacyState, { recursive: true });
    const db = new NodeSqlite.DatabaseSync(NodePath.join(legacyState, "statev2.sqlite"));
    db.exec("CREATE TABLE t (id INTEGER)");
    db.close();
    NodeFS.writeFileSync(NodePath.join(legacyState, "server-owner.sqlite"), "");
  }
  return { homeDirectory, legacyState, input: { env: {}, homeDirectory } };
};

const noFlags = {
  baseDir: Option.none<string>(),
  devUrl: Option.none<URL>(),
  bootstrapFd: Option.none<number>(),
};

const inHome =
  (homeDirectory: string, env: Record<string, string> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provide(
        Layer.merge(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      ),
    );

const answers = (...choices: ReadonlyArray<DataChoice | undefined>) => {
  let index = 0;
  return () => Effect.sync(() => choices[index++]);
};

describe("settleServerDataHome", () => {
  it.effect("fails with one line naming the fix when there is no terminal", () =>
    Effect.gen(function* () {
      const { homeDirectory } = makeHome();
      const error = yield* settleServerDataHome(noFlags, { interactive: false }).pipe(
        inHome(homeDirectory),
        Effect.flip,
      );
      assert.notInclude(error.message, "\n");
      assert.include(error.message, `l3 data ${LEGACY_DATA_COMMANDS.copy}`);
      assert.include(error.message, `Run \`l3 data ${LEGACY_DATA_COMMANDS.useInPlace}\``);
      assert.include(error.message, "l3 data fresh");
      assert.include(error.message, "L3CODE_HOME");
      assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
    }),
  );

  it.effect("asks on a terminal and applies the answer", () =>
    Effect.gen(function* () {
      const { homeDirectory, input } = makeHome();
      yield* settleServerDataHome(noFlags, { interactive: true, choose: answers("copy") }).pipe(
        inHome(homeDirectory),
      );
      const dataHome = resolveDataHome(input);
      assert.deepInclude(dataHome, { mode: "l3", source: "pointer" });
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(dataHome.l3Home, "userdata", "statev2.sqlite")),
      );
    }),
  );

  it.effect("asks again while the upstream app is running", () =>
    Effect.gen(function* () {
      const { homeDirectory, legacyState, input } = makeHome();
      const lock = new NodeSqlite.DatabaseSync(NodePath.join(legacyState, "server-owner.sqlite"));
      lock.exec("BEGIN EXCLUSIVE");
      yield* settleServerDataHome(noFlags, {
        interactive: true,
        choose: answers("in-place", "fresh"),
      }).pipe(inHome(homeDirectory), Effect.ensuring(Effect.sync(() => lock.close())));
      assert.include((yield* TestConsole.errorLines).join("\n"), "then retry");
      assert.deepInclude(resolveDataHome(input), { mode: "l3", source: "pointer" });
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("records nothing when the prompt is cancelled", () =>
    Effect.gen(function* () {
      const { homeDirectory } = makeHome();
      yield* settleServerDataHome(noFlags, { interactive: true, choose: answers(undefined) }).pipe(
        inHome(homeDirectory),
        Effect.flip,
      );
      assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
    }),
  );

  it.effect("records L3's own home silently when there is no upstream data", () =>
    Effect.gen(function* () {
      const { homeDirectory, input } = makeHome(false);
      yield* settleServerDataHome(noFlags, { interactive: false }).pipe(inHome(homeDirectory));
      assert.deepInclude(resolveDataHome(input), { mode: "l3", source: "pointer" });
    }),
  );

  it.effect("leaves an explicit home alone", () =>
    Effect.gen(function* () {
      const { homeDirectory } = makeHome();
      yield* settleServerDataHome(noFlags, { interactive: false }).pipe(
        inHome(homeDirectory, { L3CODE_HOME: NodePath.join(homeDirectory, "custom") }),
      );
      yield* settleServerDataHome(
        { ...noFlags, baseDir: Option.some(NodePath.join(homeDirectory, "custom")) },
        { interactive: false },
      ).pipe(inHome(homeDirectory));
      assert.isFalse(NodeFS.existsSync(dataSourcePath(homeDirectory)));
    }),
  );
});

const runCli = (homeDirectory: string, args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    inHome(homeDirectory),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  );

describe("l3 data", () => {
  it.effect("reports, then changes, the data home", () =>
    Effect.gen(function* () {
      const { homeDirectory, input } = makeHome();
      const legacyHome = NodePath.join(homeDirectory, LEGACY_HOME_DIR_NAME);

      yield* runCli(homeDirectory, ["data", "status"]);
      yield* runCli(homeDirectory, ["data", LEGACY_DATA_COMMANDS.useInPlace]);
      assert.deepInclude(resolveDataHome(input), { home: legacyHome, mode: IN_PLACE_MODE });
      yield* runCli(homeDirectory, ["data", "status"]);
      yield* runCli(homeDirectory, ["data", "fresh"]);
      assert.deepInclude(resolveDataHome(input), { mode: "l3" });
      yield* runCli(homeDirectory, ["data", LEGACY_DATA_COMMANDS.copy]);

      const output = (yield* TestConsole.logLines).join("\n");
      assert.include(output, "not chosen yet");
      assert.include(output, `Data home:  ${legacyHome}`);
      assert.include(output, `Copied`);
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(homeDirectory, ".l3", "userdata", "statev2.sqlite")),
      );
    }).pipe(Effect.provide(TestConsole.layer)),
  );
});
