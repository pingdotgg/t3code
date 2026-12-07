/**
 * The context-agent app's own settings over its HTTP API (`/api/settings/*`): read into T3's
 * contract a part at a time, and changed by T3's settings commands. Nothing is kept here; every
 * answer is the app's.
 *
 * @module provider-context-agent/server/settings/engineSettings
 */
import {
  ContextAgentAccountProvider,
  type ContextAgentAppSettingsCommand,
  ContextAgentAppSettingsError,
  type ContextAgentGoalSettings,
  type ContextAgentModelSelection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { normalizeAppUrl } from "../status.ts";
import {
  acceptEngineAnswer,
  type EngineFailures,
  readEngineAnswer,
  sendToEngine,
} from "./engineHttp.ts";

/** The parts of the app's settings, each read on its own when the app announces its change. */
export type ContextAgentAppSettingsPart = "goals";

/** The app's `kanbanConcurrencyLimit`: the most cards it runs at once. */
const CONCURRENCY_LIMIT = 32;

/** The app's `ModelSelection`: a subscription's model may name its account; an endpoint's must. */
const EngineModelSelection = Schema.Struct({
  provider: ContextAgentAccountProvider,
  account: Schema.optionalKey(Schema.String),
  model: Schema.String,
  reasoningEffort: Schema.String,
});
type EngineModelSelection = typeof EngineModelSelection.Type;

const KanbanSettingsView = Schema.Struct({
  configured: Schema.NullOr(Schema.Int),
  effective: Schema.Int,
  projectOrder: Schema.Array(Schema.String),
  roleModels: Schema.Struct({
    planner: Schema.NullOr(EngineModelSelection),
    executor: Schema.NullOr(EngineModelSelection),
    verifier: Schema.NullOr(EngineModelSelection),
  }),
});

const ModelSettingView = Schema.Struct({ model: Schema.NullOr(EngineModelSelection) });

/** The projects the app shows; archived ones are left out. */
const ProjectsView = Schema.Array(
  Schema.Struct({ id: Schema.String, name: Schema.String, root: Schema.String }),
);

const settingsError = (reason: ContextAgentAppSettingsError["reason"], message: string) =>
  new ContextAgentAppSettingsError({ reason, message });

const failures: EngineFailures<ContextAgentAppSettingsError> = {
  unreachable: () => settingsError("unreachable", "The context-agent app did not answer."),
  refused: (message) => settingsError("refused", message),
};

const selectionFromEngine = (
  selection: EngineModelSelection | null,
): ContextAgentModelSelection | null =>
  selection === null
    ? null
    : {
        provider: selection.provider,
        account: selection.account ?? null,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
      };

const selectionToEngine = (
  selection: ContextAgentModelSelection | null,
): Effect.Effect<EngineModelSelection | null, ContextAgentAppSettingsError> => {
  if (selection === null) return Effect.succeed(null);
  const { account, ...rest } = selection;
  if (account !== null) return Effect.succeed({ ...rest, account });
  // The app runs an endpoint's model only on the endpoint it names.
  return selection.provider === "openai-compatible"
    ? Effect.fail(settingsError("refused", "Choose the endpoint the model is registered on."))
    : Effect.succeed(rest);
};

const get = <S extends Schema.Top & { readonly DecodingServices: never }>(
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  schema: S,
  path: string,
) =>
  sendToEngine(
    httpClient,
    HttpClientRequest.get(`${normalizeAppUrl(appUrl)}${path}`),
    failures,
  ).pipe(Effect.flatMap(readEngineAnswer(schema, failures)));

/** How the app runs Goals: card concurrency, project order, and its role and helper models. */
export const readContextAgentGoalSettings = Effect.fn("contextAgent.readGoalSettings")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
) {
  const [kanban, skillRouter, improvement, projects] = yield* Effect.all(
    [
      get(httpClient, appUrl, KanbanSettingsView, "/api/settings/kanban"),
      get(httpClient, appUrl, ModelSettingView, "/api/settings/skill-router"),
      get(httpClient, appUrl, ModelSettingView, "/api/settings/improvement-model"),
      get(httpClient, appUrl, ProjectsView, "/api/projects"),
    ],
    { concurrency: "unbounded" },
  );
  const byId = new Map(projects.map((project) => [project.id, project] as const));
  return {
    concurrency: kanban.configured,
    effectiveConcurrency: kanban.effective,
    concurrencyLimit: CONCURRENCY_LIMIT,
    // The order also keeps archived and removed projects, which are not shown.
    projectOrder: kanban.projectOrder.flatMap((id) => {
      const project = byId.get(id);
      return project === undefined ? [] : [{ id, name: project.name, root: project.root }];
    }),
    roleModels: {
      planner: selectionFromEngine(kanban.roleModels.planner),
      executor: selectionFromEngine(kanban.roleModels.executor),
      verifier: selectionFromEngine(kanban.roleModels.verifier),
    },
    skillRouterModel: selectionFromEngine(skillRouter.model),
    improvementModel: selectionFromEngine(improvement.model),
  } satisfies ContextAgentGoalSettings;
});

/**
 * Carries out one settings command in the app, answering the part of the settings it changed;
 * the change reaches clients as an update.
 */
export const runContextAgentAppSettingsCommand = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  command: ContextAgentAppSettingsCommand,
): Effect.Effect<ContextAgentAppSettingsPart, ContextAgentAppSettingsError> => {
  const post = (path: string, body: object) =>
    sendToEngine(
      httpClient,
      HttpClientRequest.post(`${normalizeAppUrl(appUrl)}${path}`).pipe(
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
      failures,
    ).pipe(Effect.flatMap(acceptEngineAnswer(failures)));
  const kanban = (body: object) => post("/api/settings/kanban", body);
  const model = (path: string, selection: ContextAgentModelSelection | null) =>
    Effect.flatMap(selectionToEngine(selection), (engine) => post(path, { model: engine }));
  const changed: Effect.Effect<void, ContextAgentAppSettingsError> = Match.valueTags(command, {
    SetConcurrency: ({ concurrency }) => kanban({ _tag: "SetConcurrency", concurrency }),
    MoveProject: ({ projectId, before }) => kanban({ _tag: "MoveProject", projectId, before }),
    SetRoleModel: ({ role, selection }) =>
      Effect.flatMap(selectionToEngine(selection), (engine) =>
        kanban({ _tag: "SetRoleModel", role, selection: engine }),
      ),
    SetSkillRouterModel: ({ selection }) => model("/api/settings/skill-router", selection),
    SetImprovementModel: ({ selection }) => model("/api/settings/improvement-model", selection),
  });
  return Effect.as(changed, "goals");
};
