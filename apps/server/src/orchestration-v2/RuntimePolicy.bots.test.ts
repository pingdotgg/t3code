import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  BotId,
  DEFAULT_BOT_OWNER_GATEWAY,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as BotThreads from "../bots/BotThreads.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { AntigravityProviderCapabilitiesV2 } from "./Adapters/AntigravityAdapterV2.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const antigravity = ProviderInstanceId.make("antigravity");
const capabilities = new Map<ProviderInstanceId, OrchestrationV2ProviderCapabilities>([
  [claude, ClaudeProviderCapabilitiesV2],
  [codex, CodexProviderCapabilitiesV2],
  [antigravity, AntigravityProviderCapabilitiesV2],
]);
const botThreadId = ThreadId.make("thread:bot");
const plainThreadId = ThreadId.make("thread:plain");

const thread = (id: ThreadId) =>
  ({
    id,
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  }) as OrchestrationV2AppThread;

/** A bot made since `ownerGateway` existed stores the default. */
const toolPolicy = {
  mcpServers: [],
  allow: ["Read"],
  deny: [],
  ownerGateway: DEFAULT_BOT_OWNER_GATEWAY,
};

const gateway = {
  name: "ops",
  mcpUrl: "https://gateway.example.test/mcp",
  tokenUrl: "https://gateway.example.test/oauth/token",
  clientId: "bot-client",
  subjectTokenType: "urn:example:asker-email",
  extraParams: [],
};

const layer = (
  enabled = true,
  withGateway = false,
  bot: Partial<BotThreads.BotThreadPolicy> = {},
) =>
  RuntimePolicy.layerEnforcingBotPolicy.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          RuntimePolicy.RuntimePolicyV2,
          RuntimePolicy.RuntimePolicyV2.of({
            resolve: ({ thread }) =>
              Effect.succeed(
                ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                  runtimeMode: thread.runtimeMode,
                  interactionMode: "default",
                  cwd: "/repo",
                }),
              ),
          }),
        ),
        Layer.mock(BotThreads.BotThreads)({
          askerForMessage: (_, id) =>
            Effect.succeed(
              id === "owner"
                ? BotThreads.T3_OWNER_ASKER
                : { channel: "team-relay", id: "other", displayName: "Visitor" },
            ),
          forThread: (threadId) =>
            Effect.succeed(
              threadId === botThreadId
                ? {
                    botId: BotId.make("bot-1"),
                    name: "Virginia",
                    kind: "personal" as const,
                    enabled,
                    toolPolicy,
                    instructions: "Answer briefly.",
                    rulesRev: 1,
                    runtimeMode: "approval-required" as const,
                    ...(withGateway ? { gateway } : {}),
                    ...bot,
                  }
                : undefined,
            ),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          get: (instanceId) =>
            Effect.succeed({
              getCapabilities: () => Effect.succeed(capabilities.get(instanceId)!),
            } as never),
        }),
      ),
    ),
  );

const resolve = (threadId: ThreadId, instanceId = claude, asker = "owner") =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    return yield* policy.resolve({
      thread: thread(threadId),
      messageId: MessageId.make(asker),
      modelSelection: { instanceId, model: "model" },
    });
  });

it.effect("leaves threads that are not a bot's alone", () =>
  Effect.gen(function* () {
    const policy = yield* resolve(plainThreadId);
    assert.strictEqual(policy.runtimeMode, "full-access");
    assert.isUndefined(policy.bot);
  }).pipe(Effect.provide(layer())),
);

it.effect("runs a bot's turn asking before writes, with its policy and instructions", () =>
  Effect.gen(function* () {
    const policy = yield* resolve(botThreadId);
    assert.strictEqual(policy.runtimeMode, "approval-required");
    assert.deepStrictEqual(policy.bot?.toolPolicy, toolPolicy);
    const instructions = policy.bot?.instructions ?? "";
    assert.include(instructions, "You are Virginia, a personal bot running in TruCode");
    assert.include(instructions, "t3_bot_skill_propose");
    assert.include(
      instructions,
      "use t3_bot_message_owner whenever you need to message your owner",
    );
    assert.notInclude(instructions, "bot_routines");
    assert.notInclude(instructions, "t3_bot_list");
    assert.isTrue(instructions.endsWith("## Your standing instructions\n\nAnswer briefly."));
    assert.notInclude(instructions, "## Your brain workspace");
  }).pipe(Effect.provide(layer())),
);

