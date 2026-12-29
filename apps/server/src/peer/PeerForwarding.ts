import { type Project } from "@t3tools/contracts/project";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  type OrchestratorMcpEnvironmentLinksResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import * as BotThreads from "../bots/BotThreads.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  assertRemoteBotProjectAllowed,
  isHiddenBotProject,
  isRemoteBotListUnavailable,
  RemoteBotListTool,
  remoteBrainRootsFromBotPaths,
  RemoteProjectReadTool,
  resolveEffectiveCallerRuntimeMode,
} from "../mcp/botOrchestrationAccess.ts";
import { resolveRuntimeMode, runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  readCaller,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  assertPrivateEnvironmentOwner,
  capturePrivateBotOwnershipDeps,
  checkPrivateEnvironmentAccess,
  privateBotBindingWith,
} from "./privateBotEnvironment.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

type Scope = McpInvocationContext.McpInvocationScope;

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    /** `t3_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      questionCursor?: string,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

/**
 * The next step for an agent whose machine is not in the list: without it, an
 * empty list reads as a dead end and agents go looking elsewhere, and an agent
 * looking for the machine it is on takes that one for unlinked.
 */
export const notListedHint = (hereLabel: string) =>
  `This machine, ${JSON.stringify(hereLabel)}, is left out: you are already running on it. Any other machine not listed is not linked yet: call t3_environment_link with a hint from the user's words.`;

