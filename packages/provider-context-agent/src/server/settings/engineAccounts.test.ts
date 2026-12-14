import { assert, describe, it } from "@effect/vitest";
import { ContextAgentAccountCommand, ContextAgentAccountCommandResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { readContextAgentAccounts, runContextAgentAccountCommand } from "./engineAccounts.ts";
import recorded from "./fixtures/accounts.json" with { type: "json" };

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly body?: object;
}

const LOOPBACK_APP = "http://127.0.0.1:5173/";

/**
 * The app answering reads as it answered them when the fixture was recorded, with `routes`
 * replacing some answers, and every other request with `answer`.
 */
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
      const text = Predicate.isTagged(request.body, "Uint8Array")
        ? new TextDecoder().decode(request.body.body)
        : "";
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

describe("context-agent accounts", () => {
  it.effect("reads the app's accounts, endpoints and default model as the app answers them", () =>
    Effect.gen(function* () {
      const { client } = app();
      const accounts = yield* readContextAgentAccounts(client, LOOPBACK_APP);
      assert.deepEqual(accounts.subscriptions, [
        {
          provider: "openai",
          accounts: [{ id: "openai-profile-1", label: "ChatGPT 1", selected: true }],
        },
        {
          provider: "anthropic",
          accounts: [{ id: "anthropic-profile-1", label: "Claude 1", selected: true }],
        },
      ]);
      assert.deepEqual(
        accounts.endpoints.map(({ id, label, baseUrl, hasApiKey, selected, models }) => ({
          id,
          label,
          baseUrl,
          hasApiKey,
          selected,
          models: models.map((model) => model.id),
        })),
        [
          {
            id: "endpoint-1",
            label: "Endpoint 1",
            baseUrl: "http://localhost:8080/v1",
            hasApiKey: false,
            selected: true,
            models: [
              "vllm/GLM-5.3-Flash-NVFP4",
              "vllm/Inkling-2-Mini-262k",
              "vllm/Inkling-2-Mini-1M",
            ],
          },
          {
            id: "endpoint-2",
            label: "Endpoint 2",
            baseUrl: "http://localhost:8081/v1",
            hasApiKey: true,
            selected: false,
            models: ["DR-Tulu2-4B", "claude-opus-5.5"],
          },
        ],
      );
      // Only the selection's own provider answers it; the subscriptions' catalogs answer null.
      assert.deepEqual(accounts.defaultModel, {
        provider: "openai-compatible",
        endpointId: "endpoint-1",
        model: "vllm/GLM-5.3-Flash-NVFP4",
        reasoningEffort: "default",
      });
      assert.strictEqual(accounts.defaultModelChoices.length, 5 + 15 + 3 + 2);
      assert.deepEqual(
        accounts.defaultModelChoices
          .filter((choice) => choice.provider === "openai-compatible")
          .map(({ endpointId, model }) => [endpointId, model]),
        [
          ["endpoint-1", "vllm/GLM-5.3-Flash-NVFP4"],
          ["endpoint-1", "vllm/Inkling-2-Mini-262k"],
          ["endpoint-1", "vllm/Inkling-2-Mini-1M"],
          ["endpoint-2", "DR-Tulu2-4B"],
          ["endpoint-2", "claude-opus-5.5"],
        ],
      );
      assert.isTrue(
        accounts.defaultModelChoices
          .filter((choice) => choice.provider !== "openai-compatible")
          .every((choice) => choice.endpointId === null),
      );
    }),
  );

  it.effect("a signed-out subscription still lists its accounts but offers no default model", () =>
    Effect.gen(function* () {
      const { client } = app({
        routes: {
          "/api/models?provider=anthropic": { status: 401, body: { error: "login_required" } },
        },
      });
      const accounts = yield* readContextAgentAccounts(client, LOOPBACK_APP);
      assert.lengthOf(accounts.subscriptions[1]?.accounts ?? [], 1);
      assert.isFalse(
        accounts.defaultModelChoices.some((choice) => choice.provider === "anthropic"),
      );
      assert.strictEqual(accounts.defaultModelChoices.length, 5 + 3 + 2);
    }),
  );

  it.effect("an app that does not answer its accounts is unreachable", () =>
    Effect.gen(function* () {
      const silent = HttpClient.make(() => Effect.die("connection refused"));
      const error = yield* readContextAgentAccounts(silent, LOOPBACK_APP).pipe(Effect.flip);
      assert.strictEqual(error.reason, "unreachable");
    }),
  );

  it.effect("filters and removes legacy T3 Providers bridge endpoints", () =>
    Effect.gen(function* () {
      const { client, sent } = app({
        routes: {
          "/api/accounts?provider=openai-compatible": {
            status: 200,
            body: {
              type: "compatible-endpoint",
              accounts: [
                ...(
                  recorded["/api/accounts?provider=openai-compatible"].body as {
                    accounts: Array<object>;
                  }
                ).accounts,
                {
                  id: "bridge-1",
                  label: "T3 Providers",
                  baseUrl: "http://127.0.0.1:3774/api/context-agent/bridge/v1",
                  models: [
                    {
                      id: "claudeAgent/claude-opus-5-5",
                      contextWindow: 200000,
                      outputBudget: 16384,
                      toolCalling: true,
                    },
                  ],
                  hasApiKey: true,
                  selected: false,
                },
              ],
            },
          },
        },
      });
      const accounts = yield* readContextAgentAccounts(client, LOOPBACK_APP);
      assert.deepEqual(
        accounts.endpoints.map((endpoint) => endpoint.id),
        ["endpoint-1", "endpoint-2"],
      );
      assert.isFalse(
        accounts.defaultModelChoices.some((choice) => choice.endpointId === "bridge-1"),
      );
      assert.includeDeepMembers(sent, [
        {
          method: "POST",
          path: "/api/accounts",
          body: { provider: "openai-compatible", intent: "remove", accountId: "bridge-1" },
        },
      ]);
    }),
  );

  it.effect("skips /api/models for unselected compatible endpoints without models", () =>
    Effect.gen(function* () {
      const { client, sent } = app({
        routes: {
          "/api/accounts?provider=openai-compatible": {
            status: 200,
            body: {
              type: "compatible-endpoint",
              accounts: [
                ...(
                  recorded["/api/accounts?provider=openai-compatible"].body as {
                    accounts: Array<object>;
                  }
                ).accounts,
                {
                  id: "empty-unselected",
                  label: "Empty",
                  baseUrl: "http://localhost:9999/v1",
                  models: [],
                  hasApiKey: true,
                  selected: false,
                },
              ],
            },
          },
        },
      });
      yield* readContextAgentAccounts(client, LOOPBACK_APP);
      assert.isFalse(
        sent.some(
          (request) =>
            request.method === "GET" &&
            request.path === "/api/models?provider=openai-compatible&account=empty-unselected",
        ),
      );
    }),
  );
});