it.effect(
  "resolves the signed-in owner for each local turn without carrying their identity into another asker's prompt",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const relay = Layer.mock(TeamRelay.TeamRelay)({
        call: (method) =>
          Effect.sync(() => {
            assert.strictEqual(method, "teamrelay.whoami");
            calls++;
            return {
              personId: "private-id",
              email: "owner@example.test",
              orgRole: "member",
              displayName: calls === 1 ? "Ari\nLee" : "Sam Lee",
            };
          }),
      });
      yield* Effect.gen(function* () {
        const first = (yield* resolve(botThreadId, codex)).bot!.instructions;
        assert.include(first, "Ari Lee");
        assert.notInclude(first, "owner@example.test");
        assert.notInclude(first, "private-id");
        assert.notInclude(first, "Ari\nLee");
        const second = (yield* resolve(botThreadId)).bot!.instructions;
        assert.include(second, "Sam Lee");
        assert.notInclude(second, "Ari Lee");
        const visitor = (yield* resolve(botThreadId, claude, "other")).bot!.instructions;
        assert.include(visitor, "Visitor");
        assert.notInclude(visitor, "Sam Lee");
        assert.strictEqual(calls, 2);
      }).pipe(Effect.provide(layer().pipe(Layer.provide(relay))));
    }),
);

it.effect(
  "does not guess an owner from the stored gateway profile on a failed identity lookup",
  () =>
    Effect.gen(function* () {
      const policy = yield* resolve(botThreadId, codex);
      assert.include(policy.bot!.instructions, "could not verify");
      assert.notInclude(policy.bot!.instructions, "old@example.test");
    }).pipe(
      Effect.provide(
        layer(true, false, {
          gatewayManaged: true,
          gateway: { ...gateway, ownerEmail: "old@example.test" },
        }).pipe(
          Layer.provide(
            Layer.mock(TeamRelay.TeamRelay)({
              call: () => Effect.succeed({ displayName: "Unverified" }),
            }),
          ),
        ),
      ),
    ),
);

it.effect("keeps tool and memory fences without onboarding a helper as the parent bot", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const helper = yield* policy.resolve({
      thread: {
        ...thread(botThreadId),
        lineage: {
          parentThreadId: plainThreadId,
          rootThreadId: plainThreadId,
          relationshipToParent: "subagent",
        },
      },
      modelSelection: { instanceId: claude, model: "model" },
      messageId: MessageId.make("other"),
    });
    assert.strictEqual(helper.bot?.brainPath, "/parent-brain");
    assert.deepStrictEqual(helper.bot?.toolPolicy, { ...toolPolicy, mcpServers: ["ops"] });
    assert.include(helper.bot!.instructions, "delegated helper");
    assert.include(helper.bot!.instructions, "BOT_HARD_NO");
    assert.notInclude(helper.bot!.instructions, "Virginia");
    assert.notInclude(helper.bot!.instructions, "/parent-brain");
    assert.notInclude(helper.bot!.instructions, "Answer briefly.");
  }).pipe(Effect.provide(layer(true, true, { brainPath: "/parent-brain" }))),
);

it.effect("runs a bot's turn in the bot's own mode, still through the base policy", () =>
  Effect.gen(function* () {
    const policy = yield* resolve(botThreadId);
    assert.strictEqual(policy.runtimeMode, "auto-accept-edits");
    assert.deepStrictEqual(policy.bot?.toolPolicy, toolPolicy);
  }).pipe(Effect.provide(layer(true, false, { runtimeMode: "auto-accept-edits" }))),
);

it.effect("tells a bot with blank instructions who it is, and about routines it may manage", () =>
  Effect.gen(function* () {
    const instructions = (yield* resolve(botThreadId)).bot?.instructions ?? "";
    assert.include(instructions, "You are a team bot running in TruCode");
    assert.include(instructions, "bot_routines");
    assert.include(instructions, "t3_bot_list, t3_bot_create, t3_bot_message");
    assert.notInclude(instructions, "## Your standing instructions");
  }).pipe(
    Effect.provide(
      layer(true, false, {
        name: " ",
        kind: "team",
        instructions: "",
        toolPolicy: { mcpServers: ["t3-code"], allow: ["mcp__t3-code__*"], deny: [] },
      }),
    ),
  ),
);