const isRuntimeMode = Schema.is(RuntimeMode);

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': (?:Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: |Expected no excess property\s+at \["beforePosition"\])/;
export const refusesBeforePosition = (failure: {
  readonly code: string;
  readonly message: string;
}) => failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const ownershipDeps = yield* capturePrivateBotOwnershipDeps;
  const constructedBots = yield* Effect.serviceOption(BotThreads.BotThreads);
  const constructedPolicy = yield* Effect.serviceOption(ManagedPolicy.ManagedPolicy);

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  const isBotCaller = Effect.fnUntraced(function* (scope: Scope) {
    if (scope.capabilities.has("bot")) return true;
    if (scope.thread === undefined) return false;
    const bots = Option.orElse(
      yield* Effect.serviceOption(BotThreads.BotThreads),
      () => constructedBots,
    );
    if (Option.isNone(bots)) return false;
    const bot = yield* bots.value
      .forThread(scope.thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (bot === null) {
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "Unable to verify bot permissions for this thread.",
      });
    }
    return bot !== undefined;
  });

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const prepareForward = Effect.fn("PeerForwarding.prepareForward")(function* (
    scope: Scope,
    parameters: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
  ) {
    const { caller, limits: rawLimits } = yield* forwardingCaller(scope);
    const effective = yield* resolveEffectiveCallerRuntimeMode({
      scope,
      fallbackRuntimeMode: rawLimits.runtimeMode,
      botThreads: constructedBots,
      managedPolicy: constructedPolicy,
    });
    const limits = { ...rawLimits, runtimeMode: effective.runtimeMode };
    // Recheck private-machine ownership on every forwarded call (discovery, execution, read, wait,
    // and interrupt), so a sign-out or account switch invalidates stale listings and active sessions.
    yield* assertPrivateEnvironmentOwner(environmentId, ownershipDeps);
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    if (isRuntimeMode(args.runtimeMode)) {
      yield* resolveRuntimeMode(limits.runtimeMode, args.runtimeMode);
    }
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
    if (typeof args.clientRequestId === "string") {
      args.clientRequestId = yield* scopedRequestId(scope.requestNamespace, args.clientRequestId);
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    const isBot = scope.capabilities.has("bot") || effective.bot !== undefined;
    return { args, limits, sender, isBot };
  });

  const forwardDirect = Effect.fn("PeerForwarding.forwardDirect")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
  ) {
    const { args, limits, sender } = yield* prepareForward(
      scope,
      parameters,
      environmentId,
      params,
    );
    return yield* peers.call({
      environmentId,
      tool: toolName,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      success: success as Schema.Decoder<A>,
    });
  });

  const loadRemoteBrainRoots = Effect.fn("PeerForwarding.loadRemoteBrainRoots")(function* (
    scope: Scope,
    environmentId: EnvironmentId,
  ) {
    return yield* forwardDirect<{ readonly bots: ReadonlyArray<{ readonly brainPath?: string }> }>(
      scope,
      RemoteBotListTool.name,
      RemoteBotListTool.parametersSchema,
      RemoteBotListTool.successSchema,
      environmentId,
      { includeDisabled: true },
    ).pipe(
      Effect.map((listed) => remoteBrainRootsFromBotPaths(listed.bots.map((bot) => bot.brainPath))),
      Effect.catchIf(isRemoteBotListUnavailable, () => Effect.succeed<ReadonlyArray<string>>([])),
    );
  });

  const validateRemoteBotProjectId = Effect.fn("PeerForwarding.validateRemoteBotProjectId")(
    function* (
      scope: Scope,
      environmentId: EnvironmentId,
      projectId: ProjectId,
      existingWorktreePath?: string,
    ) {
      const project = yield* forwardDirect<Project>(
        scope,
        RemoteProjectReadTool.name,
        RemoteProjectReadTool.parametersSchema,
        RemoteProjectReadTool.successSchema,
        environmentId,
        { projectId },
      );
      yield* assertRemoteBotProjectAllowed(project);
      const remoteBrainRoots = yield* loadRemoteBrainRoots(scope, environmentId);
      if (remoteBrainRoots.length > 0) {
        yield* assertRemoteBotProjectAllowed(project, remoteBrainRoots);
      }
      if (existingWorktreePath !== undefined) {
        yield* assertRemoteBotProjectAllowed(
          { ...project, workspaceRoot: existingWorktreePath },
          remoteBrainRoots,
        );
      }
    },
  );

  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    questionCursor?: string,
  ) {
    const { args, limits, sender, isBot } = yield* prepareForward(
      scope,
      parameters,
      environmentId,
      params,
    );
    if (
      isBot &&
      (toolName === "t3_thread_launch" || toolName === "orchestrator_capabilities") &&
      typeof args.projectId === "string"
    ) {
      const strategy = args.workspaceStrategy;
      const existingWorktreePath =
        toolName === "t3_thread_launch" &&
        typeof strategy === "object" &&
        strategy !== null &&
        "type" in strategy &&
        strategy.type === "existing_worktree" &&
        "worktreePath" in strategy &&
        typeof strategy.worktreePath === "string"
          ? strategy.worktreePath
          : undefined;
      yield* validateRemoteBotProjectId(
        scope,
        environmentId,
        ProjectId.make(args.projectId),
        existingWorktreePath,
      );
    }
    return yield* peers.call({
      environmentId,
      tool: toolName,
      questionCursor,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      success: success as Schema.Decoder<A>,
    });
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (scope, environmentId, input) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (
    scope,
    environmentId,
    input,
    questionCursor,
  ) =>
    forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
      questionCursor,
    );

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  const call: PeerForwarding["Service"]["call"] = (scope, tool, environmentId, params) => {
    const forwardTool = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(scope, tool.name, tool.parametersSchema, tool.successSchema, environmentId, args);
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> = Effect.gen(
      function* () {
        const result =
          tool.name === "t3_thread_wait"
            ? ((yield* validateThreadWaitTimeoutMs(
                (params as OrchestratorMcpThreadWaitInput).timeoutMs,
              ).pipe(
                Effect.flatMap((timeoutMs) =>
                  waitForThread(scope, environmentId, {
                    ...(params as OrchestratorMcpThreadWaitInput),
                    timeoutMs,
                  }),
                ),
              )) as Tool.Success<typeof tool>)
            : newest === undefined
              ? yield* forwardTool(params)
              : yield* readNewestOrRetry(forwardTool, newest, params);
        if (tool.name !== "t3_project_read" && tool.name !== "t3_project_list") return result;
        if (!(yield* isBotCaller(scope))) return result;
        if (tool.name === "t3_project_read") {
          const project = result as unknown as Project;
          if (yield* isHiddenBotProject(project, true)) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The project was not found.",
            });
          }
          const remoteBrainRoots = yield* loadRemoteBrainRoots(scope, environmentId);
          if (
            remoteBrainRoots.length > 0 &&
            (yield* isHiddenBotProject(project, true, remoteBrainRoots))
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The project was not found.",
            });
          }
          return result;
        }
        if (tool.name === "t3_project_list") {
          const page = result as unknown as {
            readonly projects: ReadonlyArray<Project>;
            readonly nextCursor: number | null;
          };
          const nonBuiltin: Array<Project> = [];
          for (const project of page.projects) {
            if (yield* isHiddenBotProject(project, true)) continue;
            nonBuiltin.push(project);
          }
          if (nonBuiltin.length === 0) {
            return { ...page, projects: nonBuiltin } as Tool.Success<typeof tool>;
          }
          const remoteBrainRoots = yield* loadRemoteBrainRoots(scope, environmentId);
          if (remoteBrainRoots.length === 0) {
            return { ...page, projects: nonBuiltin } as Tool.Success<typeof tool>;
          }
          const visible: Array<Project> = [];
          for (const project of nonBuiltin) {
            if (yield* isHiddenBotProject(project, true, remoteBrainRoots)) continue;
            visible.push(project);
          }
          return { ...page, projects: visible } as Tool.Success<typeof tool>;
        }
        return result;
      },
    );
    return Effect.andThen(requireEnabled, forwarded);
  };

  /** The bot's next step when the owner's private machine is not in the list. */
  const BOT_NOT_LISTED =
    "If the owner's private machine is missing, have them connect it in The Hub. Use other links only when the owner explicitly selects them. Never ask for a pairing code or credentials in chat.";
  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      const isBot = yield* isBotCaller(scope);
      const binding = isBot ? yield* privateBotBindingWith(ownershipDeps) : undefined;
      const hasPinnedLink =
        binding !== undefined &&
        listed.some((link) => link.environmentId === binding.environmentId);
      const pinnedDenial = hasPinnedLink
        ? yield* checkPrivateEnvironmentAccess(binding.environmentId, ownershipDeps)
        : undefined;
      const verifiedPrivateId =
        hasPinnedLink && pinnedDenial === undefined ? binding.environmentId : undefined;
      return {
        environmentId: scope.environmentId,
        links: listed.map((link) => {
          const base = {
            environmentId: link.environmentId,
            label: link.label,
            status: link.status,
            access: link.access,
            expiresAt: DateTime.formatIso(link.expiresAt),
            lastError: link.lastError,
          };
          if (!isBot) return base;
          const blockers: Array<string> = [];
          if (link.status === "expired") {
            blockers.push("Link has expired and must be linked again on that machine.");
          } else if (link.status === "unreachable") {
            blockers.push("Linked machine is currently unreachable.");
          }
          if (link.access === "read-only") {
            blockers.push(
              "Link has read-only access; writable access is required to delegate tasks.",
            );
          }
          if (binding?.environmentId === link.environmentId && pinnedDenial !== undefined) {
            blockers.push(pinnedDenial.message);
          }
          return {
            ...base,
            privateForOwner: verifiedPrivateId === link.environmentId,
            canDelegate: blockers.length === 0,
            ...(blockers.length === 0 ? {} : { delegationBlockers: blockers }),
          };
        }),
        notListed: isBot ? BOT_NOT_LISTED : notListedHint((yield* environment.getDescriptor).label),
      };
    },
  );

  return PeerForwarding.of({
    call,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
