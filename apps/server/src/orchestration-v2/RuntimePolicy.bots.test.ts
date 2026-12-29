import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type BotAsker,
  BOT_SHARED_ALLOW_GLOBS,
  DEFAULT_BOT_ALLOW_GLOBS,
  DEFAULT_BOT_OWNER_GATEWAY,
} from "@t3tools/contracts/bots";
import { BotId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as BotThreads from "../bots/BotThreads.ts";
import {
  BOT_OWNER_THREAD_TOOLS,
  botToolAllowed,
  mcpToolName,
  T3_MCP_SERVER_NAME,
} from "../bots/toolPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { AntigravityProviderCapabilities } from "../provider/acp/AntigravityConfig.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const antigravity = ProviderInstanceId.make("antigravity");
const capabilities = new Map<ProviderInstanceId, OrchestrationV2ProviderCapabilities>([
  [claude, ClaudeProviderCapabilities],
  [codex, CodexProviderCapabilities],
  [antigravity, AntigravityProviderCapabilities],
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

const defaultAskerForMessage = (_threadId: ThreadId, id: MessageId): BotAsker =>
  id === "owner"
    ? BotThreads.T3_OWNER_ASKER
    : id === "operator"
      ? { channel: "team-relay", id: "bryant", displayName: "Bryant", operator: true }
      : { channel: "team-relay", id: "other", displayName: "Visitor" };

const layer = (
  enabled = true,
  withGateway = false,
  bot: Partial<BotThreads.BotThreadPolicy> = {},
  askerForMessage: (threadId: ThreadId, id: MessageId) => BotAsker = defaultAskerForMessage,
) =>
  RuntimePolicy.layerEnforcingBotPolicy.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          RuntimePolicy.RuntimePolicyV2,
          RuntimePolicy.RuntimePolicyV2.of({
            resolve: ({ thread }) =>
              Effect.succeed(
                ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                  runtimeMode: thread.runtimeMode,
                  interactionMode: "default",
                  cwd: "/repo",
                }),
              ),
          }),
        ),
        Layer.mock(BotThreads.BotThreads)({
          askerForMessage: (threadId, id) => Effect.succeed(askerForMessage(threadId, id)),
          forThread: (threadId) =>
            Effect.succeed(
              threadId === botThreadId
                ? {
                    botId: BotId.make("bot-1"),
                    name: "Virginia",
                    kind: "personal" as const,
                    enabled,
                    ownerChat: true,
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
    assert.include(instructions, "You are Virginia, a personal bot running in The Hub");
    assert.include(instructions, "t3_bot_skill_propose");
    assert.include(
      instructions,
      "use t3_bot_message_owner whenever you need to message your owner",
    );
    assert.include(instructions, "## How you communicate");
    assert.include(instructions, "`send_to_user` is your only way to send a chat message");
    assert.notInclude(instructions, "bot_routines");
    assert.notInclude(instructions, "t3_bot_list");
    assert.isTrue(instructions.endsWith("## Your standing instructions\n\nAnswer briefly."));
    assert.notInclude(instructions, "## Your brain workspace");
  }).pipe(Effect.provide(layer())),
);

it.effect("omits tool-only communication rules outside owner bot chats", () =>
  Effect.gen(function* () {
    const policy = yield* resolve(botThreadId);
    assert.notInclude(policy.bot?.instructions ?? "", "## How you communicate");
  }).pipe(Effect.provide(layer(true, false, { ownerChat: false }))),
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

it.effect(
  "isolates delegated helpers from private memory, bot gateway, owner MCP gateway, and owner identity",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const brainPath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-helper-brain-" });
      yield* fileSystem.writeFileString(
        path.join(brainPath, "AGENTS.md"),
        "# Virginia\n\nSecret owner workflow.\n",
      );
      yield* fileSystem.writeFileString(
        path.join(brainPath, "MEMORY.md"),
        "# Memory\n\n- Private owner preference.\n",
      );
      let whoamiCalls = 0;
      const relay = Layer.mock(TeamRelay.TeamRelay)({
        call: () =>
          Effect.sync(() => {
            whoamiCalls++;
            return {
              personId: "owner-1",
              email: "owner@example.test",
              orgRole: "member",
              displayName: "Ari Lee",
            };
          }),
      });
      const helperPolicy = layer(true, true, {
        brainPath,
        toolPolicy: {
          mcpServers: ["sheets", "ops"],
          allow: ["Read", "Write", "mcp__ops__*", "mcp__sheets__get_values"],
          deny: [],
          ownerGateway: { inherit: true, exclude: [], shareWithOthers: true },
        },
      }).pipe(
        Layer.provide(gatewaySettings(["trusphere", "glean", "tailscale"])),
        Layer.provide(relay),
      );
      yield* Effect.gen(function* () {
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
          messageId: MessageId.make("owner"),
        });
        assert.isUndefined(helper.bot?.brainPath);
        assert.isUndefined(helper.bot?.gateway);
        assert.deepStrictEqual(helper.bot?.toolPolicy.mcpServers, ["sheets"]);
        assert.isUndefined(helper.bot?.toolPolicy.ownerGateway);
        assert.isTrue(botToolAllowed(helper.bot!.toolPolicy, "Read"));
        assert.isTrue(botToolAllowed(helper.bot!.toolPolicy, "mcp__sheets__get_values"));
        assert.isFalse(botToolAllowed(helper.bot!.toolPolicy, "mcp__ops__query"));
        assert.isFalse(botToolAllowed(helper.bot!.toolPolicy, "mcp__trusphere__search"));
        assert.isFalse(
          botToolAllowed(helper.bot!.toolPolicy, mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_recall")),
        );
        assert.isFalse(
          botToolAllowed(
            helper.bot!.toolPolicy,
            mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_remember"),
          ),
        );
        assert.isFalse(
          botToolAllowed(helper.bot!.toolPolicy, mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_forget")),
        );
        assert.include(helper.bot!.instructions, "delegated helper");
        assert.notInclude(helper.bot!.instructions, "BOT_HARD_NO");
        assert.notInclude(helper.bot!.instructions, "Virginia");
        assert.notInclude(helper.bot!.instructions, brainPath);
        assert.notInclude(helper.bot!.instructions, "Secret owner workflow.");
        assert.notInclude(helper.bot!.instructions, "Private owner preference.");
        assert.notInclude(helper.bot!.instructions, "Answer briefly.");
        assert.notInclude(helper.bot!.instructions, "Ari Lee");
        assert.strictEqual(whoamiCalls, 0);
      }).pipe(Effect.provide(helperPolicy));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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
    assert.include(instructions, "You are a team bot running in The Hub");
    assert.include(instructions, "bot_routines");
    assert.include(instructions, "t3_bot_list, t3_bot_create, t3_bot_message");
    assert.include(instructions, "call t3_bot_instructions_read");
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
        "## You are a bot in The Hub",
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

const withoutThreadSend = {
  ...toolPolicy,
  deny: [...toolPolicy.deny, ...BOT_OWNER_THREAD_TOOLS],
};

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
      // Someone else's turn may not message the owner's threads.
      assert.deepStrictEqual(
        (yield* resolve(botThreadId, claude, "other")).bot?.toolPolicy,
        withoutThreadSend,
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
    assert.deepStrictEqual(visitor.bot?.toolPolicy, withoutThreadSend);
  }).pipe(
    Effect.provide(
      layer(true, false).pipe(Layer.provide(gatewaySettings(["tailscale", "sheets"]))),
    ),
  ),
);

const fullAccessPolicy = {
  mcpServers: [],
  allow: [...DEFAULT_BOT_ALLOW_GLOBS],
  deny: [],
  ownerGateway: DEFAULT_BOT_OWNER_GATEWAY,
  fullAccessOffer: "not-offered" as const,
};

it.effect.each([
  ["a brain bot", { brainPath: "/bots/brain" }],
  ["a project bot", {}],
] as const)(
  "gives %s full access in its owner's turns and the old default to anyone else",
  ([, bot]) =>
    Effect.gen(function* () {
      const owner = (yield* resolve(botThreadId)).bot?.toolPolicy;
      assert.includeMembers([...(owner?.allow ?? [])], ["*", "mcp__glean__*"]);
      assert.deepStrictEqual(owner?.mcpServers, ["glean"]);
      assert.isTrue(botToolAllowed(owner!, "Bash"));
      assert.isTrue(botToolAllowed(owner!, mcpToolName(T3_MCP_SERVER_NAME, "t3_project_delete")));
      assert.isTrue(botToolAllowed(owner!, mcpToolName(T3_MCP_SERVER_NAME, "t3_thread_launch")));
      assert.isFalse(botToolAllowed(owner!, mcpToolName(T3_MCP_SERVER_NAME, "t3_workflow")));

      const visitor = (yield* resolve(botThreadId, claude, "visitor")).bot?.toolPolicy;
      assert.deepStrictEqual(visitor?.allow, BOT_SHARED_ALLOW_GLOBS);
      assert.deepStrictEqual(visitor?.mcpServers, []);
      assert.isFalse(botToolAllowed(visitor!, "Bash"));
      assert.isFalse(
        botToolAllowed(visitor!, mcpToolName(T3_MCP_SERVER_NAME, "t3_project_delete")),
      );
    }).pipe(
      Effect.provide(
        layer(true, false, { toolPolicy: fullAccessPolicy, ...bot }).pipe(
          Layer.provide(gatewaySettings(["glean"])),
        ),
      ),
    ),
);

it.effect("gives a team bot full access only in its owner's turns", () =>
  Effect.gen(function* () {
    const owner = (yield* resolve(botThreadId)).bot?.toolPolicy;
    assert.isTrue(botToolAllowed(owner!, "Bash"));
    assert.deepStrictEqual(owner?.mcpServers, []);
    const visitor = (yield* resolve(botThreadId, claude, "visitor")).bot?.toolPolicy;
    assert.isFalse(botToolAllowed(visitor!, "Bash"));
  }).pipe(
    Effect.provide(
      layer(true, false, { kind: "team", toolPolicy: fullAccessPolicy }).pipe(
        Layer.provide(gatewaySettings(["glean"])),
      ),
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

it.effect(
  "asks everyone but the owner before each write on a full-access team bot; only operators get windows",
  () =>
    Effect.gen(function* () {
      const turn = (asker: string, kind: "team" | "personal" = "team") =>
        resolve(botThreadId, claude, asker).pipe(
          Effect.map((policy) => ({
            askEveryWrite: policy.bot?.askEveryWrite === true,
            writeWindow: policy.bot?.writeWindow,
          })),
          Effect.provide(layer(true, false, { kind, runtimeMode: "full-access" })),
        );
      assert.deepStrictEqual(yield* turn("other"), { askEveryWrite: true, writeWindow: undefined });
      assert.deepStrictEqual(yield* turn("operator"), {
        askEveryWrite: true,
        writeWindow: { botId: "bot-1", asker: "team-relay:bryant" },
      });
      assert.deepStrictEqual(yield* turn("owner"), {
        askEveryWrite: false,
        writeWindow: undefined,
      });
      assert.deepStrictEqual(yield* turn("other", "personal"), {
        askEveryWrite: false,
        writeWindow: undefined,
      });
    }),
);

it.effect(
  "gives an operator on a full-access team bot the shell, never full access, and asks every call",
  () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const operator = (yield* resolve(botThreadId, claude, "operator")).bot!;
      assert.isTrue(operator.askEveryWrite);
      assert.deepStrictEqual(operator.writeWindow, { botId: "bot-1", asker: "team-relay:bryant" });
      assert.notInclude(operator.toolPolicy.allow, "*");
      assert.isTrue(botToolAllowed(operator.toolPolicy, "Bash"));
      assert.isTrue(botToolAllowed(operator.toolPolicy, "PowerShell"));
      assert.isFalse(botToolAllowed(operator.toolPolicy, "Agent"));
      assert.isFalse(
        botToolAllowed(operator.toolPolicy, mcpToolName(T3_MCP_SERVER_NAME, "t3_workflow")),
      );
      assert.isFalse(
        botToolAllowed(operator.toolPolicy, mcpToolName(T3_MCP_SERVER_NAME, "t3_project_delete")),
      );
      const visitor = (yield* resolve(botThreadId, claude, "other")).bot!;
      assert.isFalse(botToolAllowed(visitor.toolPolicy, "Bash"));
      // A helper the operator's turn started asks as that turn does.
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
        messageId: MessageId.make("operator"),
      });
      assert.isTrue(helper.bot?.askEveryWrite);
      const owner = (yield* resolve(botThreadId)).bot!;
      assert.isUndefined(owner.askEveryWrite);
      assert.include(owner.toolPolicy.allow, "*");
    }).pipe(
      Effect.provide(
        layer(true, false, {
          kind: "team",
          runtimeMode: "full-access",
          toolPolicy: fullAccessPolicy,
        }),
      ),
    ),
);

