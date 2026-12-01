import type {
  HookCallback,
  HookCallbackMatcher,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import * as ClaudeAdapterV2 from "../../../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { ServerSettingsService } from "../../../../serverSettings.ts";
import {
  type AuthSettings,
  makeConfiner,
  sessionEnvironment,
  withConfinementHook,
} from "../../../claudeConfinement.ts";
import { cacheSessionsOf } from "../../../host/cacheSessions.ts";
import { KinServer } from "../../../KinServer.ts";
import { type KinSessionPlan, KinSessions } from "../session.ts";
import * as SessionContext from "../sessionContext.ts";
import { OWNER_FORK_THREAD_PREFIX } from "../../sessionAudience.ts";
import type { KinProvider } from "./provider.ts";

const DRIVER = "claudeAgent";

const fullForkOffer = (message: SDKUserMessage, briefing: SessionContext.ForkBriefing) => {
  const { content } = message.message;
  const replace = (text: string) =>
    briefing.carriedText.length > 0 && text.endsWith(briefing.carriedText)
      ? text.slice(0, text.length - briefing.carriedText.length) + briefing.fullText
      : undefined;
  if (typeof content === "string")
    return {
      ...message,
      message: {
        ...message.message,
        content: replace(content) ?? `${briefing.fullText}\n\n${content}`,
      },
    };
  let replaced = false;
  const blocks = content.map((block) => {
    if (replaced || block.type !== "text") return block;
    const text = replace(block.text);
    if (text === undefined) return block;
    replaced = true;
    return { ...block, text };
  });
  return {
    ...message,
    message: {
      ...message.message,
      content: replaced ? blocks : [{ type: "text" as const, text: briefing.fullText }, ...blocks],
    },
  };
};

/** Claude Code's built-ins by what they do (`claude-agent-sdk`). */
const capabilities = {
  shell: ["Bash", "PowerShell"],
  backgroundShell: ["BashOutput", "KillShell", "KillBash", "Monitor"],
  readFiles: ["Read", "Grep", "Glob"],
  editFiles: ["Edit", "MultiEdit", "Write", "NotebookEdit"],
  webSearch: ["WebSearch"],
  webFetch: ["WebFetch"],
  viewImage: ["Read"],
  subAgents: ["Task", "Agent", "Workflow"],
} as const;

/**
 * All of them, refused by name too in a confined session: its shell would run as the server's OS
 * user, which can mint an owner session. Holds if a later wrapper widens `tools`.
 */
export const builtinTools = [...new Set(Object.values(capabilities).flat())];
/** The one built-in a confined session keeps: it runs at Anthropic and opens nothing from here. */
const CONFINED_SEARCH = "WebSearch";

/**
 * Built-ins an owner turn can't use: they wait for someone at the screen, or Kin does the job
 * itself (kin_ask, kin_defer, kin_schedule). A delegated task keeps them for T3 to answer.
 */
export const OWNER_SEAT_OFF = [
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "EnterWorktree",
  "ExitWorktree",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "PushNotification",
  "RemoteTrigger",
];

export const OWNER_SEAT_NATIVE_TOOLS = ["Bash", "Read", "Edit", "Write", "WebSearch"] as const;

export const OWNER_SEAT_NO_SUBAGENTS = [
  "Agent",
  "Task",
  "Workflow",
  "ListAgents",
  "ReportFindings",
  "SendMessage",
  "TaskStop",
  "DesignSync",
  "Skill",
] as const;

/** What it posts ends with its own signature (`ghSign.ts`), not Claude Code's footer. */
const NO_PROVIDER_FOOTER = {
  attribution: { commit: "", pr: "", sessionUrl: false },
  includeCoAuthoredBy: false,
} as const;

type Options = ClaudeAdapterV2.ClaudeAgentSdkQueryOptions;

/**
 * With ToolSearch on, Claude Code defers MCP tools without `anthropic/alwaysLoad`;
 * Kin's registration controls those markers independently of mounting the server.
 */
const kinTools = (options: Options, plan: KinSessionPlan) =>
  options.mcpServers === undefined || !plan.toolSearch
    ? { search: "false" as const, mcpServers: undefined }
    : { search: "true" as const, mcpServers: options.mcpServers };

const nativeTools = (plan: KinSessionPlan, search: boolean) => {
  if (plan.seat === "delegated") return undefined;
  const lookup = search ? ["ToolSearch"] : [];
  switch (plan.abilities) {
    case "shellAndFiles":
      return [...OWNER_SEAT_NATIVE_TOOLS, ...lookup];
    case "lookup":
      return [...lookup, CONFINED_SEARCH];
    case "none":
      return lookup;
  }
};

// Claude Code 2.1.330 spills long per-hook output to disk before joining SessionStart
// contexts with a newline. Use existing line breaks, so the joined text is byte-identical.
const instructionHookEntries = (text: string) => {
  const entries: string[] = [];
  let start = 0;
  while (text.length - start > 4_000) {
    const end = text.lastIndexOf("\n", start + 4_000);
    if (end <= start) break; // A single over-limit line fails the rendered hook budget test.
    entries.push(text.slice(start, end));
    start = end + 1;
  }
  entries.push(text.slice(start));
  return entries;
};

const sessionContextHooks = (
  hooks: NonNullable<Options["hooks"]>,
  prepared: () => ReturnType<SessionContext.KinSessionContext["Service"]["forThread"]>,
  take: () => string | undefined,
  logCompaction: (summaryLength: number) => Promise<void>,
  leadingInstructions: string | undefined,
): NonNullable<Options["hooks"]> => {
  const append = (
    event: "SessionStart" | "UserPromptSubmit" | "PreCompact" | "PostCompact",
    ...callbacks: ReadonlyArray<HookCallback>
  ): HookCallbackMatcher[] => [
    ...(hooks[event] ?? []),
    { onFailure: "continue", hooks: [...callbacks] },
  ];
  const instructions =
    leadingInstructions === undefined ? [] : instructionHookEntries(leadingInstructions);
  const contextOutput = (additionalContext: string) => ({
    hookSpecificOutput: { hookEventName: "SessionStart" as const, additionalContext },
  });
  return {
    ...hooks,
    SessionStart: append(
      "SessionStart",
      // Compaction and /clear both drop block 0, the only place these seats hold the rules.
      ...instructions.map(
        (entry): HookCallback =>
          async (input) =>
            input.hook_event_name === "SessionStart" &&
            (input.source === "compact" || input.source === "clear")
              ? contextOutput(entry)
              : {},
      ),
      async (input) => {
        if (
          input.hook_event_name !== "SessionStart" ||
          (input.source !== "startup" && input.source !== "compact")
        )
          return {};
        const standing = prepared()?.standing;
        return standing
          ? contextOutput(
              input.source === "compact" && instructions.length > 0 ? `\n${standing}` : standing,
            )
          : {};
      },
    ),
    UserPromptSubmit: append("UserPromptSubmit", async (input) => {
      if (input.hook_event_name !== "UserPromptSubmit") return {};
      const delta = take();
      return delta
        ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: delta } }
        : {};
    }),
    PreCompact: append("PreCompact", async () => ({})),
    PostCompact: append("PostCompact", async (input) => {
      if (input.hook_event_name === "PostCompact")
        await logCompaction(input.compact_summary.length);
      return {};
    }),
  };
};

