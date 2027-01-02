import {
  type McpServerConfig,
  type McpServerTransport,
  type McpServerName,
  type ResolvedMcpServer,
  mcpServerTransportSummary,
  mcpServerVariableRecord,
} from "@t3tools/contracts/agentTools";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  type McpGatewayServerInput,
  type McpGatewaySignOutInput,
  type McpGatewayServers,
  type McpGatewayServersInput,
  type McpServerIcons as McpServerIconsResult,
  type McpGatewaySignInCompleteInput,
  type McpGatewaySignInStartResult,
  type ProviderMcpSignInCompleteInput,
  type ProviderMcpSignInCompleteResult,
  type ProviderMcpSignInStartInput,
  type ProviderMcpSignInStartResult,
  ProviderMcpSignInError,
} from "@t3tools/contracts/provider";
import type {
  ServerSettings as ServerSettingsValue,
  ServerSettingsError,
} from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpServerIcons from "../mcp/McpServerIcons.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { gatewayCandidate, gatewayStillAllows } from "../mcp/mcpGatewayPolicy.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";
import { agentTools, resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * Signs an agent's MCP server in through the session that reported it needs
 * one. Agents keep the credential themselves, so this never starts a session.
 * With the MCP gateway on, T3 signs a server it can relay in itself and keeps the token.
 */
export class McpSignIn extends Context.Service<
  McpSignIn,
  {
    readonly start: (
      input: ProviderMcpSignInStartInput,
    ) => Effect.Effect<ProviderMcpSignInStartResult, ProviderMcpSignInError>;
    readonly complete: (
      input: ProviderMcpSignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    /**
     * The environment's servers as the gateway sees them, or one project's own, for
     * Settings → Tools. No secrets.
     */
    readonly gatewayServers: (
      input: McpGatewayServersInput,
    ) => Effect.Effect<McpGatewayServers, ServerSettingsError>;
    /** Each server's icon, without the status checks `gatewayServers` makes. */
    readonly serverIcons: Effect.Effect<McpServerIconsResult, ServerSettingsError>;
    /** T3's own sign-in to one of the environment's servers or a project's own, outside any thread. */
    readonly gatewaySignInStart: (
      input: McpGatewayServerInput,
    ) => Effect.Effect<McpGatewaySignInStartResult, ProviderMcpSignInError>;
    readonly gatewaySignInComplete: (
      input: McpGatewaySignInCompleteInput,
    ) => Effect.Effect<ProviderMcpSignInCompleteResult, ProviderMcpSignInError>;
    /** Forgets T3's sign-in; agents routed to the server are asked to sign in again. */
    readonly gatewaySignOut: (
      input: McpGatewaySignOutInput,
    ) => Effect.Effect<void, ProviderMcpSignInError>;
    /**
     * Saves one of the environment's servers for an agent, `null` removing it. A grant left at an
     * address it newly takes goes first, so a failure stops the save; a removed or changed
     * address is signed out after it, and a server that signs in with OAuth asks the agent's
     * thread for a sign-in. A save settings refuse, such as under a policy lock, changes nothing.
     */
    readonly saveServer: (input: {
      readonly threadId: ThreadId | undefined;
      readonly name: McpServerName;
      readonly config: McpServerConfig | null;
      /** Whether it starts with every session; undefined leaves that as it is. */
      readonly eager?: boolean | undefined;
    }) => Effect.Effect<ServerSettingsValue, ServerSettingsError | ProviderMcpSignInError>;
  }
>()("t3/mcpApps/McpSignIn") {}

/** How long a server may take to say whether it takes a sign-in before the page shows none. */
const GATEWAY_STATUS_WAIT = "10 seconds";

const isSignInError = Schema.is(ProviderMcpSignInError);

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

  const gateway = yield* Effect.serviceOption(McpGateway.McpGateway);
  const oauth = yield* Effect.serviceOption(McpClientOAuth.McpClientOAuth);
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);

  const fail = (server: string, detail: string) => new ProviderMcpSignInError({ server, detail });

  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  /**
   * Servers with `${NAME}` references expanded as agents' sessions expand them, so T3 signs in to
   * the address agents reach. One whose variable isn't set keeps its references.
   */
  const expanded = Effect.fn("McpSignIn.expanded")(function* (
    servers: ReadonlyArray<ResolvedMcpServer>,
  ) {
    const names = environmentReferenceNames(servers);
    if (names.length === 0) return servers;
    const environment = yield* HostProcess.Environment;
    const unset = names.filter((name) => environment[name] === undefined);
    const shell: Partial<Record<string, string>> =
      unset.length === 0 || Option.isNone(spawner)
        ? {}
        : yield* readLoginShellVariables(unset).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            Effect.orElseSucceed(() => ({})),
          );
    const lookup = (name: string) => environment[name] ?? shell[name];
    // One at a time, so each result lines up with its input even when names repeat.
    return servers.map(
      (server) => expandEnvironmentReferences([server], lookup).servers[0] ?? server,
    );
  });
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const notices = yield* McpSignInNotices.McpSignInNotices;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const signedIn = Effect.fn("McpSignIn.signedIn")(
    function* (server: string, target: ProviderMcpSignInStartInput | McpGatewayServerInput) {
      yield* mcpSessions.clearStartupFailures(
        (entry) =>
          entry.name === server &&
          (!("threadId" in target)
            ? target.projectId === undefined
              ? entry.definedBy === "settings"
              : entry.definedBy === "project" && entry.projectId === target.projectId
            : entry.signIn?.threadId === target.threadId &&
              entry.signIn.providerThreadId === target.providerThreadId),
      );
      if (Option.isNone(settings)) return;
      const current = yield* settings.value.getSettings;
      if (current.dismissedMcpSignIns.includes(server)) {
        yield* settings.value.updateSettings({
          dismissedMcpSignIns: current.dismissedMcpSignIns.filter((name) => name !== server),
        });
      }
    },
    Effect.ignoreCause({ log: true }),
  );
  const gatewayDenial = Option.isNone(settings)
    ? undefined
    : managedCapabilityDenial(settings.value.managedPolicy, "mcpGateway");
  /**
   * Who runs each sign-in, fixed when it starts, so completion can't switch owners. Each start
   * stores a new entry, so a completion clears only its own, never a newer attempt's.
   */
  const owners = new Map<string, { readonly owner: "t3" | "agent" }>();
  const startLocks = yield* KeyedLock.make<string>();
  const ownerKey = (input: ProviderMcpSignInStartInput) =>
    `${input.threadId}\u0000${input.providerThreadId}\u0000${input.server}`;

  /**
   * The server, when T3 signs it in itself for the gateway rather than the agent: no
   * policy turns it off, and the card's provider thread on the provider instance the gateway routed for.
   */
  const gatewayTarget = Effect.fn("McpSignIn.gatewayTarget")(function* (
    input: ProviderMcpSignInStartInput,
  ) {
    if (Option.isNone(gateway) || Option.isNone(oauth) || gatewayDenial !== undefined) {
      return undefined;
    }
    const projection = yield* threadManagement.getThreadRecords(
      input.threadId,
      ["providerThreads"],
      { providerThreadIds: [input.providerThreadId] },
    );
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === input.providerThreadId,
    );
    if (providerThread === undefined) return undefined;
    const routed = yield* gateway.value.signInTarget(
      input.threadId,
      providerThread.providerInstanceId,
      input.server,
    );
    if (Option.isNone(settings)) return undefined;
    const read = yield* Effect.all([
      settings.value.getSettings,
      projections.getThreadShell(input.threadId),
    ]).pipe(Effect.option);
    if (Option.isNone(read)) return undefined;
    const [current, thread] = read.value;
    // A route was recorded when the session was prepared; the server must still be configured the
    // same way now. One added since isn't routed yet: signed in, its session reopens with it.
    // Configured differently since, the route gives way to the server as it is now.
    const candidate =
      routed !== undefined && gatewayStillAllows(current, thread, routed)
        ? routed
        : gatewayCandidate(current, thread, input.server);
    if (candidate === undefined || !gatewayStillAllows(current, thread, candidate)) {
      return undefined;
    }
    const [server] = routed === candidate ? [candidate] : yield* expanded([candidate]);
    return server?.transport.type === "http" &&
      parseCredentialDestination(server.transport.url) !== undefined
      ? { server, oauth: oauth.value }
      : undefined;
  });

  /**
   * A live process keeps the config it opened with, so where the provider can't replace it, an
   * idle one closes and the next message reopens it through the gateway. A busy one picks the
   * sign-in up when it next reopens.
   */
  const reopenThroughGateway = Effect.fn("McpSignIn.reopenThroughGateway")(
    function* (input: ProviderMcpSignInStartInput) {
      const projection = yield* threadManagement.getThreadRecords(
        input.threadId,
        ["providerThreads"],
        { providerThreadIds: [input.providerThreadId] },
      );
      const providerSessionId = projection.providerThreads.find(
        (candidate) => candidate.id === input.providerThreadId,
      )?.providerSessionId;
      if (providerSessionId == null || !(yield* providerSessions.isLive(providerSessionId))) return;
      // Background tasks, live requests and other threads' work outlive a turn; closing the
      // process would kill them, so any of those, or a failed check, keeps the session.
      // Read here: the release runs the check below while it holds the session.
      const runtime = Option.getOrUndefined(
        yield* providerSessions.get(providerSessionId, { touchActivity: false }),
      );
      const unfinished = Effect.gen(function* () {
        const others = yield* providerSessions.otherWorkingThreads({
          providerSessionId,
          threadId: input.threadId,
        });
        if (others.length > 0) return true;
        // Work only the process knows of, such as a command still running after its turn ended.
        if (runtime?.hasPendingBackgroundWork && (yield* runtime.hasPendingBackgroundWork)) {
          return true;
        }
        const records = yield* projections.getThreadRecords(
          input.threadId,
          ["runs", "runtimeRequests", "providerThreads"],
          {
            runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
            runtimeRequestStatuses: ["pending"],
          },
        );
        return (
          // A turn still starting on the session has not marked it busy yet. One that opens the
          // session after this read replaces its live entry, so the release checks again.
          records.runs.length > 0 ||
          records.runtimeRequests.some(
            (request) =>
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId,
          ) ||
          records.providerThreads.some(
            (providerThread) =>
              providerThread.providerSessionId === providerSessionId &&
              (providerThread.pendingBackgroundTasks ?? []).length > 0,
          )
        );
      }).pipe(Effect.orElseSucceed(() => true));
      const released = yield* providerSessions.releaseUnlessBusy({
        providerSessionId,
        ownProviderThreadIds: [],
        throughRunOrdinal: 0,
        keepIf: unfinished,
        reason: "manual_shutdown",
        detail: `Signed in to ${input.server}; reopening through T3's MCP gateway.`,
      });
      if (!released) {
        yield* Effect.logInfo("mcp-sign-in.reopen-deferred", {
          threadId: input.threadId,
          server: input.server,
          reason: "busy",
        });
      }
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("mcp-sign-in.reopen-failed", {
            threadId: input.threadId,
            server: input.server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }),
        ),
      ),
  );
  const stopped = (server: string) =>
    fail(server, "The agent session has ended. Send a message, then sign in again.");

  const resolve = Effect.fn("McpSignIn.resolve")(function* (input: ProviderMcpSignInStartInput) {
    const projection = yield* threadManagement.getThreadRecords(
      input.threadId,
      ["providerThreads"],
      { providerThreadIds: [input.providerThreadId] },
    );
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === input.providerThreadId,
    );
    if (providerThread?.providerSessionId == null) return yield* stopped(input.server);
    const runtime = Option.getOrUndefined(
      yield* providerSessions.get(providerThread.providerSessionId),
    );
    if (runtime === undefined) return yield* stopped(input.server);
    if (runtime.mcpSignIn === undefined) {
      return yield* fail(input.server, "This agent can't sign MCP servers in from T3 Code.");
    }
    return { providerThread, mcpSignIn: runtime.mcpSignIn };
  });

  /** Adapter and lookup failures can echo URLs or tokens, so callers see only a generic line. */
  const toSignInError = (input: ProviderMcpSignInStartInput, detail: string) => (cause: unknown) =>
    isSignInError(cause)
      ? Effect.fail(cause)
      : Predicate.isTagged(cause, "ProviderAdapterSessionStoppedError")
        ? Effect.fail(stopped(input.server))
        : Effect.logWarning("mcp-sign-in.failed", {
            threadId: input.threadId,
            server: input.server,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }).pipe(Effect.andThen(Effect.fail(fail(input.server, detail))));

  /**
   * A session routed for a sign-in that ended reaches the gateway, where the agent's own sign-in
   * finds nothing. The server stops being T3's: the live session gets its own address back, or
   * where the provider can't take one, reopens with it once idle.
   */
  const handBackToAgent = Effect.fn("McpSignIn.handBackToAgent")(
    function* (
      input: ProviderMcpSignInStartInput,
      target: {
        readonly server: ResolvedMcpServer;
        readonly oauth: McpClientOAuth.McpClientOAuth["Service"];
      },
    ) {
      if (Option.isNone(gateway)) return;
      if ((yield* target.oauth.signInState(target.server)) !== "ended") return;
      yield* target.oauth.forgetEnded(target.server);
      if (!(yield* gateway.value.routes(input.threadId, input.server))) return;
      const session = yield* mcpSessions.read(input.threadId);
      const direct = yield* gateway.value.directServer(input.threadId, input.server);
      const repoint = Option.getOrUndefined(yield* resolve(input).pipe(Effect.option));
      const tools = session?.tools;
      const handed =
        session !== undefined &&
        tools !== undefined &&
        direct !== undefined &&
        repoint?.mcpSignIn.repoint !== undefined &&
        (yield* repoint.mcpSignIn
          .repoint({ providerThread: repoint.providerThread, server: direct })
          .pipe(
            Effect.as(true),
            Effect.catchCause(() => Effect.succeed(false)),
          ));
      if (!handed) return yield* reopenThroughGateway(input);
      yield* gateway.value.unrouteServer(input.threadId, input.server);
      yield* mcpSessions.set({
        ...session,
        tools: agentTools(
          tools.servers.map((candidate) => (candidate.name === input.server ? direct : candidate)),
          tools.disabledSkills,
          tools.disabledAgentMcpServers,
        ),
      });
    },
    Effect.ignoreCause({ log: true }),
  );

  const start = Effect.fn("McpSignIn.start")(
    function* (input: ProviderMcpSignInStartInput) {
      const key = ownerKey(input);
      const target = yield* gatewayTarget(input);
      if (target !== undefined) {
        const started = yield* target.oauth.start(target.server).pipe(Effect.result);
        if (started._tag === "Success") {
          owners.set(key, { owner: "t3" });
          return { authorizationUrl: started.success.authorizationUrl, signedInAt: null };
        }
        // T3 refused where the server sends its sign-in: nothing else may sign it in either.
        if (started.failure.untrusted === true) {
          return yield* fail(input.server, started.failure.detail);
        }
        // T3 can't sign this one in; the agent's own sign-in still can, and then the server
        // stays the agent's rather than the gateway's.
        yield* handBackToAgent(input, target);
        const native = yield* resolve(input).pipe(Effect.option);
        if (Option.isNone(native)) return yield* fail(input.server, started.failure.detail);
      }
      const { providerThread, mcpSignIn } = yield* resolve(input);
      const { authorizationUrl } = yield* mcpSignIn.start({
        providerThread,
        server: input.server,
      });
      owners.set(key, { owner: "agent" });
      if (authorizationUrl === null) yield* signedIn(input.server, input);
      return {
        authorizationUrl,
        signedInAt: authorizationUrl === null ? DateTime.formatIso(yield* DateTime.now) : null,
      };
    },
    (effect, input) =>
      startLocks
        .withLock(ownerKey(input), effect)
        .pipe(Effect.catch(toSignInError(input, `Couldn't start the sign-in to ${input.server}.`))),
  );

  /** Whether the thread's recorded route to the server still matches its current config. */
  const routeCurrent = Effect.fn("McpSignIn.routeCurrent")(
    function* (input: ProviderMcpSignInStartInput) {
      if (Option.isNone(gateway) || Option.isNone(settings)) return false;
      const projection = yield* threadManagement.getThreadRecords(
        input.threadId,
        ["providerThreads"],
        { providerThreadIds: [input.providerThreadId] },
      );
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === input.providerThreadId,
      );
      if (providerThread === undefined) return false;
      const routed = yield* gateway.value.signInTarget(
        input.threadId,
        providerThread.providerInstanceId,
        input.server,
      );
      if (routed === undefined) return false;
      const [current, thread] = yield* Effect.all([
        settings.value.getSettings,
        projections.getThreadShell(input.threadId),
      ]);
      return gatewayStillAllows(current, thread, routed);
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  /**
   * Points the live session at the gateway for a server it reaches directly, so one with
   * unfinished work takes the sign-in without closing. False leaves the session and its routes as
   * they were.
   */
  const repointThroughGateway = Effect.fn("McpSignIn.repointThroughGateway")(
    function* (input: ProviderMcpSignInStartInput) {
      if (Option.isNone(gateway)) return false;
      const live = yield* resolve(input);
      const repoint = live.mcpSignIn.repoint;
      const session = yield* mcpSessions.read(input.threadId);
      const tools = session?.tools;
      if (repoint === undefined || session === undefined || tools === undefined) return false;
      const server = yield* gateway.value.routeServer({
        threadId: input.threadId,
        credentialId: session.providerSessionId,
        name: input.server,
        endpoint: session.endpoint,
        authorizationHeader: session.authorizationHeader,
      });
      if (server === undefined) return false;
      // The route must exist before the provider connects through it, so a refusal takes it back:
      // a route the process doesn't use would send every later sign-in to `reconnect`.
      const accepted = yield* repoint({ providerThread: live.providerThread, server }).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      );
      if (!accepted) {
        yield* gateway.value.unrouteServer(input.threadId, input.server);
        return false;
      }
      yield* mcpSessions.set({
        ...session,
        tools: agentTools(
          tools.servers.map((candidate) => (candidate.name === input.server ? server : candidate)),
          tools.disabledSkills,
          tools.disabledAgentMcpServers,
        ),
      });
      return true;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => false)),
  );

  /**
   * After T3 signs a server in: a server already routed takes the new grant on its next request,
   * but a provider that failed it at startup has to connect it again, in the same session. One the
   * agent still holds natively is pointed at the gateway, or its session reopened through it.
   */
  const connectSignedIn = Effect.fn("McpSignIn.connectSignedIn")(function* (
    input: ProviderMcpSignInStartInput,
  ) {
    const routed = Option.isSome(gateway)
      ? yield* gateway.value.routes(input.threadId, input.server)
      : false;
    // A route recorded for the server as it was configured then would reach the old address.
    const current = yield* routeCurrent(input);
    if (!routed && current && (yield* repointThroughGateway(input))) return;
    if (!routed || !current) return yield* reopenThroughGateway(input);
    const live = yield* resolve(input).pipe(Effect.option);
    if (Option.isNone(live)) return;
    const reconnect = live.value.mcpSignIn.reconnect;
    if (reconnect === undefined) return yield* reopenThroughGateway(input);
    yield* reconnect({ providerThread: live.value.providerThread, server: input.server });
  });

  const complete = Effect.fn("McpSignIn.complete")(
    function* (input: ProviderMcpSignInCompleteInput) {
      const key = ownerKey(input);
      const attempt = owners.get(key);
      if (attempt === undefined) {
        return yield* fail(input.server, `Start the sign-in to ${input.server} again.`);
      }
      const forget = () => {
        if (owners.get(key) === attempt) owners.delete(key);
      };
      if (attempt.owner === "t3") {
        // The provider instance and the server must all still route through T3.
        const target = yield* gatewayTarget(input);
        if (target === undefined) {
          forget();
          return yield* fail(input.server, `Start the sign-in to ${input.server} again.`);
        }
        yield* target.oauth
          .complete(target.server, input.callbackUrl)
          .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
        forget();
        yield* signedIn(input.server, input);
        yield* connectSignedIn(input);
        return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
      }
      const { providerThread, mcpSignIn } = yield* resolve(input);
      yield* mcpSignIn.complete({
        providerThread,
        server: input.server,
        callbackUrl: input.callbackUrl,
      });
      yield* signedIn(input.server, input);
      return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
    },
    (effect, input) =>
      effect.pipe(
        Effect.catch(toSignInError(input, `Couldn't finish the sign-in to ${input.server}.`)),
      ),
  );

  /**
   * The environment's own servers, or one project's own, from current settings with secrets
   * materialized. A project's switch on an inherited server is not a server of its own.
   */
  const configuredServers = Effect.fn("McpSignIn.configuredServers")(function* (
    projectId: ProjectId | undefined,
  ) {
    const none = {
      enabled: false,
      servers: [] as const,
      switchedOn: new Set<string>(),
      summaries: new Map<string, string>(),
    };
    if (Option.isNone(settings)) return none;
    // A failed read is reported: an empty list would look like no servers at all.
    const current = yield* settings.value.getSettings;
    // Every configured server, switched off ones included, so a sign-in they hold can go.
    const switchedOn = new Set(
      resolveAgentTools(current, projectId ?? null).servers.map((server) => server.name),
    );
    const own =
      projectId === undefined
        ? current.mcpServers
        : (current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    const saved = Object.entries(own)
      .flatMap(([name, { transport }]) => (transport === undefined ? [] : [{ name, transport }]))
      .toSorted((left, right) => left.name.localeCompare(right.name));
    const servers = yield* expanded(saved);
    // Summaries come from the saved config: an expanded one can hold a variable's secret value.
    const summaries = new Map(
      saved.map((server) => [server.name, mcpServerTransportSummary(server.transport)] as const),
    );
    return { enabled: gatewayDenial === undefined, servers, switchedOn, summaries };
  });
  const serversFor = ({ server, projectId }: McpGatewayServerInput) =>
    configuredServers(projectId).pipe(
      Effect.mapError(() => fail(server, "Couldn't read this environment's settings.")),
    );
  const notConfigured = ({ server, projectId }: McpGatewayServerInput) =>
    fail(
      server,
      projectId === undefined
        ? `${server} isn't one of this environment's servers.`
        : `${server} isn't one of this project's servers.`,
    );

  const unavailableReason = (
    enabled: boolean,
    switchedOn: ReadonlySet<string>,
    server: ResolvedMcpServer,
  ) =>
    server.transport.type !== "http"
      ? ("runs-locally" as const)
      : !switchedOn.has(server.name)
        ? ("turned-off" as const)
        : parseCredentialDestination(server.transport.url) === undefined
          ? ("insecure-address" as const)
          : enabled
            ? undefined
            : ("labs-off" as const);

  /**
   * Signed in, the server is asked for the icon it advertises, as an agent's request would. The
   * token is fetched outside the icon lookup's time limit, so a refresh isn't cut off.
   */
  const iconOf = Effect.fn("McpSignIn.iconOf")(function* (
    server: ResolvedMcpServer,
    holds: boolean,
  ) {
    if (Option.isNone(icons) || server.transport.type !== "http") return undefined;
    // A refresh it starts must finish and save, or a rotated token could be lost.
    const token =
      holds && Option.isSome(oauth)
        ? yield* oauth.value.accessToken(server).pipe(Effect.uninterruptible)
        : undefined;
    return yield* icons.value.iconFor(
      server.transport.url,
      token === undefined
        ? undefined
        : {
            ...mcpServerVariableRecord(server.transport.headers),
            authorization: `Bearer ${token}`,
          },
    );
  });

  const serverIcons = Effect.gen(function* () {
    const { servers } = yield* configuredServers(undefined);
    const found = yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen(function* () {
          const holds =
            Option.isSome(oauth) &&
            server.transport.type === "http" &&
            (yield* oauth.value.holdsToken(server));
          const icon = yield* iconOf(server, holds);
          return icon === undefined ? [] : [[server.name, icon] as const];
        }),
      { concurrency: 4 },
    );
    return { icons: Object.fromEntries(found.flat()) };
  }).pipe(Effect.withSpan("McpSignIn.serverIcons"));

  const gatewayServers = Effect.fn("McpSignIn.gatewayServers")(function* ({
    projectId,
  }: McpGatewayServersInput) {
    const { enabled, servers, switchedOn, summaries } = yield* configuredServers(projectId);
    const listed = yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen(function* () {
          const unavailable = unavailableReason(enabled, switchedOn, server);
          // A grant T3 holds is a sign-in, through any outage, and it must stay possible to sign
          // out of. Only without one is the server asked: a status check may refresh a held
          // grant, and a timeout cutting that short could lose a rotated token.
          const holds =
            Option.isSome(oauth) &&
            server.transport.type === "http" &&
            (yield* oauth.value.holdsToken(server));
          const signIn = holds
            ? ("signedIn" as const)
            : Option.isNone(oauth) ||
                unavailable === "runs-locally" ||
                unavailable === "insecure-address"
              ? undefined
              : yield* oauth.value.status(server).pipe(
                  Effect.timeoutOption(GATEWAY_STATUS_WAIT),
                  // Too slow to answer reads the same as no answer.
                  Effect.map(Option.getOrElse(() => "unreachable" as const)),
                );
          const icon = yield* iconOf(server, holds);
          // The icon's token refresh can find the grant revoked and drop it.
          const stillHolds =
            holds && Option.isSome(oauth) ? yield* oauth.value.holdsToken(server) : holds;
          return {
            name: server.name,
            summary: summaries.get(server.name) ?? "",
            ...(icon === undefined ? {} : { icon }),
            ...(unavailable === undefined ? {} : { unavailable }),
            signIn:
              signIn === "signedIn" && stillHolds
                ? ("signed-in" as const)
                : signIn === "signedIn" || signIn === "signedOut"
                  ? ("signed-out" as const)
                  : signIn === "unreachable" || signIn === "untrustedCertificate"
                    ? ("unreachable" as const)
                    : ("no-sign-in" as const),
            ...(signIn === "untrustedCertificate"
              ? { unreachableReason: "untrusted-certificate" as const }
              : {}),
          };
        }),
      { concurrency: 4 },
    );
    return { enabled, servers: listed, ...(projectId === undefined ? {} : { projectId }) };
  });

  /** A server T3 may sign in to for the gateway right now. */
  const gatewayServer = Effect.fn("McpSignIn.gatewayServer")(function* (
    input: McpGatewayServerInput,
  ) {
    const name = input.server;
    const { enabled, servers, switchedOn } = yield* serversFor(input);
    const server = servers.find((candidate) => candidate.name === name);
    if (server === undefined) return yield* notConfigured(input);
    const unavailable = unavailableReason(enabled, switchedOn, server);
    if (gatewayDenial !== undefined) return yield* fail(name, gatewayDenial);
    if (unavailable !== undefined || Option.isNone(oauth)) {
      return yield* fail(name, `T3 Code can't sign ${name} in for the gateway.`);
    }
    return { server, oauth: oauth.value };
  });

  const gatewaySignInStart = Effect.fn("McpSignIn.gatewaySignInStart")(function* (
    input: McpGatewayServerInput,
  ) {
    const { server, oauth: client } = yield* gatewayServer(input);
    const { authorizationUrl } = yield* client
      .start(server)
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    return { authorizationUrl };
  });

  const gatewaySignInComplete = Effect.fn("McpSignIn.gatewaySignInComplete")(function* (
    input: McpGatewaySignInCompleteInput,
  ) {
    const { server, oauth: client } = yield* gatewayServer(input);
    yield* client
      .complete(server, input.callbackUrl)
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    yield* signedIn(input.server, input);
    // Live sessions offered the server connect it now, as after a thread's own sign-in. Each is
    // best effort: one that can't still picks the sign-in up when it next opens.
    if (Option.isSome(gateway)) {
      const threads = yield* gateway.value.threadsOffering(input.server);
      yield* Effect.forEach(
        threads,
        (threadId) =>
          threadManagement.getThreadRecords(threadId, ["providerThreads"]).pipe(
            Effect.flatMap((records) =>
              Effect.forEach(
                records.providerThreads.filter((thread) => thread.providerSessionId != null),
                // Each on its own: one session that can't reconnect doesn't hold the rest back.
                (thread) =>
                  Effect.gen(function* () {
                    // Only a session whose server this grant serves: a project's same-named
                    // server at another address or client is left alone.
                    const candidate = yield* gateway.value.signInTarget(
                      threadId,
                      thread.providerInstanceId,
                      input.server,
                    );
                    if (candidate === undefined || !(yield* client.holdsToken(candidate))) return;
                    yield* connectSignedIn({
                      threadId,
                      providerThreadId: thread.id,
                      server: input.server,
                    });
                  }).pipe(Effect.ignoreCause),
                { discard: true },
              ),
            ),
            Effect.ignoreCause,
          ),
        { discard: true },
      );
    }
    return { signedInAt: DateTime.formatIso(yield* DateTime.now) };
  });

  /** Grants are shared by server name and expanded address, even across checkouts. */
  const otherConfigUses = Effect.fn("McpSignIn.otherConfigUses")(function* (
    current: ServerSettingsValue,
    name: string,
    transport: McpServerTransport,
    excludedProject: McpGatewaySignOutInput["removingFrom"] = null,
  ) {
    const others = Object.entries(current.projectSettingsOverrides).flatMap(([id, overrides]) => {
      const own = overrides.mcpServers?.[name]?.transport;
      return id !== excludedProject && own?.type === "http" ? [{ name, transport: own }] : [];
    });
    const environment = current.mcpServers[name]?.transport;
    if (excludedProject !== null && environment?.type === "http") {
      others.push({ name, transport: environment });
    }
    if (others.length === 0 || transport.type !== "http") return false;
    const [target, ...theirs] = yield* expanded([{ name, transport }, ...others]);
    const url = target?.transport.type === "http" ? target.transport.url : undefined;
    // Only one that can use the grant: the same client and registration mode, not just the address.
    for (const server of theirs) {
      if (server.transport.type !== "http" || server.transport.url !== url) continue;
      if (Option.isSome(oauth) && (yield* oauth.value.holdsToken(server))) return true;
    }
    return false;
  });

  // The gateway being off doesn't block it: every sign-in needs a way out.
  const gatewaySignOut = Effect.fn("McpSignIn.gatewaySignOut")(function* (
    input: McpGatewaySignOutInput,
  ) {
    if (Option.isNone(settings) || Option.isNone(oauth)) {
      return yield* fail(input.server, "This environment's sign-ins aren't available.");
    }
    const current = yield* settings.value.getSettings.pipe(
      Effect.mapError(() => fail(input.server, "Couldn't read this environment's settings.")),
    );
    const { server: name, removingFrom } = input;
    const projectId = removingFrom === undefined ? input.projectId : removingFrom;
    const transport =
      projectId == null
        ? current.mcpServers[name]?.transport
        : current.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport;
    if (!transport) return yield* fail(name, `${name} isn't configured here.`);
    if (
      removingFrom !== undefined &&
      (yield* otherConfigUses(current, name, transport, removingFrom))
    )
      return;
    const [server] = yield* expanded([{ name, transport }]);
    if (!server) return yield* fail(name, `Couldn't resolve ${name}.`);
    yield* oauth.value
      .signOut(server)
      .pipe(Effect.mapError((error) => fail(input.server, error.detail)));
    // Open relays end, so each routed agent's next call finds no sign-in and asks for one.
    if (Option.isSome(gateway)) yield* gateway.value.serverChanged(input.server);
  });

  /** Whether two configs of a server reach the same address once `${NAME}` references expand. */
  const sameAddress = Effect.fn("McpSignIn.sameAddress")(function* (
    name: string,
    left: McpServerTransport,
    right: McpServerTransport,
  ) {
    if (left.type !== "http" || right.type !== "http") return false;
    if (left.url === right.url) return true;
    const [a, b] = yield* expanded([
      { name, transport: left },
      { name, transport: right },
    ]);
    return (
      a?.transport.type === "http" &&
      b?.transport.type === "http" &&
      a.transport.url === b.transport.url
    );
  });

  /**
   * The underlying failure, kept in diagnostics: the error agents get is a wire error, which
   * carries only its sanitized detail.
   */
  const signOutFailed = (
    server: string,
    stage: "before-save" | "after-save",
    cause: McpClientOAuth.McpClientOAuthError,
  ) => Effect.logWarning("mcp-sign-in.sign-out-failed", { server, stage, cause });

  const beforeServerSaved = Effect.fn("McpSignIn.beforeServerSaved")(function* (input: {
    readonly current: ServerSettingsValue;
    readonly name: string;
    readonly previous: McpServerConfig | undefined;
    readonly next: McpServerConfig | null;
  }) {
    const before = input.previous?.transport;
    const after = input.next?.transport;
    if (Option.isNone(oauth) || after?.type !== "http") return;
    if (before !== undefined && (yield* sameAddress(input.name, before, after))) return;
    // A project's own server there shares the grant, which is then in use, not left over.
    if (yield* otherConfigUses(input.current, input.name, after)) return;
    const [added] = yield* expanded([{ name: input.name, transport: after }]);
    if (added === undefined || !(yield* oauth.value.holdsToken(added))) return;
    yield* oauth.value.signOut(added).pipe(
      Effect.tapError((error) => signOutFailed(input.name, "before-save", error)),
      Effect.mapError((error) =>
        fail(input.name, `Couldn't clear an old sign-in for this address: ${error.detail}`),
      ),
    );
  });

  const serverSaved = Effect.fn("McpSignIn.serverSaved")(function* (input: {
    readonly current: ServerSettingsValue;
    readonly threadId: ThreadId | undefined;
    readonly name: string;
    readonly previous: McpServerConfig | undefined;
    readonly next: McpServerConfig | null;
  }) {
    if (Option.isNone(oauth)) return;
    const before = input.previous?.transport;
    const after = input.next?.transport;
    if (
      before?.type === "http" &&
      (after === undefined || !(yield* sameAddress(input.name, before, after)))
    ) {
      const [previous] = yield* expanded([{ name: input.name, transport: before }]);
      // A project's own server at the old address still uses the grant.
      if (previous !== undefined && !(yield* otherConfigUses(input.current, input.name, before))) {
        yield* oauth.value.signOut(previous).pipe(
          Effect.tapError((error) => signOutFailed(input.name, "after-save", error)),
          Effect.mapError((error) =>
            fail(
              input.name,
              `Saved, but T3 Code couldn't sign out of the old address: ${error.detail}`,
            ),
          ),
        );
      }
      if (Option.isSome(gateway)) yield* gateway.value.serverChanged(input.name);
    }
    if (input.threadId === undefined || after?.type !== "http" || Option.isNone(settings)) return;
    if (gatewayDenial !== undefined) return;
    // The server this thread reaches under that name, a project's own one included: only the one
    // just saved is announced.
    const read = yield* Effect.all([
      settings.value.getSettings,
      projections.getThreadShell(input.threadId),
    ]).pipe(Effect.option);
    if (Option.isNone(read)) return;
    const [current, thread] = read.value;
    const candidate = gatewayCandidate(current, thread, input.name);
    if (candidate?.transport.type !== "http" || candidate.transport.url !== after.url) return;
    const [server] = yield* expanded([candidate]);
    if (
      server?.transport.type !== "http" ||
      parseCredentialDestination(server.transport.url) === undefined ||
      (yield* oauth.value.holdsToken(server))
    ) {
      return;
    }
    const status = yield* oauth.value
      .status(server)
      .pipe(Effect.timeoutOption(GATEWAY_STATUS_WAIT), Effect.map(Option.getOrUndefined));
    if (status === "signedOut") yield* notices.announce(input.threadId, input.name, true);
  });

  const saveServer = Effect.fn("McpSignIn.saveServer")(function* (input: {
    readonly threadId: ThreadId | undefined;
    readonly name: McpServerName;
    readonly config: McpServerConfig | null;
    readonly eager?: boolean | undefined;
  }) {
    if (Option.isNone(settings)) {
      return yield* fail(input.name, "This environment's settings aren't available.");
    }
    const current = yield* settings.value.getSettings;
    const previous = Object.hasOwn(current.mcpServers, input.name)
      ? current.mcpServers[input.name]
      : undefined;
    yield* beforeServerSaved({ current, name: input.name, previous, next: input.config });
    // Once the save commits, its cleanup must run: cancelled in between, an old address's grant
    // would outlive the server it belonged to.
    return yield* Effect.gen(function* () {
      const saved = yield* settings.value.updateSettings({
        mcpServers: { [input.name]: input.config },
        ...(input.eager === undefined
          ? {}
          : { setMcpServerEager: { name: input.name, eager: input.eager } }),
      });
      yield* serverSaved({
        current,
        threadId: input.threadId,
        name: input.name,
        previous,
        next: input.config,
      });
      return saved;
    }).pipe(Effect.uninterruptible);
  });

  return McpSignIn.of({
    start,
    complete,
    gatewayServers,
    serverIcons,
    gatewaySignInStart,
    gatewaySignInComplete,
    gatewaySignOut,
    saveServer,
  });
});

export const layer = Layer.effect(McpSignIn, make);