it.effect("does not ask a team bot's owner over Team Relay, but keeps full access back", () =>
  Effect.gen(function* () {
    const relayOwner = (yield* resolve(botThreadId, claude, "relay-owner")).bot!;
    assert.isUndefined(relayOwner.askEveryWrite);
    assert.isUndefined(relayOwner.writeWindow);
    // Full access needs the owner's own T3 Code turn; a relay message isn't one.
    assert.notInclude(relayOwner.toolPolicy.allow, "*");
  }).pipe(
    Effect.provide(
      layer(
        true,
        false,
        { kind: "team", runtimeMode: "full-access", toolPolicy: fullAccessPolicy },
        (threadId, id) =>
          id === "relay-owner"
            ? {
                channel: "team-relay",
                id: "p-owner",
                displayName: "Owner",
                verifiedOwnerDm: true,
              }
            : defaultAskerForMessage(threadId, id),
      ),
    ),
  ),
);

it.effect("updates identity across account switches and sign-out without stale profiles", () =>
  Effect.gen(function* () {
    let step = 0;
    const relay = Layer.mock(TeamRelay.TeamRelay)({
      call: () => {
        step++;
        if (step === 1) {
          return Effect.succeed({
            personId: "p-1",
            email: "ari@example.test",
            orgRole: "member",
            displayName: "Ari Lee",
          });
        }
        if (step === 2) {
          return Effect.succeed({
            personId: "p-2",
            email: "casey@example.test",
            orgRole: "multi_channel_guest",
            displayName: "Casey Guest",
          });
        }
        return Effect.fail(
          new TeamRelayError({ reason: "refused", detail: "Key not bound.", status: 403 }),
        );
      },
    });
    yield* Effect.gen(function* () {
      const first = (yield* resolve(botThreadId, codex)).bot!.instructions;
      assert.include(first, 'signed-in owner, display name "Ari Lee"');
      assert.notInclude(first, "ari@example.test");

      const switched = (yield* resolve(botThreadId, codex)).bot!.instructions;
      assert.include(
        switched,
        'signed-in owner (TruSphere guest account), display name "Casey Guest"',
      );
      assert.notInclude(switched, "Ari Lee");
      assert.notInclude(switched, "casey@example.test");

      const signedOut = (yield* resolve(botThreadId, codex)).bot!.instructions;
      assert.include(signedOut, "could not verify");
      assert.include(signedOut, "Settings → Ping");
      assert.notInclude(signedOut, "Casey Guest");
      assert.notInclude(signedOut, "old@example.test");
    }).pipe(
      Effect.provide(
        layer(true, false, {
          gatewayManaged: true,
          gateway: { ...gateway, ownerEmail: "old@example.test" },
        }).pipe(Layer.provide(relay)),
      ),
    );
  }),
);

