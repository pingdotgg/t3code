import { SLACK_DEFAULT_COMMAND } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlClient from "effect/sql/SqlClient";
import type { HttpClient } from "effect/http";

import * as ServerConfig from "../config.ts";
import type * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SlackActivity from "./SlackActivity.ts";
import * as SlackDirectory from "./SlackDirectory.ts";
import * as SlackEventSourceHttp from "./SlackEventSourceHttp.ts";
import * as SlackFixture from "./SlackFixture.ts";
import { SlackEventSource, SlackGateway } from "./SlackGateway.ts";
import * as SlackGatewayCli from "./SlackGatewayCli.ts";
import * as SlackLocalState from "./SlackLocalState.ts";
import * as SlackReads from "./SlackReads.ts";
import * as SlackSearchBudget from "./SlackSearchBudget.ts";
import * as SlackSender from "./SlackSender.ts";
import * as SlackService from "./SlackService.ts";
import * as SlackStore from "./SlackStore.ts";
import * as SlackWriter from "./SlackWriter.ts";

export const SLACK_FIXTURE_ENV = "T3CODE_DEV_SLACK_FIXTURE";

const decodeFixture = Schema.decodeUnknownOption(SlackFixture.SlackFixtureState);
const fixtureConfig = Config.option(Config.String(SLACK_FIXTURE_ENV));

export const layer: Layer.Layer<
  SlackService.SlackService | SlackWriter.SlackWriter | SlackStore.SlackStore,
  never,
  | SqlClient.SqlClient
  | ServerConfig.ServerConfig
  | ServerSettingsService
  | ProcessRunner.ProcessRunner
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
> = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettingsService;
    // Settings subscriptions emit edits only and can queue them while the layer builds.
    const settingsChanges = yield* settings.subscribeChanges;
    const command = settings.getSettings.pipe(
      Effect.map((current) => current.slack.command),
      Effect.catchTags({
        ServerSettingsError: (cause) =>
          Effect.logWarning("Failed to read the Slack command setting", { cause }).pipe(
            Effect.as(SLACK_DEFAULT_COMMAND),
          ),
      }),
    );
    const initialCommand = yield* command;

    const configuredFixture = yield* fixtureConfig.pipe(
      Effect.catch(() =>
        Effect.logWarning(`Ignoring invalid ${SLACK_FIXTURE_ENV}`).pipe(Effect.as(Option.none())),
      ),
    );
    const fixture =
      config.devUrl === undefined
        ? Option.none()
        : Option.flatMap(configuredFixture, decodeFixture);
    if (Option.isSome(configuredFixture)) {
      if (config.devUrl === undefined) {
        yield* Effect.logWarning(`Ignoring ${SLACK_FIXTURE_ENV} outside dev`);
      } else if (Option.isSome(fixture)) {
        yield* Effect.logInfo(`Slack dev fixture: ${fixture.value}`);
      } else {
        yield* Effect.logWarning(`Ignoring invalid ${SLACK_FIXTURE_ENV}`);
      }
    }

    const ports = Option.isSome(fixture)
      ? SlackFixture.layer(fixture.value)
      : Layer.mergeAll(
          Layer.effect(SlackGateway, SlackGatewayCli.make({ command })),
          Layer.effect(SlackEventSource, SlackEventSourceHttp.make),
          SlackWriter.layer({ command }),
        );
    const readsAndActivity = Layer.merge(
      Layer.effect(SlackReads.SlackReads, SlackReads.make),
      Layer.effect(SlackActivity.SlackActivity, SlackActivity.make({ command })),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          SlackLocalState.layer,
          Layer.effect(SlackDirectory.SlackDirectory, SlackDirectory.make),
          Layer.effect(SlackSearchBudget.SlackSearchBudget, SlackSearchBudget.make),
        ),
      ),
      Layer.provide(ports),
      Layer.provide(SlackStore.layer),
    );
    const sender = Layer.effect(SlackSender.SlackSender, SlackSender.make).pipe(
      Layer.provide(readsAndActivity),
      Layer.provide(ports),
      Layer.provide(SlackStore.layer),
    );

    return Layer.effect(
      SlackService.SlackService,
      Effect.gen(function* () {
        const service = yield* SlackService.make;
        const activity = yield* SlackActivity.SlackActivity;
        yield* settingsChanges.pipe(
          Stream.map((current) => current.slack.command),
          Stream.prepend([initialCommand]),
          Stream.changes,
          Stream.drop(1),
          Stream.runForEach(() =>
            activity.restart.pipe(
              Effect.asVoid,
              Effect.catchDefect((cause) =>
                Effect.logWarning("Failed to restart the Slack connection", { cause }),
              ),
            ),
          ),
          Effect.forkScoped,
        );
        return service;
      }),
    ).pipe(
      Layer.provide(Layer.merge(readsAndActivity, sender)),
      Layer.merge(
        Layer.effect(SlackWriter.SlackWriter, Effect.service(SlackWriter.SlackWriter)).pipe(
          Layer.provide(ports),
        ),
      ),
      Layer.provideMerge(SlackStore.layer),
    );
  }),
);