describe("context-agent account commands", () => {
  const changes: ReadonlyArray<readonly [ContextAgentAccountCommand, object]> = [
    [
      ContextAgentAccountCommand.cases.SelectAccount.make({
        provider: "anthropic",
        accountId: "p2",
      }),
      { provider: "anthropic", intent: "select", accountId: "p2" },
    ],
    [
      ContextAgentAccountCommand.cases.RenameAccount.make({
        provider: "openai-compatible",
        accountId: "e1",
        label: "Lab",
      }),
      { provider: "openai-compatible", intent: "rename", accountId: "e1", label: "Lab" },
    ],
    [
      ContextAgentAccountCommand.cases.RemoveAccount.make({ provider: "openai", accountId: "p1" }),
      { provider: "openai", intent: "remove", accountId: "p1" },
    ],
    [
      ContextAgentAccountCommand.cases.AddEndpoint.make({
        label: "Lab",
        baseUrl: "http://localhost:9000/v1",
        apiKey: null,
      }),
      {
        provider: "openai-compatible",
        intent: "create",
        label: "Lab",
        baseUrl: "http://localhost:9000/v1",
        apiKey: null,
      },
    ],
    [
      // Without a name, the app names the endpoint.
      ContextAgentAccountCommand.cases.AddEndpoint.make({
        baseUrl: "http://localhost:9000/v1",
        apiKey: null,
      }),
      {
        provider: "openai-compatible",
        intent: "create",
        baseUrl: "http://localhost:9000/v1",
        apiKey: null,
      },
    ],
    [
      ContextAgentAccountCommand.cases.ConnectEndpoint.make({
        endpointId: "e1",
        baseUrl: "http://localhost:9000/v1",
      }),
      {
        provider: "openai-compatible",
        intent: "connect",
        accountId: "e1",
        baseUrl: "http://localhost:9000/v1",
      },
    ],
    [
      ContextAgentAccountCommand.cases.SaveEndpointModel.make({
        endpointId: "e1",
        model: { id: "m", contextWindow: 131072, outputBudget: null, toolCalling: true },
      }),
      {
        provider: "openai-compatible",
        intent: "save-model",
        accountId: "e1",
        model: { id: "m", contextWindow: 131072, outputBudget: null, toolCalling: true },
      },
    ],
    [
      ContextAgentAccountCommand.cases.RemoveEndpointModel.make({ endpointId: "e1", modelId: "m" }),
      { provider: "openai-compatible", intent: "remove-model", accountId: "e1", modelId: "m" },
    ],
  ];

  it.effect("sends each change to the app's accounts as the app names it", () =>
    Effect.forEach(changes, ([command, body]) =>
      Effect.gen(function* () {
        const { client, sent } = app();
        const result = yield* runContextAgentAccountCommand(client, LOOPBACK_APP, command);
        assert.isTrue(ContextAgentAccountCommandResult.guards.Changed(result));
        assert.deepEqual(sent, [{ method: "POST", path: "/api/accounts", body }]);
      }),
    ),
  );

  it.effect("a new key goes only to an app on this machine", () =>
    Effect.gen(function* () {
      const command = ContextAgentAccountCommand.cases.ConnectEndpoint.make({
        endpointId: "e1",
        baseUrl: "http://localhost:9000/v1",
        apiKey: "sk-secret",
      });
      const remote = app();
      const refused = yield* runContextAgentAccountCommand(
        remote.client,
        "http://192.168.0.5:5173",
        command,
      ).pipe(Effect.flip);
      assert.strictEqual(refused.reason, "not_loopback");
      assert.deepEqual(remote.sent, []);
      // Removing a key carries none, so it may go anywhere.
      yield* runContextAgentAccountCommand(remote.client, "http://192.168.0.5:5173", {
        ...command,
        apiKey: null,
      });
      assert.deepInclude(remote.sent[0]?.body ?? {}, { apiKey: null });
      const local = app();
      yield* runContextAgentAccountCommand(local.client, LOOPBACK_APP, command);
      assert.deepInclude(local.sent[0]?.body ?? {}, { apiKey: "sk-secret" });
    }),
  );

  it.effect("a new endpoint's key goes only to an app on this machine", () =>
    Effect.gen(function* () {
      const command = ContextAgentAccountCommand.cases.AddEndpoint.make({
        baseUrl: "http://localhost:9000/v1",
        apiKey: "sk-secret",
      });
      const remote = app();
      const refused = yield* runContextAgentAccountCommand(
        remote.client,
        "http://192.168.0.5:5173",
        command,
      ).pipe(Effect.flip);
      assert.strictEqual(refused.reason, "not_loopback");
      assert.deepEqual(remote.sent, []);
      // An endpoint that needs no key may be registered anywhere.
      yield* runContextAgentAccountCommand(remote.client, "http://192.168.0.5:5173", {
        ...command,
        apiKey: null,
      });
      assert.deepInclude(remote.sent[0]?.body ?? {}, { intent: "create", apiKey: null });
    }),
  );

  it.effect("tests a model and reads the models an endpoint lists", () =>
    Effect.gen(function* () {
      const tested = app({ answer: { status: 200, body: { ok: true } } });
      const test = yield* runContextAgentAccountCommand(
        tested.client,
        LOOPBACK_APP,
        ContextAgentAccountCommand.cases.TestEndpointModel.make({ endpointId: "e1", modelId: "m" }),
      );
      assert.isTrue(ContextAgentAccountCommandResult.guards.Tested(test));
      assert.deepEqual(tested.sent[0]?.body, {
        provider: "openai-compatible",
        intent: "test",
        accountId: "e1",
        modelId: "m",
      });
      const listed = app({
        answer: {
          status: 200,
          body: {
            models: [{ id: "m", contextWindow: 32768, reasoning: { options: ["low", "high"] } }],
          },
        },
      });
      const discovered = yield* runContextAgentAccountCommand(
        listed.client,
        LOOPBACK_APP,
        ContextAgentAccountCommand.cases.DiscoverEndpointModels.make({ endpointId: "e1" }),
      );
      assert.deepEqual(
        discovered,
        ContextAgentAccountCommandResult.cases.Discovered.make({
          models: [{ id: "m", contextWindow: 32768, reasoning: { options: ["low", "high"] } }],
        }),
      );
    }),
  );

  it.effect("an endpoint's default model selects its endpoint first", () =>
    Effect.gen(function* () {
      const { client, sent } = app();
      yield* runContextAgentAccountCommand(
        client,
        LOOPBACK_APP,
        ContextAgentAccountCommand.cases.SelectDefaultModel.make({
          provider: "openai-compatible",
          endpointId: "endpoint-2",
          model: "vendor/model 1",
          reasoningEffort: "high",
        }),
      );
      assert.deepEqual(sent, [
        {
          method: "POST",
          path: "/api/accounts",
          body: { provider: "openai-compatible", intent: "select", accountId: "endpoint-2" },
        },
        {
          method: "POST",
          path: "/api/models/vendor%2Fmodel%201",
          body: { provider: "openai-compatible", reasoningEffort: "high" },
        },
      ]);
      const subscription = app();
      yield* runContextAgentAccountCommand(
        subscription.client,
        LOOPBACK_APP,
        ContextAgentAccountCommand.cases.SelectDefaultModel.make({
          provider: "anthropic",
          endpointId: null,
          model: "claude-opus-5-5",
          reasoningEffort: "high",
        }),
      );
      assert.deepEqual(
        subscription.sent.map(({ path }) => path),
        ["/api/models/claude-opus-5-5"],
      );
    }),
  );

  it.effect("says why the app refused a change", () =>
    Effect.gen(function* () {
      const { client } = app({ answer: { status: 409, body: { error: "oauth_profile_in_use" } } });
      const refused = yield* runContextAgentAccountCommand(
        client,
        LOOPBACK_APP,
        ContextAgentAccountCommand.cases.RemoveAccount.make({
          provider: "openai",
          accountId: "p1",
        }),
      ).pipe(Effect.flip);
      assert.deepEqual(
        { reason: refused.reason, message: refused.message },
        { reason: "refused", message: "This account is in use. Use another account first." },
      );
    }),
  );
});