/**
 * One Kin session on Claude: no settings file (memory might carry a `CLAUDE.md`, `.mcp.json` or
 * hooks; the user's settings carry plugins and env), only the owner's model credentials, and a
 * PreToolUse hook that asks the plan per call.
 */
const apply = (
  options: Options,
  plan: KinSessionPlan,
  session: {
    readonly hook: HookCallbackMatcher | undefined;
    readonly auth: AuthSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly context: SessionContext.KinSessionContext["Service"] | undefined;
    readonly logCompaction: (summaryLength: number) => Promise<void>;
    readonly leadingInstructions: string | undefined;
    readonly forkShortCache: boolean;
  },
): Options => {
  // Narrow, never widen: a dream's `[]` stays `[]` whichever wrapper runs first.
  if (plan.seat === "dream") return { ...options, settingSources: [] };
  const { settings, env } = options;
  const environment = sessionEnvironment(env ?? session.environment);
  const loading = kinTools(options, plan);
  const tools = nativeTools(plan, loading.search === "true");
  const confined = plan.seat === "confined";
  const owner = plan.seat === "owner";
  const conversational = owner || (confined && plan.abilities === "lookup");
  const hooks =
    session.hook === undefined ? undefined : withConfinementHook(options.hooks, session.hook);
  return {
    ...options,
    settingSources: [],
    ...(plan.instructions === undefined
      ? {}
      : {
          systemPrompt: {
            type: "custom" as const,
            // Empty custom text suppresses T3's default append without adding a Kin system block.
            prompt: session.leadingInstructions === undefined ? plan.instructions.text : "",
          },
        }),
    ...(tools === undefined ? {} : { tools }),
    ...(confined
      ? {
          disallowedTools: [
            ...new Set([
              ...(options.disallowedTools ?? []),
              ...builtinTools.filter((name) => !plan.nativeSearch || name !== CONFINED_SEARCH),
            ]),
          ],
        }
      : owner
        ? {
            disallowedTools: [
              ...new Set([
                ...(options.disallowedTools ?? []),
                ...OWNER_SEAT_OFF,
                ...OWNER_SEAT_NO_SUBAGENTS,
              ]),
            ],
          }
        : {}),
    ...(loading.mcpServers === undefined ? {} : { mcpServers: loading.mcpServers }),
    // The user's own MCP servers and plugins could hand a lead a shell again.
    strictMcpConfig: true,
    ...(hooks === undefined
      ? {}
      : {
          hooks:
            owner || session.leadingInstructions !== undefined
              ? sessionContextHooks(
                  hooks,
                  () => (owner ? session.context?.forThread(plan.thread) : undefined),
                  () => (owner ? session.context?.take(plan.thread) : undefined),
                  session.logCompaction,
                  session.leadingInstructions,
                )
              : hooks,
        }),
    // A settings file path can't take keys.
    ...(typeof settings === "string"
      ? {}
      : {
          settings: {
            ...session.auth,
            ...settings,
            ...(confined ? {} : NO_PROVIDER_FOOTER),
            ...(owner
              ? { disableBundledSkills: true, disableWorkflows: true, disableAgentView: true }
              : {}),
            // Its folder is named after the host's account: a lead never sees it (G07).
            autoMemoryEnabled: false,
            autoDreamEnabled: false,
            ...(plan.seat === "owner" ? { idleCompaction: false } : {}),
            env: { ...session.auth.env, ...settings?.env, ENABLE_TOOL_SEARCH: loading.search },
          },
        }),
    env: {
      ...environment,
      ...(plan.shell === undefined
        ? {}
        : {
            PATH: plan.shell.path,
            ...(plan.shell.agentName === undefined ? {} : { KIN_AGENT_NAME: plan.shell.agentName }),
          }),
      ENABLE_TOOL_SEARCH: loading.search,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      ...(session.forkShortCache && plan.thread.startsWith(OWNER_FORK_THREAD_PREFIX)
        ? { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" }
        : conversational && environment.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined
          ? { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" }
          : {}),
      // Wait for Kin's tools before the first request; a different tool block misses the cache.
      ...(plan.seat === "delegated" ? {} : { MCP_CONNECTION_NONBLOCKING: "0" }),
    },
  };
};

const refused = (reason?: string) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse" as const,
    permissionDecision: "deny" as const,
    ...(reason === undefined ? {} : { permissionDecisionReason: reason }),
  },
});

