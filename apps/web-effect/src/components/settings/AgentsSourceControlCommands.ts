import { Command, Component, Query } from "effect/ui";
import {
  IssueTrackerBindProjectInput,
  IssueTrackerConnectInput,
  IssueTrackerConnectionList,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { Outcome, outcome } from "./AgentsCommands.ts";
import { AgentsSourceControlTag } from "../../domain/settings/AgentsModel.ts";
import {
  AgentsIssueTrackersTag,
  AgentsSignInPrompt,
  AgentsSourceControlPatch,
  AgentsSourceControlSettings,
  AgentsSourceControlSettingsTag,
} from "../../domain/settings/AgentsSourceControlModel.ts";

export class GetSourceControlSettings extends Query.Service<GetSourceControlSettings>()(
  "settings-agents/GetSourceControlSettings",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentsSourceControlSettings,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsSourceControlSettingsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () =>
        api.sourceControlSettings.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class GetIssueTrackers extends Query.Service<GetIssueTrackers>()(
  "settings-agents/GetIssueTrackers",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: IssueTrackerConnectionList,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsIssueTrackersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () =>
        api.issueTrackers.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}

export class SaveSourceControlSettings extends Command.Service<SaveSourceControlSettings>()(
  "settings-agents/SaveSourceControlSettings",
  {
    args: { patch: AgentsSourceControlPatch },
    success: Outcome,
    mode: "queue",
    invalidates: () => [AgentsSourceControlSettingsTag, AgentsSourceControlTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => outcome(api.saveSourceControlSettings(patch));
    }),
  );
}

export class StartSourceControlSignIn extends Command.Service<StartSourceControlSignIn>()(
  "settings-agents/StartSourceControlSignIn",
  {
    args: { provider: Schema.String, host: Schema.String },
    success: Schema.Struct({
      prompt: Schema.NullOr(AgentsSignInPrompt),
      error: Schema.NullOr(Schema.String),
    }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) =>
        api.startSourceControlSignIn(input).pipe(
          Effect.map((prompt) => ({ prompt, error: null })),
          Effect.catch((error) =>
            Effect.succeed({
              prompt: null,
              error: SettingsAgentsApi.settingsAgentsErrorText(error),
            }),
          ),
        );
    }),
  );
}

export class WaitSourceControlSignIn extends Command.Service<WaitSourceControlSignIn>()(
  "settings-agents/WaitSourceControlSignIn",
  {
    args: { provider: Schema.String, host: Schema.String },
    success: Outcome,
    invalidates: () => [AgentsSourceControlSettingsTag, AgentsSourceControlTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) => outcome(api.waitSourceControlSignIn(input));
    }),
  );
}

export class CancelSourceControlSignIn extends Command.Service<CancelSourceControlSignIn>()(
  "settings-agents/CancelSourceControlSignIn",
  { args: { provider: Schema.String, host: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) =>
        api.cancelSourceControlSignIn(input).pipe(Effect.ignore, Effect.as(Component.noop));
    }),
  );
}

export class CopySourceControlText extends Command.Service<CopySourceControlText>()(
  "settings-agents/CopySourceControlText",
  { args: { text: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ text }) => api.copyText(text).pipe(Effect.ignore, Effect.as(Component.noop));
    }),
  );
}

export class ConnectIssueTracker extends Command.Service<ConnectIssueTracker>()(
  "settings-agents/ConnectIssueTracker",
  {
    args: { input: IssueTrackerConnectInput },
    success: Outcome,
    invalidates: () => [AgentsIssueTrackersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ input }) => outcome(api.connectIssueTracker(input));
    }),
  );
}

export class BindIssueTrackerProject extends Command.Service<BindIssueTrackerProject>()(
  "settings-agents/BindIssueTrackerProject",
  {
    args: { input: IssueTrackerBindProjectInput },
    success: Outcome,
    mode: "queue",
    invalidates: () => [AgentsIssueTrackersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ input }) => outcome(api.bindIssueTrackerProject(input));
    }),
  );
}
