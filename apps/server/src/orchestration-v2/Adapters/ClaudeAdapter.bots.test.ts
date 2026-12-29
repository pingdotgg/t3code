import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ClaudeAdapter from "./ClaudeAdapter.ts";

const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});

const modelSelection = {
  instanceId: ProviderInstanceId.make(ClaudeAdapter.CLAUDE_PROVIDER),
  model: "claude-haiku-4-5",
} satisfies ModelSelection;

const bot = {
  toolPolicy: {
    mcpServers: ["tracker"],
    allow: ["Read", "Grep", "Bash", "mcp__t3-code__t3_thread_read", "mcp__tracker__*"],
    deny: ["mcp__tracker__delete_item"],
  },
  instructions: "You are the release bot. Answer in one paragraph.",
};

const botRuntimePolicy = (runtimeMode: "approval-required" | "full-access") =>
  ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: "/workspace",
    bot,
  });

const mcpSession: McpProviderSession.McpProviderSessionConfig = {
  environmentId: EnvironmentId.make("environment-bot"),
  threadId: ThreadId.make("thread:bot"),
  providerSessionId: "mcp-session-bot",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer bot-token",
  browserToolsAvailable: false,
};

describe("Claude turns for a bot", () => {
  it("asks before writes and offers only the built-in tools the policy allows", () => {
    const policy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      botRuntimePolicy("full-access"),
    );
    assert.strictEqual(policy.permissionMode, "default");
    assert.isTrue(policy.installPermissionCallback);
    assert.isUndefined(policy.allowDangerouslySkipPermissions);
    assert.isUndefined(policy.allowedTools);
    assert.sameMembers([...(policy.tools as ReadonlyArray<string>)], ["Read", "Grep", "Bash"]);
  });

  it("never pre-approves T3 tools a bot calls, and drops denied MCP tools from context", () => {
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
      bot: bot.toolPolicy,
    });
    assert.notInclude(overrides.allowedTools ?? [], "mcp__t3-code__*");
    for (const tool of overrides.allowedTools ?? []) {
      assert.include(
        [
          "mcp__t3-code__t3_thread_read",
          "mcp__t3-code__send_to_user",
          "mcp__t3-code__t3_thread_send",
          "mcp__t3-code__t3_thread_launch",
          "mcp__t3-code__create_threads",
          "mcp__t3-code__t3_bot_skill_propose",
          "mcp__t3-code__t3_bot_message_owner",
          "mcp__t3-code__bot_secrets",
        ],
        tool,
      );
    }
    assert.include(overrides.disallowedTools ?? [], "mcp__tracker__delete_item");
    assert.include(overrides.disallowedTools ?? [], "mcp__t3-code__t3_workflow");
  });

  it("ignores the user's launch arguments and settings files, and adds the bot's instructions", () => {
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection,
      nativeThreadId: "bot-thread",
      resume: false,
      cwd: "/workspace",
      permissionMode: "default",
      disallowedTools: ["mcp__tracker__delete_item"],
      settings: {
        ...defaultClaudeSettings,
        launchArgs: "--dangerously-skip-permissions --allowedTools Bash",
      },
      bot: { instructions: bot.instructions },
    });
    assert.strictEqual(options.permissionMode, "default");
    assert.deepStrictEqual(options.settingSources, []);
    assert.isTrue(options.strictMcpConfig);
    assert.isUndefined(options.extraArgs?.["allowedTools"]);
    assert.isUndefined(options.extraArgs?.["dangerously-skip-permissions"]);
    assert.deepStrictEqual(options.disallowedTools, ["mcp__tracker__delete_item"]);
    const append = (options.systemPrompt as { readonly append: string }).append;
    assert.include(append, bot.instructions);
  });

  it("opens a new query when the bot's rules change", () => {
    const before = ClaudeAdapter.claudeEffectiveQueryPolicyKey(
      ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(botRuntimePolicy("approval-required")),
      {},
    );
    const after = ClaudeAdapter.claudeEffectiveQueryPolicyKey(
      ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
        ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...botRuntimePolicy("approval-required"),
          bot: { ...bot, instructions: "Answer in French." },
        }),
      ),
      {},
    );
    assert.notStrictEqual(before, after);
  });

  it("offers no built-in tools at all when the policy allows none", () => {
    const policy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        ...botRuntimePolicy("approval-required"),
        bot: { ...bot, toolPolicy: { mcpServers: [], allow: [], deny: [] } },
      }),
    );
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection,
      nativeThreadId: "bot-thread-empty",
      resume: false,
      cwd: "/workspace",
      permissionMode: policy.permissionMode,
      ...(policy.tools === undefined ? {} : { tools: policy.tools }),
      bot: { instructions: "" },
    });
    assert.deepStrictEqual(options.tools, []);
  });

  it("loads the bot's accepted skills as a plugin and offers the Skill tool only then", () => {
    const withSkills = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        ...botRuntimePolicy("approval-required"),
        bot: { ...bot, skills: { pluginDir: "/state/bot-skills/abc", names: ["weekly-report"] } },
      }),
    );
    assert.include([...(withSkills.tools as ReadonlyArray<string>)], "Skill");
    const without = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      botRuntimePolicy("approval-required"),
    );
    assert.notInclude([...(without.tools as ReadonlyArray<string>)], "Skill");
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection,
      nativeThreadId: "bot-thread-skills",
      resume: false,
      cwd: "/workspace",
      permissionMode: "default",
      settings: { ...defaultClaudeSettings, launchArgs: "--plugin-dir /home/user/plugin" },
      bot: { instructions: "", skillsPluginDir: "/state/bot-skills/abc" },
    });
    assert.deepStrictEqual(options.plugins, [{ type: "local", path: "/state/bot-skills/abc" }]);
  });

  it("pre-approves a bot's skill proposal, which only waits for the owner", () => {
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
      bot: { mcpServers: [], allow: [], deny: [] },
    });
    assert.include(overrides.allowedTools ?? [], "mcp__t3-code__t3_bot_skill_propose");
  });

  it("pre-approves messaging the owner unless the bot's policy denies it", () => {
    const open = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
      bot: { mcpServers: [], allow: [], deny: [] },
    });
    assert.include(open.allowedTools ?? [], "mcp__t3-code__t3_bot_message_owner");
    const denied = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
      bot: { mcpServers: [], allow: [], deny: ["mcp__t3-code__t3_bot_message_owner"] },
    });
    assert.notInclude(denied.allowedTools ?? [], "mcp__t3-code__t3_bot_message_owner");
    assert.include(denied.disallowedTools ?? [], "mcp__t3-code__t3_bot_message_owner");
  });
});

