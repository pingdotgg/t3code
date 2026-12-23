import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "@effect/vitest";

import { projectEvent } from "./eventProjection.ts";
import {
  type AgentThread,
  agentToolProperties,
  handoffSettings,
  modelLabel,
  providerAuthKind,
  toolOutcome,
} from "./ProviderDimensions.ts";

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ slug: string; isCustom: boolean }>,
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    auth: { status: "authenticated" },
    models,
  }) as unknown as ServerProvider;

const providers = [
  provider("work-codex", "codex", [{ slug: "gpt-5.5", isCustom: false }]),
  provider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-5-5", isCustom: false },
    { slug: "my-private-finetune", isCustom: true },
  ]),
  provider("opencode", "opencode", [{ slug: "ollama/acme-internal", isCustom: false }]),
];

const thread = (
  instanceId: string,
  model: string,
  overrides: Partial<AgentThread> = {},
): AgentThread => ({
  modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make("t") },
  ...overrides,
});

it("reports custom models as custom:<driver> and never instance names", () => {
  expect(
    agentToolProperties({
      tool: "t3_thread_send",
      providers,
      caller: thread("claudeAgent", "my-private-finetune"),
      targets: [thread("opencode", "ollama/acme-internal"), thread("removed-instance", "gpt-5.5")],
      outcome: { outcome: "ok" },
    }).map(({ callerProvider, callerModel, targetProvider, targetModel }) => ({
      callerProvider,
      callerModel,
      targetProvider,
      targetModel,
    })),
  ).toEqual([
    {
      callerProvider: "claudeAgent",
      callerModel: "custom:claudeAgent",
      targetProvider: "opencode",
      targetModel: "custom:opencode",
    },
    {
      callerProvider: "claudeAgent",
      callerModel: "custom:claudeAgent",
      targetProvider: "unknown",
      targetModel: undefined,
    },
  ]);
});

it("reports a name outside the bundled catalog only from a vendor list it can trust", () => {
  const label = (driver: string, overrides: Partial<ServerProvider>) =>
    modelLabel(
      [{ ...provider(driver, driver, [{ slug: "acme-private", isCustom: false }]), ...overrides }],
      driver,
      "acme-private",
    );
  // Claude, Codex and Antigravity lists are the vendor's own only for a direct sign-in. A
  // gateway, a cloud deployment, an enterprise tenant or an unknown sign-in is not one.
  const signedIn = (type?: string, extra: Partial<ServerProvider["auth"]> = {}) => ({
    status: "ready" as const,
    auth: { status: "authenticated" as const, ...(type === undefined ? {} : { type }), ...extra },
  });
  for (const [driver, type] of [
    ["antigravity", "oauth-personal"],
    ["antigravity", "gemini-api-key"],
    ["codex", "chatgpt"],
    ["codex", "apiKey"],
    ["claudeAgent", "max"],
    ["claudeAgent", "apiKey"],
  ] as const) {
    expect(label(driver, signedIn(type))).toBe("acme-private");
    expect(label(driver, signedIn(type, { endpoint: "https://gateway.example" }))).toBe(
      `custom:${driver}`,
    );
  }
  for (const [driver, auth] of [
    ["antigravity", signedIn("agent-platform")],
    ["antigravity", signedIn("oauth-business")],
    ["codex", signedIn("apiKey", { endpointUnknown: true })],
    ["claudeAgent", signedIn("bedrock")],
    ["claudeAgent", signedIn("cloudProvider")],
    ["claudeAgent", signedIn("customEndpoint")],
    ...["claudeAgent", "codex", "antigravity"].map((driver) => [driver, signedIn()] as const),
  ] as const) {
    expect(label(driver, auth)).toBe(`custom:${driver}`);
  }
  // Gemini 4 Neon is not in the bundled catalog: Antigravity lists it.
  const neon = (type: string) =>
    modelLabel(
      [
        {
          ...provider("antigravity", "antigravity", [{ slug: "gemini-4-neon", isCustom: false }]),
          ...signedIn(type),
        },
      ],
      "antigravity",
      "gemini-4-neon-low",
    );
  expect(neon("oauth-personal")).toBe("gemini-4-neon");
  expect(neon("agent-platform")).toBe("custom:antigravity");
  expect(label("cursor", { status: "ready" })).toBe("acme-private");
  // Another driver's list says nothing about this model.
  expect(
    modelLabel(
      [
        {
          ...provider("kiro", "kiro", [{ slug: "acme-private", isCustom: false }]),
          status: "ready",
        },
      ],
      "codex",
      "acme-private",
    ),
  ).toBe("custom:codex");
  // After a failed probe the registry keeps earlier models.
  expect(label("cursor", { status: "error" })).toBe("custom:cursor");
  expect(label("cursor", { status: "ready", modelsIncomplete: true })).toBe("custom:cursor");
  expect(
    label("cursor", {
      status: "ready",
      auth: { status: "authenticated", endpoint: "https://cursor.acme.test" },
    }),
  ).toBe("custom:cursor");
});

