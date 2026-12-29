import { type BotToolPolicy } from "@t3tools/contracts/bots";
import { ProjectId, ThreadId, type MessageId } from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeCeilingMessage } from "@t3tools/contracts/managedPolicy";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isRuntimeModeAbove, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as BotAccess from "../bots/BotAccess.ts";
import { BOT_INSTRUCTIONS_READ_TOOL_NAME } from "../bots/BotInstructions.ts";
import * as BotThreads from "../bots/BotThreads.ts";
import { writeWindowAskerKey } from "../bots/BotWriteWindows.ts";
import * as BotWorkspace from "../bots/BotWorkspace.ts";
import {
  botToolAllowed,
  BOT_OWNER_THREAD_TOOLS,
  botTurnToolPolicy,
  mcpToolName,
  supportsBotToolPolicy,
  T3_MCP_SERVER_NAME,
  withOwnerGateway,
} from "../bots/toolPolicy.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { type BotTurnOwnerDmFailure, resolveBotTurnIdentity } from "./BotTurnIdentity.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

/** A bot's thread may not run: the bot is off or deleted, its provider cannot fence its tools, or a queued owner DM cannot be live-verified. */
export class RuntimePolicyBotRefusedError extends Schema.TaggedError<RuntimePolicyBotRefusedError>()(
  "RuntimePolicyBotRefusedError",
  {
    threadId: ThreadId,
    reason: Schema.Literals([
      "bot-disabled",
      "provider-cannot-enforce-tool-policy",
      "owner-dm-account-mismatch",
      "owner-dm-signed-out",
      "owner-dm-unverified",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "bot-disabled":
        return "This bot is turned off, so its thread cannot run.";
      case "provider-cannot-enforce-tool-policy":
        return BotThreads.UNFENCED_BOT_REFUSAL;
      case "owner-dm-account-mismatch":
        return "This queued Ping owner request could not run because The Hub is now signed in to a different TruSphere account. Switch back to the original account in Settings → Ping or send a new message from the current account.";
      case "owner-dm-signed-out":
        return "This queued Ping owner request could not run because Ping is not signed in. Sign in under Settings → Ping and send your message again.";
      case "owner-dm-unverified":
        return "This queued Ping owner request could not run because The Hub could not verify your TruSphere identity right now. Check Settings → Ping and try sending your message again.";
    }
  }
}

const ownerDmRefusalReason = (
  failure: BotTurnOwnerDmFailure,
): "owner-dm-account-mismatch" | "owner-dm-signed-out" | "owner-dm-unverified" => {
  switch (failure) {
    case "account-mismatch":
      return "owner-dm-account-mismatch";
    case "not-signed-in":
    case "disconnected":
      return "owner-dm-signed-out";
    case "unreachable":
    case "unverifiable":
      return "owner-dm-unverified";
  }
};

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
  RuntimePolicyBotRefusedError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    /** Rollback opens a session without starting a turn. */
    readonly messageId: MessageId | null;
    readonly includeWorkspace?: boolean;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterRuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "t3/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

const fleetSentence = (allowed: (tool: string) => boolean): string => {
  const tools = ["t3_bot_list", "t3_bot_create", "t3_bot_message"].filter(allowed);
  return tools.length === 0
    ? ""
    : ` You can see and work with your owner's other bots with ${tools.join(", ")}.`;
};

const HELPER_DENIED_MEMORY_TOOLS: ReadonlyArray<string> = [
  mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_recall"),
  mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_remember"),
  mcpToolName(T3_MCP_SERVER_NAME, "t3_bot_forget"),
];

// Helpers inherit the bot's non-gateway tool fence without private memory or gateway access.
const helperToolPolicy = (
  policy: BotToolPolicy,
  gatewayName: string | undefined,
): BotToolPolicy => {
  const isGatewayTool = (glob: string) =>
    gatewayName !== undefined &&
    (glob === `mcp__${gatewayName}` || glob.startsWith(`mcp__${gatewayName}__`));
  return {
    mcpServers:
      gatewayName === undefined
        ? policy.mcpServers
        : policy.mcpServers.filter((name) => name !== gatewayName),
    allow: policy.allow.filter((glob) => !isGatewayTool(glob)),
    deny: Array.from(
      new Set([
        ...policy.deny,
        ...HELPER_DENIED_MEMORY_TOOLS,
        ...BOT_OWNER_THREAD_TOOLS,
        ...(gatewayName === undefined ? [] : [mcpToolName(gatewayName, "*")]),
      ]),
    ),
  };
};

const gatewayInstructions = (bot: BotThreads.BotThreadPolicy) =>
  bot.gateway === undefined
    ? []
    : [
        `Tools from the ${bot.gateway.name} MCP server act for the person who asked this turn, with their access. If one refuses with BOT_HARD_NO or BOT_TOOL_NOT_ALLOWED, the refusal is final: tell the person this bot may not do that, and don't retry it or reach the same result another way.`,
      ];

interface BotCoreContext {
  readonly agents: string | null;
  readonly memory: string | null;
}

/**
 * Who the bot is, its brain, its owner's standing instructions, then `AGENTS.md` and core memory.
 * The order is fixed and the files the bot rewrites come last, so the stable prefix stays cached.
 */
const botInstructions = (
  bot: BotThreads.BotThreadPolicy,
  core: BotCoreContext,
  fenced: boolean,
  currentIdentity: string,
): string => {
  const allowed = (tool: string) =>
    botToolAllowed(bot.toolPolicy, mcpToolName(T3_MCP_SERVER_NAME, tool));
  const identity = [
    `${bot.name.trim() === "" ? "You are a" : `You are ${bot.name.trim()}, a`} ${bot.kind} bot running in The Hub, not a general coding session unless your standing instructions make you one. Take on your name and the persona your instructions give you. Don't report repository, git or branch status unless asked or your instructions call for it.`,
    BotWorkspace.operatingGuide(allowed, bot.kind),
    currentIdentity,
    `${fenced ? "You run in a fenced thread: only your configured tools are available, and actions that need approval go to the person who asked. " : ""}You can propose new or updated skills for yourself with t3_bot_skill_propose; your owner reviews them before they take effect.${allowed("t3_bot_message_owner") ? " When running outside your main chat with your owner (such as a bot-to-bot message, routine, or proactive check), use t3_bot_message_owner whenever you need to message your owner or take action directly in your main chat with them." : ""}${fleetSentence(allowed)}`,
    allowed(BOT_INSTRUCTIONS_READ_TOOL_NAME)
      ? `If your owner says they changed your standing instructions, call ${BOT_INSTRUCTIONS_READ_TOOL_NAME}; the current text overrides earlier versions.`
      : "",
    ...gatewayInstructions(bot),
  ].filter(Boolean);
  const memory = [
    allowed("t3_bot_recall")
      ? "Search long-term memory by keyword with t3_bot_recall when prior context matters."
      : "",
    allowed("t3_bot_remember")
      ? "Save lasting facts and preferences with t3_bot_remember. Reuse a key to correct a fact."
      : "",
    allowed("t3_bot_forget") ? "Remove obsolete facts by exact key with t3_bot_forget." : "",
  ].filter(Boolean);
  const brain =
    bot.brainPath === undefined
      ? []
      : [
          "## Your brain workspace",
          [
            `Your working directory (${bot.brainPath}) is your own private brain folder, not a code repository. You may read and write files inside it without asking.`,
            "Layout: `BRAIN.md` (index), `AGENTS.md` (your operating manual: role, workflows, and rules; shown to you every turn), `MEMORY.md` (short-term summary of who you are and what matters now, shown every turn), `notes/` (working notes, research, drafts), `journal/` (dated `YYYY-MM-DD.md` logs and reflections), and `scratch/` (your scratch pad for calculations, drafts and large tool outputs, pruned after about an hour).",
            "Update `AGENTS.md` as your role and workflows evolve. Keep `MEMORY.md` brief. Save detailed work to `notes/` and takeaways to `journal/`. Never store credentials in files or memory.",
          ].join(" "),
          "To get something done, reach for the cheapest capability that works: your memory and brain files, then MCP tools and APIs, then web search, then the browser, then the shell. Ask your owner only when none of those can.",
          "On a routine or proactive run, when nothing warrants interrupting anyone, reply only `NO_ACTION: <short reason>`; nothing is posted.",
        ];
  const communication =
    bot.ownerChat === true && allowed(SEND_TO_USER_TOOL_NAME)
      ? [
          "## How you communicate",
          [
            "In this bot chat, `send_to_user` is your only way to send a chat message to your owner (answers, questions, refusals, progress updates, and final results; up to 4,000 characters per call, split longer reports across calls).",
            "When your owner asks you something, always deliver a clear answer or blocker with `send_to_user` before finishing. If work will take more than a few seconds or involve delegated tasks, send a brief one-sentence heads-up first, and always send the final result when ready (an early update does not replace the final answer).",
            "Write `send_to_user` messages clearly for a human reader: skip raw tool names, internal file paths, and bookkeeping narration unless they matter. Send each message once; do not repeat it in ordinary text or another call.",
            "For automated wakes, subagent completions, or background checks where nothing needs your owner's attention yet, do not call `send_to_user`; continue working or end your turn silently.",
            "Ordinary assistant text stays in thread history and can be inspected if your owner turns on Show work or opens the full thread; keep it minimal and never include secrets.",
          ].join(" "),
        ]
      : [];
  const standing = bot.instructions.trim();
  return [
    "## You are a bot in The Hub",
    ...identity,
    ...communication,
    ...(memory.length === 0
      ? []
      : [
          `${memory.join(" ")} These tools are private to this bot and the current asker. Never store secrets.`,
        ]),
    ...brain,
    ...(standing === "" ? [] : ["## Your standing instructions", standing]),
    ...(core.agents === null
      ? []
      : [
          "## Your operating manual (AGENTS.md)",
          "Your own manual, kept current by you; your standing instructions win where they disagree.",
          core.agents,
        ]),
    ...(core.memory === null
      ? []
      : [
          "## Core memory (MEMORY.md)",
          "Your own notes from earlier turns; your standing instructions win where they disagree.",
          core.memory,
        ]),
  ].join("\n\n");
};

/**
 * Lays a bot's rules over another runtime policy. A bot's thread is an ordinary thread whose mode
 * and model can change, so every turn is checked here rather than once at wake: it runs in the
 * bot's own mode and carries its tool policy and instructions.
 */
export const layerEnforcingBotPolicy: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ProviderAdapterRegistry.ProviderAdapterRegistryV2
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const bots = yield* Effect.serviceOption(BotThreads.BotThreads);
    const relay = yield* Effect.serviceOption(TeamRelay.TeamRelay);
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathService = yield* Effect.serviceOption(Path.Path);
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    if (Option.isNone(bots)) return base;
    yield* BotThreads.configureTeamRelay(bots.value, relay);
    // Read every turn, so a server added to the gateway reaches the bot's next turn.
    const gatewayServersOf = (projectId: ProjectId): Effect.Effect<ReadonlyArray<string>> =>
      Option.isNone(serverSettings)
        ? Effect.succeed([])
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) =>
              resolveAgentTools(settings, projectId).servers.map((server) => server.name),
            ),
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not read the MCP gateway; the bot's turn runs without its servers.",
                cause,
              ).pipe(Effect.as([])),
            ),
          );
    const coreContextOf = (brainPath: string | undefined): Effect.Effect<BotCoreContext> =>
      brainPath === undefined || Option.isNone(fileSystem) || Option.isNone(pathService)
        ? Effect.succeed({ agents: null, memory: null })
        : Effect.all({
            agents: BotWorkspace.readCoreAgentsSnapshot(brainPath),
            memory: BotWorkspace.readCoreMemorySnapshot(brainPath),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem.value),
            Effect.provideService(Path.Path, pathService.value),
          );
    const resolveError =
      (input: Parameters<RuntimePolicyV2Shape["resolve"]>[0]) => (cause: unknown) =>
        new RuntimePolicyResolveError({
          projectId: input.thread.projectId,
          providerInstanceId: input.modelSelection.instanceId,
          cause,
        });
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveForBot")(function* (input) {
        const bot = yield* bots.value
          .forThread(input.thread.id)
          .pipe(Effect.mapError(resolveError(input)));
        if (bot === undefined) return yield* base.resolve(input);
        if (!bot.enabled) {
          return yield* new RuntimePolicyBotRefusedError({
            threadId: input.thread.id,
            reason: "bot-disabled",
          });
        }
        const capabilities = yield* adapters.get(input.modelSelection.instanceId).pipe(
          Effect.flatMap((adapter) => adapter.getCapabilities()),
          Effect.mapError(resolveError(input)),
        );
        const fenced = supportsBotToolPolicy(capabilities);
        const asker =
          input.messageId === null
            ? BotThreads.T3_OWNER_ASKER
            : yield* BotThreads.readStoredAskerForMessage(
                bots.value,
                input.thread.id,
                input.messageId,
              ).pipe(Effect.mapError(resolveError(input)));
        if (!fenced && !BotThreads.canRunUnfenced(bot.kind, asker)) {
          return yield* new RuntimePolicyBotRefusedError({
            threadId: input.thread.id,
            reason: "provider-cannot-enforce-tool-policy",
          });
        }
        const isHelper = input.thread.lineage.relationshipToParent === "subagent";
        const identity = yield* resolveBotTurnIdentity({
          botKind: bot.kind,
          asker,
          isHelper,
          messageId: input.messageId,
          relay,
        });
        if (identity.ownerDmFailure !== undefined) {
          return yield* new RuntimePolicyBotRefusedError({
            threadId: input.thread.id,
            reason: ownerDmRefusalReason(identity.ownerDmFailure),
          });
        }
        const effectiveAsker =
          BotThreads.isVerifiedOwnerDmAsker(asker) && identity.trusphereState !== "verified"
            ? BotThreads.stripVerifiedOwnerDm(asker)
            : asker;
        if (!fenced && !BotThreads.canRunUnfenced(bot.kind, effectiveAsker)) {
          return yield* new RuntimePolicyBotRefusedError({
            threadId: input.thread.id,
            reason: "provider-cannot-enforce-tool-policy",
          });
        }
        // The bot's own mode, still under the managed ceiling and the provider's supported modes.
        const thread = { ...input.thread, runtimeMode: bot.runtimeMode };
        const policy = yield* base.resolve({ ...input, thread });
        // Anyone but the owner on a team bot is asked before every write; an operator may open a
        // write window. A team bot's owner over Team Relay was matched when the message came in,
        // so is not asked, though full access and secrets still need `effectiveAsker`.
        const asksEveryWrite = BotAccess.asksEveryWrite(asker, bot);
        const operator = asksEveryWrite && asker.operator === true;
        // A helper records the asker of the turn that started it, so it asks as that turn would.
        const asks = {
          ...(asksEveryWrite ? { askEveryWrite: true } : {}),
          ...(operator
            ? { writeWindow: { botId: bot.botId, asker: writeWindowAskerKey(asker) } }
            : {}),
        };
        if (isHelper) {
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            ...policy,
            bot: {
              toolPolicy: helperToolPolicy(bot.toolPolicy, bot.gateway?.name),
              instructions: identity.instruction,
              ...asks,
            },
          });
        }
        // A team bot has no gateway, but its owner's own turns are still the owner's.
        const ownerTurn =
          bot.kind === "personal"
            ? identity.ownerGatewayEligible
            : BotThreads.ownerGatewayTurn(effectiveAsker);
        // Messaging or launching the owner's Code threads requires a direct owner request.
        const threadSend =
          bot.kind === "personal" && BotThreads.isDirectPersonalOwnerTurn(bot.kind, effectiveAsker);
        const turnPolicy = botTurnToolPolicy(bot.toolPolicy, { ownerTurn, operator, threadSend });
        const instructions = botInstructions(
          { ...bot, toolPolicy: turnPolicy },
          yield* coreContextOf(bot.brainPath),
          fenced,
          identity.instruction,
        );
        const turnBot = {
          ...(bot.brainPath === undefined ? {} : { brainPath: bot.brainPath }),
          ...asks,
        };
        const toolPolicy = withOwnerGateway(turnPolicy, {
          kind: bot.kind,
          gatewayServers: yield* gatewayServersOf(input.thread.projectId),
          ownerTurn: identity.ownerGatewayEligible,
          ...(bot.gateway === undefined ? {} : { reserved: [bot.gateway.name] }),
        });
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          bot:
            bot.gateway === undefined
              ? { toolPolicy, instructions, ...turnBot }
              : {
                  // The gateway's server is the bot's own; its tools still need an allow glob.
                  toolPolicy: {
                    ...toolPolicy,
                    mcpServers: [
                      ...toolPolicy.mcpServers.filter((name) => name !== bot.gateway!.name),
                      bot.gateway.name,
                    ],
                  },
                  instructions,
                  ...turnBot,
                  gateway: bot.gateway.name,
                },
        });
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
  | AgentSourceControlEnvironment.AgentSourceControlEnvironment
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const agentEnvironment = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const { managedPolicy } = serverSettings;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        const cwd =
          input.thread.worktreePath ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));
        const policy = {
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        };
        if (input.includeWorkspace === false)
          return ProviderAdapter.ProviderAdapterRuntimePolicy.make(policy);
        // The turn can still run in its own cwd, as a single-folder thread does.
        const readWorkspace = workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        // A GitHub token set on the provider instance itself names who that agent is.
        const readEnvironment = serverSettings.getSettings.pipe(
          Effect.map((settings) =>
            (settings.providerInstances[input.modelSelection.instanceId]?.environment ?? []).some(
              (variable) => variable.name === "GH_TOKEN" || variable.name === "GITHUB_TOKEN",
            ),
          ),
          Effect.orElseSucceed(() => false),
          Effect.flatMap((instanceSetsToken) =>
            instanceSetsToken ? Effect.succeed({}) : agentEnvironment.forCheckout(cwd),
          ),
        );
        const [workspace, environment] = yield* Effect.all([readWorkspace, readEnvironment], {
          concurrency: 2,
        });
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          ...policy,
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          ...(Object.keys(environment).length === 0 ? {} : { environment }),
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
