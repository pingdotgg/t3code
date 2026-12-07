import { assert, describe, it } from "@effect/vitest";
import type { ContextAgentAppSettingsCommand } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  readContextAgentGoalSettings,
  runContextAgentAppSettingsCommand,
} from "./engineSettings.ts";
import recorded from "./fixtures/appSettings.json" with { type: "json" };

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body?: object;
}

const APP_URL = "http://127.0.0.1:5173/";

/** The app answering reads as the fixture recorded them, and every change with `answer`. */
const app = (
  input: {
    readonly routes?: Readonly<Record<string, { readonly status: number; readonly body: object }>>;
    readonly answer?: { readonly status: number; readonly body: object };
  } = {},
) => {
  const sent: Array<Sent> = [];
  const answers: Readonly<Record<string, { readonly status: number; readonly body: object }>> = {
    ...recorded,
    ...input.routes,
  };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      const path = `${url.pathname}${url.search}`;
      const text =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      sent.push({
        method: request.method,
        path,
        ...(text === "" ? {} : { body: JSON.parse(text) }),
      });
      const { status, body } = (request.method === "GET" ? answers[path] : undefined) ??
        input.answer ?? { status: 200, body: {} };
      return HttpClientResponse.fromWeb(request, Response.json(body, { status }));
    }),
  );
  return { client, sent };
};

const run = (command: ContextAgentAppSettingsCommand, answer?: { status: number; body: object }) =>
  Effect.gen(function* () {
    const { client, sent } = app(answer === undefined ? {} : { answer });
    const exit = yield* Effect.exit(runContextAgentAppSettingsCommand(client, APP_URL, command));
    return { exit, sent };
  });

describe("context-agent app settings", () => {
  it.effect("reads how the app runs Goals, with only the projects it shows in order", () =>
    Effect.gen(function* () {
      const { client } = app();
      const goals = yield* readContextAgentGoalSettings(client, APP_URL);
      assert.deepEqual(goals, {
        concurrency: 2,
        effectiveConcurrency: 2,
        concurrencyLimit: 32,
        projectOrder: [
          { id: "project-web", name: "web", root: "/Users/me/work/web" },
          { id: "project-api", name: "api", root: "/Users/me/work/api" },
          { id: "project-docs", name: "docs", root: "/Users/me/work/docs" },
        ],
        roleModels: {
          planner: {
            provider: "openai-compatible",
            account: "endpoint-1",
            model: "qwen",
            reasoningEffort: "medium",
          },
          executor: null,
          verifier: {
            provider: "anthropic",
            account: "anthropic-profile-1",
            model: "claude-fable-5-2",
            reasoningEffort: "medium",
          },
        },
        skillRouterModel: {
          provider: "openai-compatible",
          account: "endpoint-1",
          model: "qwen-mini",
          reasoningEffort: "none",
        },
        improvementModel: null,
      });
    }),
  );

  it.effect("a subscription's model without an account reads as the selected account", () =>
    Effect.gen(function* () {
      const { client } = app({
        routes: {
          "/api/settings/improvement-model": {
            status: 200,
            body: { model: { provider: "openai", model: "gpt-5.5", reasoningEffort: "high" } },
          },
        },
      });
      const goals = yield* readContextAgentGoalSettings(client, APP_URL);
      assert.deepEqual(goals.improvementModel, {
        provider: "openai",
        account: null,
        model: "gpt-5.5",
        reasoningEffort: "high",
      });
    }),
  );

  it.effect("a read the app refuses fails the whole read", () =>
    Effect.gen(function* () {
      const { client } = app({
        routes: { "/api/settings/skill-router": { status: 503, body: {} } },
      });
      const failure = yield* Effect.flip(readContextAgentGoalSettings(client, APP_URL));
      assert.strictEqual(failure.reason, "refused");
    }),
  );

  it.effect("sends each change to the app as the app names it", () =>
    Effect.gen(function* () {
      const commands: ReadonlyArray<ContextAgentAppSettingsCommand> = [
        { _tag: "SetConcurrency", concurrency: 4 },
        { _tag: "SetConcurrency", concurrency: null },
        { _tag: "MoveProject", projectId: "project-docs", before: "project-web" },
        {
          _tag: "SetRoleModel",
          role: "executor",
          selection: {
            provider: "openai",
            account: null,
            model: "gpt-5.5",
            reasoningEffort: "low",
          },
        },
        { _tag: "SetSkillRouterModel", selection: null },
        {
          _tag: "SetImprovementModel",
          selection: {
            provider: "anthropic",
            account: "anthropic-profile-1",
            model: "claude-fable-5-2",
            reasoningEffort: "high",
          },
        },
      ];
      const results = yield* Effect.forEach(commands, (command) => run(command));
      // Every one of them changes how Goals run.
      assert.deepEqual(
        results.map(({ exit }): string => (Exit.isSuccess(exit) ? exit.value : "refused")),
        commands.map(() => "goals"),
      );
      assert.deepEqual(
        results.flatMap(({ sent }) => sent),
        [
          {
            method: "POST",
            path: "/api/settings/kanban",
            body: { _tag: "SetConcurrency", concurrency: 4 },
          },
          {
            method: "POST",
            path: "/api/settings/kanban",
            body: { _tag: "SetConcurrency", concurrency: null },
          },
          {
            method: "POST",
            path: "/api/settings/kanban",
            body: { _tag: "MoveProject", projectId: "project-docs", before: "project-web" },
          },
          {
            method: "POST",
            path: "/api/settings/kanban",
            // The selected account is the app's own choice: no account is named.
            body: {
              _tag: "SetRoleModel",
              role: "executor",
              selection: { provider: "openai", model: "gpt-5.5", reasoningEffort: "low" },
            },
          },
          { method: "POST", path: "/api/settings/skill-router", body: { model: null } },
          {
            method: "POST",
            path: "/api/settings/improvement-model",
            body: {
              model: {
                provider: "anthropic",
                account: "anthropic-profile-1",
                model: "claude-fable-5-2",
                reasoningEffort: "high",
              },
            },
          },
        ],
      );
    }),
  );

  it.effect("an endpoint's model without its endpoint is refused before reaching the app", () =>
    Effect.gen(function* () {
      const { exit, sent } = yield* run({
        _tag: "SetSkillRouterModel",
        selection: {
          provider: "openai-compatible",
          account: null,
          model: "qwen",
          reasoningEffort: "none",
        },
      });
      assert.deepEqual(sent, []);
      assert.strictEqual(exit._tag, "Failure");
    }),
  );

  it.effect("says why the app refused a change", () =>
    Effect.gen(function* () {
      const { client } = app({
        answer: { status: 409, body: { error: "role_model_unavailable" } },
      });
      const failure = yield* Effect.flip(
        runContextAgentAppSettingsCommand(client, APP_URL, {
          _tag: "SetRoleModel",
          role: "planner",
          selection: null,
        }),
      );
      assert.strictEqual(failure.reason, "refused");
      assert.strictEqual(
        failure.message,
        "The context-agent app cannot run this model. Check that its provider is signed in and that the model and effort are right.",
      );
    }),
  );
});