it.effect(
  "refuses stale queued verified owner DMs before execution across fenced, unfenced, and helper turns on mismatch, sign-out, timeout, missing relay, and blank id",
  () =>
    Effect.gen(function* () {
      let mode: "match" | "mismatch" | "signed-out" | "timeout" | "blank-id" = "match";
      const relay = Layer.mock(TeamRelay.TeamRelay)({
        call: () => {
          if (mode === "signed-out") {
            return Effect.fail(
              new TeamRelayError({ reason: "refused", detail: "Key not bound.", status: 403 }),
            );
          }
          if (mode === "timeout") return Effect.never;
          return Effect.succeed({
            personId: mode === "match" ? "person-1" : mode === "mismatch" ? "person-2" : "   ",
            email: "live@example.test",
            orgRole: "member",
            displayName: mode === "match" ? "Ari Live" : "Sam NewOwner",
          });
        },
      });
      const dmAsker = (): BotAsker => ({
        channel: "team-relay",
        id: "person-1",
        verifiedOwnerDm: true,
        displayName: "Ari Old",
      });

      yield* Effect.gen(function* () {
        const policyService = yield* RuntimePolicy.RuntimePolicyV2;
        const helperThread: OrchestrationV2AppThread = {
          ...thread(botThreadId),
          lineage: {
            parentThreadId: plainThreadId,
            rootThreadId: plainThreadId,
            relationshipToParent: "subagent",
          },
        };

        // Live match works for fenced, unfenced, and delegated helper turns.
        const matchedFenced = yield* resolve(botThreadId, claude, "dm-1");
        assert.include(matchedFenced.bot!.instructions, 'signed-in owner, display name "Ari Live"');
        assert.deepStrictEqual(matchedFenced.bot!.toolPolicy.mcpServers, ["trusphere"]);
        const matchedUnfenced = yield* resolve(botThreadId, codex, "dm-1");
        assert.include(
          matchedUnfenced.bot!.instructions,
          'signed-in owner, display name "Ari Live"',
        );
        const matchedHelper = yield* policyService.resolve({
          thread: helperThread,
          messageId: MessageId.make("dm-1"),
          modelSelection: { instanceId: codex, model: "model" },
        });
        assert.include(matchedHelper.bot!.instructions, "delegated helper");

        // Account switch refuses fenced, unfenced, and helper turns with an actionable message.
        mode = "mismatch";
        for (const instanceId of [claude, codex, antigravity]) {
          const error = yield* resolve(botThreadId, instanceId, "dm-2").pipe(Effect.flip);
          assert.instanceOf(error, RuntimePolicy.RuntimePolicyBotRefusedError);
          assert.strictEqual(error.reason, "owner-dm-account-mismatch");
          assert.include(error.message, "Settings → Ping");
          assert.notInclude(error.message, "person-1");
          assert.notInclude(error.message, "person-2");
        }
        const mismatchedHelper = yield* policyService
          .resolve({
            thread: helperThread,
            messageId: MessageId.make("dm-2"),
            modelSelection: { instanceId: codex, model: "model" },
          })
          .pipe(Effect.flip);
        assert.instanceOf(mismatchedHelper, RuntimePolicy.RuntimePolicyBotRefusedError);
        assert.strictEqual(mismatchedHelper.reason, "owner-dm-account-mismatch");

        // Signed out fails closed on both fenced and unfenced providers.
        mode = "signed-out";
        for (const instanceId of [claude, codex]) {
          const error = yield* resolve(botThreadId, instanceId, "dm-3").pipe(Effect.flip);
          assert.instanceOf(error, RuntimePolicy.RuntimePolicyBotRefusedError);
          assert.strictEqual(error.reason, "owner-dm-signed-out");
          assert.include(error.message, "Settings → Ping");
        }

        // Timeout fails closed.
        mode = "timeout";
        const fiber = yield* Effect.forkChild(
          resolve(botThreadId, codex, "dm-4").pipe(Effect.flip),
        );
        yield* TestClock.adjust("2 seconds");
        const timedOut = yield* Fiber.join(fiber);
        assert.instanceOf(timedOut, RuntimePolicy.RuntimePolicyBotRefusedError);
        assert.strictEqual(timedOut.reason, "owner-dm-unverified");
        assert.include(timedOut.message, "Settings → Ping");

        // Blank/unverifiable personId fails closed.
        mode = "blank-id";
        const blank = yield* resolve(botThreadId, claude, "dm-5").pipe(Effect.flip);
        assert.instanceOf(blank, RuntimePolicy.RuntimePolicyBotRefusedError);
        assert.strictEqual(blank.reason, "owner-dm-unverified");
      }).pipe(
        Effect.provide(
          layer(true, false, {}, dmAsker).pipe(
            Layer.provide(gatewaySettings(["trusphere"])),
            Layer.provide(relay),
          ),
        ),
      );

      // Missing TeamRelay service fails closed for queued verified owner DMs, while local owner still works.
      const missingRelayDm = yield* resolve(botThreadId, codex, "dm-6").pipe(
        Effect.flip,
        Effect.provide(
          layer(true, false, {}, dmAsker).pipe(Layer.provide(gatewaySettings(["trusphere"]))),
        ),
      );
      assert.instanceOf(missingRelayDm, RuntimePolicy.RuntimePolicyBotRefusedError);
      assert.strictEqual(missingRelayDm.reason, "owner-dm-signed-out");

      const missingRelayLocal = yield* resolve(botThreadId, codex, "owner").pipe(
        Effect.provide(layer(true, false).pipe(Layer.provide(gatewaySettings(["trusphere"])))),
      );
      assert.deepStrictEqual(missingRelayLocal.bot!.toolPolicy.mcpServers, ["trusphere"]);
    }),
);