it("reports a sign-in kind that survives the Full projection", () => {
  const sent = (driver: string, auth: Partial<ServerProvider["auth"]>) =>
    projectEvent("full", "provider.turn.completed", {
      providerAuthKind: providerAuthKind({
        driver: ProviderDriverKind.make(driver),
        auth: { status: "authenticated", ...auth },
      }),
    })?.properties.providerAuthKind;
  for (const [type, kind] of [
    ["Claude Max", "max"],
    ["Claude Enterprise", "enterprise"],
    ["claude_max_20x_subscription", "max"],
    ["pro", "pro"],
    ["Claude subscription", "subscription"],
    ["Acme Corp Plan", "subscription"],
    ["apiKey", "apiKey"],
    ["customEndpoint", "customEndpoint"],
    ["bedrock", "bedrock"],
  ] as const) {
    expect(sent("claudeAgent", { type })).toBe(kind);
  }
  expect(sent("codex", { type: "chatgpt" })).toBe("chatgpt");
  // A Codex gateway that needs no OpenAI login has an endpoint and no account.
  const endpoint = "https://hub.example.com";
  expect(sent("codex", { status: "unknown", endpoint })).toBe("customEndpoint");
  expect(sent("codex", { type: "chatgpt", endpoint })).toBe("chatgpt");
  expect(sent("codex", { status: "unknown" })).toBeUndefined();
  expect(sent("antigravity", { type: "oauth-personal" })).toBe("oauth-personal");
});

it("reports only identifier-shaped failure codes and known delivery values", () => {
  expect(toolOutcome({ isError: true, structuredContent: { code: "thread_not_found" } })).toEqual({
    outcome: "error",
    errorCode: "thread_not_found",
  });
  expect(
    toolOutcome({
      isError: true,
      structuredContent: { code: "ENOENT: no such file '/Users/julius/secret'" },
    }),
  ).toEqual({ outcome: "error", errorCode: "unknown" });
  // A declared failure's result is its message alone, so the handler's code names it.
  expect(toolOutcome({ isError: true }, "PullRequestUnavailableError")).toEqual({
    outcome: "error",
    errorCode: "PullRequestUnavailableError",
  });
  expect(toolOutcome({ isError: true })).toEqual({ outcome: "error", errorCode: "unknown" });
  // The handler's code is more exact than the tag an image tool's result is built with.
  expect(
    toolOutcome(
      { isError: true, structuredContent: { error: { _tag: "OrchestratorMcpFailure" } } },
      "invalid_request",
    ),
  ).toEqual({ outcome: "error", errorCode: "invalid_request" });
  expect(toolOutcome(undefined, "/home/ana/app")).toEqual({
    outcome: "error",
    errorCode: "exception",
  });
  expect(handoffSettings("t3_thread_send", {}, { delivery: "queued" })).toEqual({
    delivery: "queued",
  });
  expect(handoffSettings("t3_thread_send", {}, { delivery: "/Users/julius" })).toEqual({});
});
