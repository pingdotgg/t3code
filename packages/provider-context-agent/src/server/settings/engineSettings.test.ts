import { assert, describe, it } from "@effect/vitest";
import type { ContextAgentAppSettingsCommand } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  contextAgentAppSettingsReaders as readers,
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

  it.effect("reads the memory settings in T3's names, keeping unknown codes out", () =>
    Effect.gen(function* () {
      const { client } = app();
      const memory = yield* Effect.all({
        conversation: readers.conversation(client, APP_URL),
        recall: readers.recall(client, APP_URL),
        embedding: readers.embedding(client, APP_URL),
        modelDownloads: readers.modelDownloads(client, APP_URL),
        interpretation: readers.interpretation(client, APP_URL),
        imports: readers.imports(client, APP_URL),
      });
      assert.deepEqual(memory, {
        conversation: { summaryStartPercent: 25 },
        recall: {
          crossProjectRecall: true,
          projects: [
            {
              id: "project-web",
              name: "web",
              root: "/Users/me/work/web",
              foundByOtherProjects: false,
            },
            {
              id: "project-api",
              name: "api",
              root: "/Users/me/work/api",
              foundByOtherProjects: true,
            },
            {
              id: "project-docs",
              name: "docs",
              root: "/Users/me/work/docs",
              foundByOtherProjects: true,
            },
          ],
        },
        embedding: {
          mode: "auto",
          runner: { _tag: "Local", mode: "gpu", device: "cpu" },
          nextMode: "gpu",
          webGpu: {
            _tag: "Unavailable",
            checkedAt: "2026-11-12T10:53:25.370Z",
            failure: "noDevice",
          },
          unindexed: 12,
          repair: {
            status: "completed",
            repairedEdges: 4,
            suppressedEdges: 2,
            retiredTopics: 1,
            error: null,
          },
        },
        modelDownloads: [
          {
            _tag: "Downloading",
            purpose: "rerank",
            model: "onnx-community/rerank-model",
            loadedBytes: 120000000,
            totalBytes: 300000000,
            secondsLeft: 95,
          },
          { _tag: "Failed", purpose: "gpuCheck", model: "onnx-community/embedding-model" },
        ],
        interpretation: { failed: 3 },
        imports: {
          watching: true,
          interpret: true,
          sources: [
            {
              source: "claudeCode",
              root: "/Users/me/.claude/projects",
              transcripts: 742,
              migrated: 698,
              nodes: 245933,
              failed: 2,
            },
            {
              source: "codex",
              root: "/Users/me/.codex/sessions",
              transcripts: 40,
              migrated: 40,
              nodes: 9120,
              failed: 0,
            },
          ],
          unplaced: [
            {
              folder: "/Users/me/Library/Application Support/context-agent",
              reason: "overlapsAppStorage",
              transcripts: 7,
            },
            { folder: "/Users/me/work/gone", reason: "other", transcripts: 1 },
          ],
          failures: [
            {
              source: "claudeCode",
              path: "/Users/me/.claude/projects/web/a.jsonl",
              reasons: ["permissionDenied", "badFormat"],
            },
            // Text an older app stored can hold paths, so none of it is passed on.
            { source: "codex", path: "/Users/me/.codex/sessions/b.jsonl.zst", reasons: ["other"] },
          ],
          unindexed: 0,
          activity: {
            _tag: "Finished",
            checked: 742,
            total: 742,
            written: 27,
            failed: 2,
            startedAt: "2026-12-07T06:08:46.729Z",
            finishedAt: "2026-12-07T06:08:58.876Z",
          },
          watch: { _tag: "Retrying", attempt: 2, of: 5 },
        },
      });
    }),
  );

  it.effect("sends each memory change to the app and names the part it changed", () =>
    Effect.gen(function* () {
      const commands: ReadonlyArray<ContextAgentAppSettingsCommand> = [
        { _tag: "SetSummaryStart", percent: 30 },
        { _tag: "SetCrossProjectRecall", enabled: false },
        { _tag: "SetProjectFoundByOthers", projectId: "project-web", found: true },
        { _tag: "SetEmbeddingMode", mode: "cpu" },
        { _tag: "CheckWebGpu" },
        { _tag: "RetryModelDownload", purpose: "gpuCheck" },
        { _tag: "RetryInterpretation" },
        { _tag: "RunImport" },
        { _tag: "SetImportWatch", enabled: false },
        { _tag: "RestartImportWatch" },
        { _tag: "SetImportInterpret", interpret: false },
      ];
      const results = yield* Effect.forEach(commands, (command) => run(command));
      assert.deepEqual(
        results.map(({ exit }): string => (Exit.isSuccess(exit) ? exit.value : "refused")),
        [
          "conversation",
          "recall",
          "recall",
          "embedding",
          "embedding",
          "modelDownloads",
          "interpretation",
          "imports",
          "imports",
          "imports",
          "imports",
        ],
      );
      assert.deepEqual(
        results.flatMap(({ sent }) => sent),
        [
          {
            method: "POST",
            path: "/api/settings/conversation",
            body: { summaryStartPercent: 30 },
          },
          { method: "POST", path: "/api/settings/recall", body: { crossProjectRecall: false } },
          {
            method: "POST",
            path: "/api/projects/project-web",
            body: { crossRecallExcluded: false },
          },
          {
            method: "POST",
            path: "/api/settings/embedding",
            body: { _tag: "choose", choice: "cpu" },
          },
          { method: "POST", path: "/api/settings/embedding", body: { _tag: "check" } },
          {
            method: "POST",
            path: "/api/settings/model-downloads/retry",
            body: { purpose: "gpu-check" },
          },
          // The app's retry takes no body.
          { method: "POST", path: "/api/settings/interpretation/retry" },
          { method: "POST", path: "/api/settings/imports", body: { _tag: "run" } },
          { method: "POST", path: "/api/settings/imports", body: { _tag: "disable" } },
          { method: "POST", path: "/api/settings/imports", body: { _tag: "restart_watch" } },
          {
            method: "POST",
            path: "/api/settings/imports",
            body: { _tag: "interpret", interpret: false },
          },
        ],
      );
    }),
  );

  it.effect(
    "reads Kagi without its key, and a keychain the app cannot read as Kagi's own state",
    () =>
      Effect.gen(function* () {
        const kagi = (answer?: { readonly status: number; readonly body: object }) =>
          Effect.exit(
            readers.kagi(
              app(answer === undefined ? {} : { routes: { "/api/settings/kagi": answer } }).client,
              APP_URL,
            ),
          );
        assert.deepEqual(yield* kagi(), Exit.succeed({ _tag: "KeyRegistered", enabled: false }));
        assert.deepEqual(
          yield* kagi({ status: 200, body: { keyRegistered: false, enabled: false } }),
          Exit.succeed({ _tag: "NoKey" }),
        );
        assert.deepEqual(
          yield* kagi({ status: 500, body: { error: "keychain_failed", reason: "get" } }),
          Exit.succeed({ _tag: "KeychainUnavailable" }),
        );
        // Any other refusal is the app's, as for every other part.
        const unsaved = yield* kagi({ status: 500, body: { error: "settings_failed" } });
        assert.isTrue(Exit.isFailure(unsaved));
      }),
  );

  it.effect("sends Kagi's changes, and a key only to an app on this machine", () =>
    Effect.gen(function* () {
      const commands: ReadonlyArray<ContextAgentAppSettingsCommand> = [
        { _tag: "RegisterKagiKey", key: "kagi-key" },
        { _tag: "SetKagiEnabled", enabled: true },
        { _tag: "SetKagiEnabled", enabled: false },
        { _tag: "RemoveKagiKey" },
      ];
      const results = yield* Effect.forEach(commands, (command) => run(command));
      assert.deepEqual(
        results.map(({ exit }): string => (Exit.isSuccess(exit) ? exit.value : "refused")),
        ["kagi", "kagi", "kagi", "kagi"],
      );
      assert.deepEqual(
        results.flatMap(({ sent }) => sent),
        [
          {
            method: "POST",
            path: "/api/settings/kagi",
            body: { _tag: "register", key: "kagi-key" },
          },
          { method: "POST", path: "/api/settings/kagi", body: { _tag: "enable" } },
          { method: "POST", path: "/api/settings/kagi", body: { _tag: "disable" } },
          { method: "POST", path: "/api/settings/kagi", body: { _tag: "remove" } },
        ],
      );

      const { client, sent } = app();
      const remote = yield* Effect.flip(
        runContextAgentAppSettingsCommand(client, "http://10.0.0.2:5173", {
          _tag: "RegisterKagiKey",
          key: "kagi-key",
        }),
      );
      assert.strictEqual(remote.reason, "not_loopback");
      assert.deepEqual(sent, []);
      // Turning Kagi off carries no key, so it goes to an app anywhere.
      yield* runContextAgentAppSettingsCommand(client, "http://10.0.0.2:5173", {
        _tag: "SetKagiEnabled",
        enabled: false,
      });
      assert.lengthOf(sent, 1);

      const noKey = app({ answer: { status: 409, body: { error: "kagi_key_required" } } });
      const refusal = yield* Effect.flip(
        runContextAgentAppSettingsCommand(noKey.client, APP_URL, {
          _tag: "SetKagiEnabled",
          enabled: true,
        }),
      );
      assert.strictEqual(refusal.message, "Register a Kagi API key first.");
    }),
  );

  it.effect("reads image generation and a Claude conversation's consent, unchosen as off", () =>
    Effect.gen(function* () {
      const image = (body?: object) =>
        readers.image(
          app(
            body === undefined ? {} : { routes: { "/api/settings/image": { status: 200, body } } },
          ).client,
          APP_URL,
        );
      assert.deepEqual(yield* image(), { enabled: true, claudeConsent: "ask" });
      assert.deepEqual(
        yield* image({
          imageGenerationEnabled: false,
          crossProviderMediaConsent: { version: 1, pairs: {} },
        }),
        { enabled: false, claudeConsent: "disabled" },
      );
    }),
  );

  it.effect("sends image generation's switch and the Claude consent as the app's commands", () =>
    Effect.gen(function* () {
      const commands: ReadonlyArray<ContextAgentAppSettingsCommand> = [
        { _tag: "SetImageGeneration", enabled: true },
        { _tag: "SetClaudeImageConsent", consent: "always" },
      ];
      const results = yield* Effect.forEach(commands, (command) => run(command));
      assert.deepEqual(
        results.map(({ exit }): string => (Exit.isSuccess(exit) ? exit.value : "refused")),
        ["image", "image"],
      );
      assert.deepEqual(
        results.flatMap(({ sent }) => sent),
        [
          {
            method: "POST",
            path: "/api/settings/image",
            body: { _tag: "image_generation", enabled: true },
          },
          {
            method: "POST",
            path: "/api/settings/image",
            body: { _tag: "cross_provider_media", mode: "always" },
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
