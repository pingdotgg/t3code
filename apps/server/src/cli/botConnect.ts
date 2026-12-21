/**
 * Stores a team bot's Slack app or Google mailbox in this environment's secret store.
 * JSON comes from stdin so tokens never pass through settings or argv.
 * A running server picks the change up on its next sync.
 */
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { GmailBotConfig, gmailSecretName } from "../routineTriggers/BotMailbox.ts";
import { SlackBotConfig, slackSecretName } from "../slack/SlackBots.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

export class BotConnectError extends Schema.TaggedError<BotConnectError>()("BotConnectError", {
  message: Schema.String,
}) {}

const kinds = {
  slack: { schema: SlackBotConfig, secretName: slackSecretName },
  gmail: { schema: GmailBotConfig, secretName: gmailSecretName },
} as const;

/** Validates and stores one bot's connection; `null` removes it. */
export const storeBotConnection = Effect.fn("botConnect.store")(function* (
  kind: keyof typeof kinds,
  botId: string,
  json: string | null,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const { schema, secretName } = kinds[kind];
  const name = secretName(botId);
  const failed = (message: string) => new BotConnectError({ message });
  if (json === null) {
    return yield* secrets.remove(name).pipe(Effect.mapError(() => failed("Could not remove it.")));
  }
  const config = yield* Schema.decodeEffect(Schema.fromJsonString(schema))(json).pipe(
    Effect.mapError(() =>
      failed(
        kind === "slack"
          ? "Not a valid slack config: expected {botToken: xoxb-…, appToken: xapp-…, linkBaseUrl?, people?, trusphereBotId?}."
          : "Not a valid gmail config: expected {mailbox, clientEmail, privateKey}.",
      ),
    ),
  );
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(schema))(config as never).pipe(
    Effect.mapError(() => failed("Could not encode it.")),
  );
  yield* secrets
    .set(name, new TextEncoder().encode(encoded))
    .pipe(Effect.mapError(() => failed("Could not store it.")));
});

const example = (kind: keyof typeof kinds, botId: string) =>
  `${INSTALL_IDENTITY.cliBinName} bot-connect ${kind} ${botId} < ${kind}-credentials.json`;

export const botConnectCommand = Command.make("bot-connect", {
  ...authLocationFlags,
  kind: Argument.Literals("kind", ["slack", "gmail"] as const),
  botId: Argument.String("bot-id"),
  clear: Flag.Boolean("clear").pipe(
    Flag.withDescription("Remove the stored connection."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Connect a team bot's Slack app or Google mailbox. Reads its JSON config on stdin.",
  ),
  Command.withExamples([
    { command: example("slack", "BOT_ID"), description: "JSON with botToken and appToken." },
    {
      command: example("gmail", "BOT_ID"),
      description: "JSON with mailbox, clientEmail and privateKey.",
    },
  ]),
  Command.withHandler(
    Effect.fn("botConnect.command")(function* (flags) {
      const stdio = yield* Stdio.Stdio;
      const json = flags.clear
        ? null
        : (yield* stdio.stdinIsTerminal)
          ? ""
          : yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString);
      if (json?.trim() === "") {
        const usage = `Redirect a credentials file into the command.\n${example(flags.kind, flags.botId)}`;
        return yield* new CliError.UserError({
          cause: new BotConnectError({ message: usage }),
          userMessage: usage,
        });
      }
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: true });
      yield* storeBotConnection(flags.kind, flags.botId, json).pipe(
        Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
        Effect.mapError(
          (error) => new CliError.UserError({ cause: error, userMessage: error.message }),
        ),
      );
      yield* Console.log(flags.clear ? "Removed." : "Stored.");
    }),
  ),
);
