import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as TestConsole from "effect/testing/TestConsole";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { gmailSecretName } from "../routineTriggers/BotMailbox.ts";
import { slackSecretName } from "../slack/SlackBots.ts";
import { botConnectCommand, storeBotConnection } from "./botConnect.ts";

it.effect("stores a bot's Slack app or mailbox only when its config is valid", () => {
  const files = new Map<string, Uint8Array>();
  return Effect.gen(function* () {
    yield* storeBotConnection(
      "slack",
      "bot-1",
      '{"botToken":"xoxb-1","appToken":"xapp-1","linkBaseUrl":"https://t3.acme.test"}',
    );
    assert.isTrue(files.has(slackSecretName("bot-1")));
    const invalid = yield* storeBotConnection("gmail", "bot-1", '{"mailbox":"x"}').pipe(
      Effect.flip,
    );
    assert.include(invalid.message, "gmail");
    assert.isFalse(files.has(gmailSecretName("bot-1")));
    yield* storeBotConnection("slack", "bot-1", null);
    assert.isFalse(files.has(slackSecretName("bot-1")));
  }).pipe(
    Effect.provide(
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) => Effect.sync(() => Option.fromNullishOr(files.get(name))),
        set: (name, value) => Effect.sync(() => void files.set(name, value)),
        remove: (name) => Effect.sync(() => void files.delete(name)),
      }),
    ),
  );
});

it.effect("shows how to redirect credentials without reading an interactive terminal", () =>
  Effect.gen(function* () {
    const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    yield* Command.runWith(botConnectCommand, { version: "0.0.0" })([
      "slack",
      "bot-1",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);
    assert.include(
      (yield* TestConsole.errorLines).join("\n"),
      `${INSTALL_IDENTITY.cliBinName} bot-connect slack bot-1 < slack-credentials.json`,
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        TestConsole.layer,
        Stdio.layerTest({
          stdinIsTerminal: Effect.succeed(true),
          stdin: Stream.die("unexpected terminal read"),
        }),
      ),
    ),
  ),
);