const WEB_READS: ReadonlySet<string> = new Set([
  ...capabilities.webSearch,
  ...capabilities.webFetch,
]);
/** The host of a page fetch's `url`; a search has none. */
const hostOf = (input: unknown) => {
  const url =
    typeof input === "object" && input !== null ? (input as { url?: unknown }).url : undefined;
  return typeof url === "string" && URL.canParse(url) ? new URL(url).hostname : undefined;
};

/**
 * The plan's decision as a PreToolUse hook. It runs in this process before Claude Code's
 * permission modes, so its deny holds under bypassPermissions too; `block` refuses the call if the
 * hook throws or times out. Kin's own tools answer to Kin's gates, except in a delegated task, whose
 * MCP tools are T3's.
 */
const decisionHook = (plan: KinSessionPlan): HookCallbackMatcher => ({
  onFailure: "block",
  hooks: [
    async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const kinTool = input.tool_name.startsWith("mcp__") || input.tool_name === "ToolSearch";
      if (plan.seat === "confined") {
        if (kinTool) return {};
        if (input.tool_name !== CONFINED_SEARCH) return refused();
        const reason = await Effect.runPromise(plan.webSearch);
        return reason === undefined ? {} : refused(reason);
      }
      if (kinTool && plan.seat !== "delegated") return {};
      const reason = await Effect.runPromise(plan.refusal);
      if (reason !== undefined) return refused(reason);
      if (input.tool_name === "Read" && plan.fileRead !== undefined) {
        const file = (input.tool_input as { file_path?: unknown } | undefined)?.file_path;
        const marked = await Effect.runPromise(plan.fileRead(file));
        return marked === undefined ? {} : refused(marked);
      }
      if (!WEB_READS.has(input.tool_name)) return {};
      // What it reads is outside text: the turn is marked before the result reaches the model.
      const marked = await Effect.runPromise(plan.webRead(hostOf(input.tool_input)));
      return marked === undefined ? {} : refused(marked);
    },
  ],
});