it.effect("tells a bot with a brain folder how to use it", () =>
  Effect.gen(function* () {
    const instructions = (yield* resolve(botThreadId)).bot?.instructions ?? "";
    assert.include(instructions, "## Your brain workspace");
    assert.include(instructions, "(/t3/bots/virginia-bot1) is your own private brain folder");
    assert.include(instructions, "`MEMORY.md`");
    assert.include(instructions, "`AGENTS.md`");
    assert.include(instructions, "`journal/`");
    assert.include(instructions, "`scratch/`");
    assert.include(instructions, "NO_ACTION: <short reason>");
    assert.notInclude(instructions, "## Core memory");
    assert.notInclude(instructions, "## Your operating manual");
  }).pipe(Effect.provide(layer(true, false, { brainPath: "/t3/bots/virginia-bot1" }))),
);

it.effect(
  "hands the adapter a bot's brain and puts AGENTS.md then core memory last, after the fixed prefix",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const brainPath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-brain-policy-" });
      const memory = path.join(brainPath, "MEMORY.md");
      yield* fileSystem.writeFileString(memory, "# Memory\n\n## Owner & preferences\n");
      yield* fileSystem.writeFileString(
        path.join(brainPath, "AGENTS.md"),
        "# Virginia\n\nTriage the inbox.\n",
      );
      const blank = yield* resolve(botThreadId).pipe(
        Effect.provide(layer(true, false, { brainPath })),
      );
      assert.strictEqual(blank.bot?.brainPath, brainPath);
      assert.notInclude(blank.bot?.instructions ?? "", "## Core memory");
      assert.isTrue(
        (blank.bot?.instructions ?? "").endsWith(
          "## Your operating manual (AGENTS.md)\n\nYour own manual, kept current by you; your standing instructions win where they disagree.\n\n# Virginia\n\nTriage the inbox.",
        ),
      );

      yield* fileSystem.writeFileString(memory, "# Memory\n\n- Owner prefers tea.\n");
      const instructions =
        (yield* resolve(botThreadId).pipe(Effect.provide(layer(true, false, { brainPath })))).bot
          ?.instructions ?? "";
      const order = [
        "## You are a TruCode bot",
        "## Your brain workspace",
        "## Your standing instructions",
        "## Your operating manual (AGENTS.md)",
        "## Core memory (MEMORY.md)",
      ].map((heading) => instructions.indexOf(heading));
      assert.deepStrictEqual(
        order,
        order.toSorted((left, right) => left - right),
      );
      assert.isFalse(order.includes(-1));
      assert.isTrue(instructions.endsWith("- Owner prefers tea."));
      // Everything before the memory section is the same, so it stays cached across memory edits.
      assert.isTrue(
        instructions.startsWith(
          (blank.bot?.instructions ?? "").replace(/\n\n## Core memory[\s\S]*$/, ""),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([codex, antigravity])(
  "runs only the personal bot owner's turn on %s",
  (instanceId) =>
    Effect.gen(function* () {
      const policy = yield* resolve(botThreadId, instanceId);
      assert.deepStrictEqual(policy.bot?.toolPolicy, toolPolicy);
      assert.notInclude(policy.bot?.instructions ?? "", "fenced thread");
      const error = yield* resolve(botThreadId, instanceId, "other").pipe(Effect.flip);
      assert.instanceOf(error, RuntimePolicy.RuntimePolicyBotRefusedError);
      assert.strictEqual(error.reason, "provider-cannot-enforce-tool-policy");
      assert.include(error.message, "owner");
      assert.deepStrictEqual(
        (yield* resolve(botThreadId, claude, "other")).bot?.toolPolicy,
        toolPolicy,
      );
    }).pipe(Effect.provide(layer())),
);

it.effect("refuses an unfenced team turn even for the owner", () =>
  Effect.gen(function* () {
    const error = yield* resolve(botThreadId, codex).pipe(Effect.flip);
    assert.instanceOf(error, RuntimePolicy.RuntimePolicyBotRefusedError);
    assert.strictEqual(error.reason, "provider-cannot-enforce-tool-policy");
    assert.include(error.message, "team");
  }).pipe(Effect.provide(layer(true, false, { kind: "team" }))),
);

it.effect("refuses a turn for a bot that is turned off", () =>
  Effect.gen(function* () {
    const error = yield* resolve(botThreadId).pipe(Effect.flip);
    assert.strictEqual(error._tag, "RuntimePolicyBotRefusedError");
  }).pipe(Effect.provide(layer(false))),
);

it.effect("attaches a bot's gateway server while its tools still need an allow glob", () =>
  Effect.gen(function* () {
    const policy = yield* resolve(botThreadId);
    assert.deepStrictEqual(policy.bot?.toolPolicy, { ...toolPolicy, mcpServers: ["ops"] });
    assert.include(policy.bot?.instructions ?? "", "Answer briefly.");
    assert.include(policy.bot?.instructions ?? "", "BOT_HARD_NO");
  }).pipe(Effect.provide(layer(true, true))),
);

const legacyToolPolicy = {
  mcpServers: ["sheets"],
  allow: ["Read", "mcp__sheets__get_values"],
  deny: [],
};

const gatewaySettings = (names: ReadonlyArray<string>) =>
  ServerSettings.layerTest({
    mcpServers: Object.fromEntries(
      names.map((name) => [
        name,
        {
          enabled: name !== "disabled",
          transport: {
            type: "http" as const,
            url: `https://${name}.example.test/mcp`,
            headers: [],
          },
        },
      ]),
    ),
  });

it.effect("gives an owner's turn every enabled server of the owner's MCP gateway", () =>
  Effect.gen(function* () {
    const policy = (yield* resolve(botThreadId)).bot?.toolPolicy;
    assert.deepStrictEqual(policy?.mcpServers, ["glean", "trusphere"]);
    assert.includeMembers(
      [...(policy?.allow ?? [])],
      ["Read", "mcp__glean__*", "mcp__trusphere__*"],
    );
  }).pipe(
    Effect.provide(
      layer(true, false).pipe(Layer.provide(gatewaySettings(["trusphere", "glean", "disabled"]))),
    ),
  ),
);

it.effect("gives a bot made before the setting existed only its own servers, as before", () =>
  Effect.gen(function* () {
    const policy = (yield* resolve(botThreadId)).bot?.toolPolicy;
    assert.deepStrictEqual(policy, legacyToolPolicy);
  }).pipe(
    Effect.provide(
      layer(true, false, { toolPolicy: legacyToolPolicy }).pipe(
        Layer.provide(gatewaySettings(["trusphere", "glean", "sheets"])),
      ),
    ),
  ),
);

it.effect("reads the gateway every turn, so a server added later reaches the next turn", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    assert.notInclude((yield* resolve(botThreadId)).bot?.toolPolicy.mcpServers ?? [], "sheets");
    yield* settings.updateSettings({
      mcpServers: {
        trusphere: {
          enabled: true,
          transport: { type: "http", url: "https://trusphere.example.test/mcp", headers: [] },
        },
        sheets: {
          enabled: true,
          transport: { type: "stdio", command: "sheets-mcp", args: [], env: [] },
        },
      },
    });
    assert.include((yield* resolve(botThreadId)).bot?.toolPolicy.mcpServers ?? [], "sheets");
  }).pipe(
    Effect.provide(layer(true, false).pipe(Layer.provideMerge(gatewaySettings(["trusphere"])))),
  ),
);

it.effect("keeps the owner's gateway from someone else's turn unless the owner shares it", () =>
  Effect.gen(function* () {
    const visitor = yield* resolve(botThreadId, claude, "visitor");
    assert.deepStrictEqual(visitor.bot?.toolPolicy, toolPolicy);
  }).pipe(
    Effect.provide(
      layer(true, false).pipe(Layer.provide(gatewaySettings(["tailscale", "sheets"]))),
    ),
  ),
);

it.effect("shares the owner's gateway with someone else's turn when the owner turned that on", () =>
  Effect.gen(function* () {
    const visitor = yield* resolve(botThreadId, claude, "visitor");
    assert.deepStrictEqual(visitor.bot?.toolPolicy.mcpServers, ["sheets", "tailscale"]);
  }).pipe(
    Effect.provide(
      layer(true, false, {
        toolPolicy: {
          ...toolPolicy,
          ownerGateway: { inherit: true, exclude: [], shareWithOthers: true },
        },
      }).pipe(Layer.provide(gatewaySettings(["tailscale", "sheets"]))),
    ),
  ),
);