describe("a bot's own brain writes", () => {
  it.effect("run without asking only when they land inside the bot's brain folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-brain-" });
      const brainPath = path.join(root, "brain");
      const outside = path.join(root, "outside");
      yield* fileSystem.makeDirectory(path.join(brainPath, "notes"), { recursive: true });
      yield* fileSystem.makeDirectory(outside);
      yield* fileSystem.symlink(outside, path.join(brainPath, "notes", "escape"));
      const allowed = (toolName: string, input: Record<string, unknown>, brain = brainPath) =>
        ClaudeAdapter.claudeBotBrainWriteAllowed(brain, toolName, input);

      assert.isTrue(yield* allowed("Write", { file_path: path.join(brainPath, "MEMORY.md") }));
      assert.isTrue(yield* allowed("Edit", { file_path: "notes/new/topic.md" }));
      assert.isTrue(
        yield* allowed("NotebookEdit", { notebook_path: path.join(brainPath, "notes", "a.ipynb") }),
      );
      assert.isFalse(yield* allowed("Write", { file_path: path.join(outside, "x.md") }));
      assert.isFalse(yield* allowed("Write", { file_path: path.join(brainPath, "..", "x.md") }));
      assert.isFalse(
        yield* allowed("Write", { file_path: path.join(brainPath, "notes", "escape", "x.md") }),
      );
      assert.isFalse(yield* allowed("Bash", { file_path: path.join(brainPath, "MEMORY.md") }));
      assert.isFalse(yield* allowed("Write", { content: "no path" }));
      assert.isFalse(
        yield* ClaudeAdapter.claudeBotBrainWriteAllowed(undefined, "Write", {
          file_path: path.join(brainPath, "MEMORY.md"),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("bot runtimeMode auto-approval after fencing", () => {
  it("auto-allows policy-permitted tools in full-access and file writes in auto-accept-edits, never user questions", () => {
    assert.isTrue(ClaudeAdapter.claudeBotToolAutoAllowed("full-access", "Bash"));
    assert.isTrue(
      ClaudeAdapter.claudeBotToolAutoAllowed("full-access", "mcp__t3-code__delegate_task"),
    );
    assert.isFalse(ClaudeAdapter.claudeBotToolAutoAllowed("full-access", "AskUserQuestion"));
    assert.isFalse(ClaudeAdapter.claudeBotToolAutoAllowed("full-access", "ExitPlanMode"));

    assert.isTrue(ClaudeAdapter.claudeBotToolAutoAllowed("auto-accept-edits", "Edit"));
    assert.isFalse(ClaudeAdapter.claudeBotToolAutoAllowed("auto-accept-edits", "Bash"));

    assert.isFalse(ClaudeAdapter.claudeBotToolAutoAllowed("approval-required", "Edit"));
    assert.isFalse(ClaudeAdapter.claudeBotToolAutoAllowed("auto", "Bash"));
  });
});

describe("a team bot operator's turn", () => {
  it("still never offers the tools no bot may use, whatever the policy allows", () => {
    const policy = ClaudeAdapter.claudeRuntimeQueryPolicyForRuntimePolicy(
      ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/workspace",
        bot: {
          ...bot,
          toolPolicy: { mcpServers: [], allow: ["*"], deny: [] },
          askerFolder: "askers/abc",
          askerOperator: true,
        },
      }),
    );
    const tools = policy.tools as ReadonlyArray<string>;
    assert.include(tools, "Bash");
    for (const never of ["Agent", "Task", "Workflow", "CronCreate", "SendMessage"]) {
      assert.notInclude(tools, never);
    }
    const overrides = ClaudeAdapter.claudeMcpQueryOverrides({
      mcpSession,
      readOnlySandbox: false,
      bot: { mcpServers: [], allow: ["*"], deny: [] },
    });
    assert.include(overrides.disallowedTools ?? [], "mcp__t3-code__t3_bot_kill_switch");
  });

  it.effect("asks before every write, even in full access, unless the asker's window is open", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const brainPath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-op-" });
      const toolPolicy = { mcpServers: ["tracker"], allow: ["*"], deny: [] };
      const unasked = (
        toolName: string,
        input: Record<string, unknown> = {},
        options: {
          readonly askEveryWrite?: boolean;
          readonly window?: boolean;
          readonly mode?: "full-access" | "approval-required";
        } = {},
      ) =>
        ClaudeAdapter.claudeBotCallRunsUnasked(
          { brainPath, toolPolicy, askEveryWrite: options.askEveryWrite ?? true },
          options.mode ?? "full-access",
          toolName,
          input,
          () => Effect.succeed(options.window === true),
        );
      const merge = { command: "git merge upstream/main" };
      const brainWrite = { file_path: path.join(brainPath, "MEMORY.md") };
      // A listed user's or operator's turn with no window: asked, whatever the bot's mode.
      assert.isFalse(yield* unasked("Bash", merge));
      assert.isFalse(yield* unasked("Write", brainWrite));
      assert.isFalse(yield* unasked("mcp__tracker__create_item"));
      // An open window restores what the bot's mode runs unasked, and nothing more.
      assert.isTrue(yield* unasked("Bash", merge, { window: true }));
      assert.isTrue(yield* unasked("Write", brainWrite, { window: true }));
      assert.isFalse(yield* unasked("Bash", merge, { window: true, mode: "approval-required" }));
      assert.isTrue(
        yield* unasked("Write", brainWrite, { window: true, mode: "approval-required" }),
      );
      assert.isFalse(yield* unasked("AskUserQuestion", {}, { window: true }));
      // NEVER_FOR_BOTS and the hard nos stay refused inside a window.
      assert.isFalse(yield* unasked("Agent", {}, { window: true }));
      assert.isFalse(yield* unasked("mcp__t3-code__t3_workflow", {}, { window: true }));
      assert.isFalse(yield* unasked("mcp__payroll__run_payroll", {}, { window: true }));
      // The owner's turn runs in the bot's own mode.
      assert.isTrue(yield* unasked("Bash", merge, { askEveryWrite: false }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