const install = <E, R>(base: Layer.Layer<ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, E, R>) =>
  Layer.effect(
    ClaudeAdapterV2.ClaudeAgentSdkQueryRunner,
    Effect.gen(function* () {
      const runner = yield* ClaudeAdapterV2.ClaudeAgentSdkQueryRunner;
      const sessions = yield* KinSessions;
      if (!sessions.enabled) return runner;
      const confiner = yield* makeConfiner();
      const path = yield* Path.Path;
      const context = Option.getOrUndefined(
        yield* Effect.serviceOption(SessionContext.KinSessionContext),
      );
      const settings = yield* Effect.serviceOption(ServerSettingsService);
      const cache = cacheSessionsOf(Option.getOrUndefined(yield* Effect.serviceOption(KinServer)));
      let reportedMissingContext = false;
      const runHook = Effect.runPromiseWith(yield* Effect.context<never>());
      return ClaudeAdapterV2.ClaudeAgentSdkQueryRunner.of({
        ...runner,
        open: Effect.fn("KinClaude.open")(function* (input) {
          const forkThread = input.threadId.startsWith(OWNER_FORK_THREAD_PREFIX);
          const disposable = forkThread ? context?.disposable(input.threadId) : undefined;
          const environment = yield* HostProcess.Environment;
          const plan = yield* sessions.plan({
            threadId: input.threadId,
            cwd: input.options.cwd,
            driver: DRIVER,
            path: (input.options.env ?? environment).PATH,
            // Claude Code turns its ToolSearch off for a model without tool_reference blocks and
            // then lists every tool up front, so a deferred tool stays reachable on any model.
            toolLookup: true,
          });
          if (forkThread && (disposable === undefined || plan?.seat !== "owner"))
            return yield* new ClaudeAdapterV2.ClaudeAgentSdkQueryRunnerError({
              method: "open",
              cause: { _tag: "KinDisposableWakeNotPrepared" },
            });
          if (plan === undefined) return yield* runner.open(input);
          if (
            plan.seat === "owner" &&
            !input.refresh &&
            context === undefined &&
            !reportedMissingContext &&
            Option.isSome(settings)
          ) {
            const carryEnabled = yield* settings.value.getSettings.pipe(
              Effect.map(({ kinSessionCarry }) => kinSessionCarry),
              Effect.orElseSucceed(() => false),
            );
            if (carryEnabled && !reportedMissingContext) {
              reportedMissingContext = true;
              yield* Effect.logError("Kin Claude owner seat is missing KinSessionContext");
            }
          }
          const leadingInstructions =
            plan.instructions?.placement === "leadingBlock" ? plan.instructions.text : undefined;
          const host =
            forkThread && Option.isSome(settings)
              ? yield* settings.value.getSettings.pipe(Effect.option)
              : Option.none();
          const forkSource =
            !input.refresh &&
            forkThread &&
            plan.seat === "owner" &&
            input.options.sessionId !== undefined
              ? context?.takeForkSource(input.threadId)
              : undefined;
          const chosenId = input.options.sessionId;
          const options = apply(input.options, plan, {
            // The refresh already denies all tools; the normal policy hook could mark a wake-up.
            hook: input.refresh ? undefined : decisionHook(plan),
            auth: yield* confiner.ownerAuth(input.options.env),
            environment,
            context,
            leadingInstructions,
            forkShortCache: Option.exists(host, (settings) => settings.kinForkShortCache),
            logCompaction: (summaryLength) =>
              runHook(
                Effect.logDebug("kin.claude.compact_summary", {
                  threadId: plan.thread,
                  summaryLength,
                }),
              ),
          });
          if (
            (plan.seat === "owner" || (plan.seat === "confined" && plan.abilities === "lookup")) &&
            context !== undefined &&
            !input.refresh
          ) {
            const home = options.env?.HOME ?? (yield* HostProcess.HomeDirectory);
            const configured = options.env?.CLAUDE_CONFIG_DIR?.trim();
            const root = configured
              ? path.resolve(options.cwd ?? ".", configured)
              : path.join(home, ".claude");
            context.trackConfig(plan.thread, path.join(root, "projects"));
          }
          const ttl = options.env?.CLAUDE_CODE_PROMPT_CACHE_TTL;
          const block =
            leadingInstructions === undefined
              ? undefined
              : {
                  type: "text" as const,
                  text: leadingInstructions,
                  cache_control: {
                    type: "ephemeral" as const,
                    ...(ttl === "5m" || ttl === "1h" ? { ttl } : {}),
                  },
                };
          const open = (options: Options) =>
            runner
              .open({
                ...input,
                options,
                ...(block === undefined || input.refresh || options.resume !== undefined
                  ? {}
                  : { leadingCacheBlock: block }),
              })
              .pipe(Effect.map((query) => ({ query, options })));
          const briefing = disposable?.briefing;
          const reopenFresh = Effect.fn("KinClaude.reopenDisposable")(function* (
            briefing: SessionContext.ForkBriefing,
          ) {
            const { resume: _resume, forkSession: _forkSession, ...fresh } = options;
            const sessionId = yield* runner.allocateSessionId;
            yield* briefing.onFresh;
            context?.take(input.threadId);
            const opened = yield* open({ ...fresh, sessionId });
            let first = true;
            const query: ClaudeAdapterV2.ClaudeAgentSdkQuerySession = {
              ...opened.query,
              offer: (message, onQueued) =>
                Effect.suspend(() => {
                  const offered = first ? fullForkOffer(message, briefing) : message;
                  return opened.query
                    .offer(offered, () => {
                      first = false;
                      onQueued?.();
                    })
                    .pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          first = false;
                        }),
                      ),
                    );
                }),
            };
            return { ...opened, query };
          });
          const opened = yield* !input.refresh && chosenId !== undefined && briefing !== undefined
            ? forkSource === undefined || forkSource === chosenId
              ? reopenFresh(briefing)
              : open({
                  ...options,
                  sessionId: chosenId,
                  resume: forkSource,
                  forkSession: true,
                }).pipe(
                  Effect.catchIf(
                    (error) => Predicate.isTagged(error.cause, "ClaudeQueryStartupExitError"),
                    () => reopenFresh(briefing),
                  ),
                )
            : open(options);
          const { query } = opened;
          if (
            cache === undefined ||
            input.refresh ||
            (block === undefined && !forkThread) ||
            (plan.seat !== "owner" && plan.seat !== "confined") ||
            Option.isNone(settings)
          )
            return query;
          const current = forkThread ? host : yield* settings.value.getSettings.pipe(Effect.option);
          if (Option.isNone(current)) return query;
          return yield* cache.observeQuery(
            {
              options: opened.options,
              block,
              threadId: plan.thread,
              seat: plan.seat,
            },
            current.value,
            query,
          );
        }),
      });
    }),
  ).pipe(Layer.provide(Layer.merge(base, KinSessions.layer)));

export const claude = {
  driver: DRIVER,
  lookup: "provider",
  turnContextBeside: true,
  capabilities,
  install,
} satisfies KinProvider<ClaudeAdapterV2.ClaudeAgentSdkQueryRunner>;