it.effect(
  "distinguishes team bots from personal bots and never inherits the owner's MCP gateway for team turns",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const relay = Layer.mock(TeamRelay.TeamRelay)({
        call: () =>
          Effect.sync(() => {
            calls++;
            return {
              personId: "p-1",
              email: "ari@example.test",
              orgRole: calls === 1 ? "member" : "single_channel_guest",
              displayName: calls === 1 ? "Ari Member" : "Morgan Guest",
            };
          }),
      });
      yield* Effect.gen(function* () {
        const localMember = yield* resolve(botThreadId, claude, "owner");
        assert.include(
          localMember.bot!.instructions,
          'signed-in team member, display name "Ari Member"',
        );
        assert.include(localMember.bot!.instructions, "shared team conversation");
        assert.deepStrictEqual(localMember.bot!.toolPolicy.mcpServers, []);

        const localGuest = yield* resolve(botThreadId, claude, "owner");
        assert.include(
          localGuest.bot!.instructions,
          'signed-in TruSphere guest, display name "Morgan Guest"',
        );
        assert.deepStrictEqual(localGuest.bot!.toolPolicy.mcpServers, []);

        const channelUser = yield* resolve(botThreadId, claude, "other");
        assert.include(
          channelUser.bot!.instructions,
          'team channel requester, display name "Visitor"',
        );
        assert.notInclude(channelUser.bot!.instructions, "Morgan Guest");
        assert.deepStrictEqual(channelUser.bot!.toolPolicy.mcpServers, []);
        assert.strictEqual(calls, 2);
      }).pipe(
        Effect.provide(
          layer(true, false, {
            kind: "team",
            toolPolicy: {
              ...toolPolicy,
              ownerGateway: { inherit: true, exclude: [], shareWithOthers: true },
            },
          }).pipe(Layer.provide(gatewaySettings(["trusphere", "glean"])), Layer.provide(relay)),
        ),
      );
    }),
);

it.effect("respects ownerGateway exclusions and explicit opt-out", () =>
  Effect.gen(function* () {
    const excluded = yield* resolve(botThreadId).pipe(
      Effect.provide(
        layer(true, false, {
          toolPolicy: {
            ...toolPolicy,
            ownerGateway: { inherit: true, exclude: ["glean"], shareWithOthers: false },
          },
        }).pipe(Layer.provide(gatewaySettings(["trusphere", "glean"]))),
      ),
    );
    assert.deepStrictEqual(excluded.bot?.toolPolicy.mcpServers, ["trusphere"]);

    const optedOut = yield* resolve(botThreadId).pipe(
      Effect.provide(
        layer(true, false, {
          toolPolicy: {
            ...toolPolicy,
            ownerGateway: { inherit: false, exclude: [], shareWithOthers: true },
          },
        }).pipe(Layer.provide(gatewaySettings(["trusphere", "glean"]))),
      ),
    );
    assert.deepStrictEqual(optedOut.bot?.toolPolicy.mcpServers, []);
  }),
);
