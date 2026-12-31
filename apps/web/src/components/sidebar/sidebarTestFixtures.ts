import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type EnvironmentPresentation,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import {
  EMPTY_SHELL_STATE,
  presentThreadShell,
  type EnvironmentProject,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  BotId,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { PingFeatures } from "@t3tools/contracts/pingFeatures";
import type {
  PingStateDocument,
  PingStateEntries,
  PingStateUpdate,
} from "@t3tools/contracts/pingState";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type Bot } from "@t3tools/contracts/bots";
import { type OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { type OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type ServerConfig } from "@t3tools/contracts/server";
import { type TeamRelayBot, type TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import {
  type TeamRelayChatAction,
  type TeamRelayChatActionResult,
  type TeamRelayChatHistory,
  type TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentCatalog } from "~/connection/catalog";
import { botsEnvironment } from "~/state/bots";
import { environmentPresentations, environmentSummaries } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentProjects } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { environmentShell } from "~/state/shell";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { environmentThreadShells } from "~/state/threads";

export const TEST_ENV_ID = EnvironmentId.make("local");
const TEST_PROJECT_ID = ProjectId.make("proj-1");
export const ME_PUBKEY = "a".repeat(64);
export const BRYANT_PUBKEY = "b".repeat(64);
export const CARLA_PUBKEY = "c".repeat(64);
export const OPS_BOT_PUBKEY = "d".repeat(64);

const CONNECTED_SUPERVISOR_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  phase: "connected",
};

function overrideProp<T extends object, K extends keyof T>(
  stack: DisposableStack,
  target: T,
  key: K,
  value: T[K],
) {
  const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: true,
  });
  stack.defer(() => {
    if (hadOwn && descriptor) {
      Object.defineProperty(target, key, descriptor);
    } else {
      Reflect.deleteProperty(target, key);
    }
  });
}

export function makeTestStatus(
  orgRole: "super_admin" | "admin" | "member",
  permissions: Partial<NonNullable<TeamRelayStatus["permissions"]>> = {},
): TeamRelayStatus {
  return {
    url: "wss://relay.example/",
    pubkey: ME_PUBKEY,
    state: "connected",
    identity: {
      personId: "me",
      email: "me@example.com",
      displayName: "Me",
      orgRole,
    },
    detail: null,
    permissions: {
      confidentialMode: false,
      complianceOfficer: false,
      invites: orgRole === "member" ? "none" : "add",
      ...permissions,
    },
    googleNonces: { bind: "b", stepUp: "s" },
    complianceSession: null,
  };
}

export function makeTestRelayBot(overrides: Partial<TeamRelayBot> = {}): TeamRelayBot {
  return {
    pubkey: OPS_BOT_PUBKEY,
    id: "relay-bot-1",
    name: "Ops Bot",
    kind: "team",
    ownerId: "me",
    host: "host-1",
    registeredAt: "2026-01-01T00:00:00.000Z",
    approvedAt: null,
    approvedBy: null,
    disabledAt: null,
    disabledBy: null,
    ...overrides,
  };
}

export function makeTestLocalBot(index: number, name: string): Bot {
  return {
    id: BotId.make(`bot-${index}`),
    name: TrimmedNonEmptyString.make(name),
    kind: "personal",
    owner: TrimmedNonEmptyString.make("me"),
    instructions: "Help the team",
    rulesRev: 1,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    projectId: TEST_PROJECT_ID,
    workspaceStrategy: { type: "root" },
    toolPolicy: { mcpServers: [], allow: [], deny: [] },
    wake: { mentions: true, directMessages: true, routines: true },
    enabled: true,
    createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
  };
}

export function makeTestThreadShell(index: number, title: string): OrchestrationV2ThreadShell {
  const id = ThreadId.make(`thread-${index}`);
  const ts = DateTime.makeUnsafe(new Date(Date.UTC(2026, 0, 1, 0, 30 - index)).toISOString());
  return {
    id,
    projectId: TEST_PROJECT_ID,
    title,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: ts,
    latestRunCompletedAt: null,
    activityRunStatus: null,
    goal: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastError: null,
    lastErrorClass: null,
    createdAt: ts,
    updatedAt: ts,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeTestProject(): OrchestrationProjectShell {
  return {
    id: TEST_PROJECT_ID,
    title: "trucode",
    workspaceRoot: "/projects/trucode",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
}

function makeTestServerConfig(
  botsEnabled: boolean,
  pingFeatures: Partial<PingFeatures> = {},
): ServerConfig {
  return {
    environment: {
      environmentId: TEST_ENV_ID,
      label: "Local",
      platform: { os: "darwin", arch: "arm64", machine: "laptop" },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: false },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "t3_session",
    },
    cwd: TrimmedNonEmptyString.make("/projects/trucode"),
    keybindingsConfigPath: TrimmedNonEmptyString.make("/tmp/keybindings.json"),
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/tmp/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      botsEnabled,
      pingFeatures: { ...DEFAULT_SERVER_SETTINGS.pingFeatures, ...pingFeatures },
      teamRelayUrl: "wss://relay.example/",
      teamRelayTruSphereUrl: "https://trusphere.example",
    },
  };
}

export interface SidebarTestRegistryOptions {
  readonly status?: TeamRelayStatus | null;
  readonly statusPending?: boolean;
  readonly overview?: TeamRelayChatOverview | null;
  readonly overviewPending?: boolean;
  readonly relayBots?: ReadonlyArray<TeamRelayBot>;
  readonly localBots?: ReadonlyArray<Bot>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly botsEnabled?: boolean;
  readonly history?: TeamRelayChatHistory;
  readonly pingFeatures?: Partial<PingFeatures>;
  /** The synced documents as the relay would have sent them. */
  readonly pingDocuments?: {
    readonly [Doc in PingStateDocument]?: PingStateEntries<Doc>;
  };
  /** Takes the place of the server for every change to those. */
  readonly onPingUpdate?: (update: PingStateUpdate) => void;
  /** Takes the place of the relay for every chat action. */
  readonly onChatAction?: (action: TeamRelayChatAction) => TeamRelayChatActionResult;
}

export interface SidebarTestEnvironment extends Disposable {
  readonly registry: AtomRegistry.AtomRegistry;
}

export function createSidebarTestRegistry(
  options: SidebarTestRegistryOptions = {},
): SidebarTestEnvironment {
  const stack = new DisposableStack();
  const botsEnabled = options.botsEnabled ?? true;
  const entry = {
    target: new PrimaryConnectionTarget({
      environmentId: TEST_ENV_ID,
      label: "Local",
      httpBaseUrl: "http://127.0.0.1:0",
      wsBaseUrl: "ws://127.0.0.1:0",
    }),
    profile: Option.none(),
    enabled: true,
  };
  const catalog: EnvironmentCatalogState = {
    isReady: true,
    entries: new Map([[TEST_ENV_ID, entry]]),
  };
  const rawProject = makeTestProject();
  const rawThreads = [...(options.threads ?? [])];
  const shellState: EnvironmentShellState = {
    ...EMPTY_SHELL_STATE,
    status: "live",
    snapshot: Option.some({
      schemaVersion: 1,
      snapshotSequence: 1,
      projects: [rawProject],
      threads: rawThreads,
      archivedThreads: [],
    }),
    error: Option.none(),
  };

  const statusResult = options.statusPending
    ? AsyncResult.initial<TeamRelayStatus, never>(true)
    : options.status === undefined || options.status === null
      ? AsyncResult.initial<TeamRelayStatus, never>(false)
      : AsyncResult.success(options.status);

  const overviewResult = options.overviewPending
    ? AsyncResult.initial<TeamRelayChatOverview, never>(true)
    : options.overview === undefined || options.overview === null
      ? AsyncResult.initial<TeamRelayChatOverview, never>(false)
      : AsyncResult.success(options.overview);

  const emptyLive = AsyncResult.success({
    messages: [],
    deleted: new Set<string>(),
    activity: [],
    pings: {},
  });
  const history = options.history ?? { messages: [], activity: [], hasMore: false };
  const serverConfig = makeTestServerConfig(botsEnabled, options.pingFeatures);
  const presentation: EnvironmentPresentation = {
    entry,
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig,
    refusedRouteIds: [],
  };

  const statusAtom = Atom.make(statusResult);
  const overviewAtom = Atom.make(overviewResult);
  const liveAtom = Atom.make(emptyLive);
  const historyAtom = Atom.make(AsyncResult.success(history));
  const relayBotsAtom = Atom.make(AsyncResult.success(options.relayBots ?? []));
  const localBotsAtom = Atom.make(AsyncResult.success({ bots: [...(options.localBots ?? [])] }));
  const tasksAtom = Atom.make(AsyncResult.success({ tasks: [] }));
  const allowAtom = Atom.make(true);
  const configAtom = Atom.make<ServerConfig | null>(serverConfig);
  const connectionStateAtom = Atom.make(AsyncResult.success(CONNECTED_SUPERVISOR_STATE));
  const shellStateAtom = Atom.make(AsyncResult.success(shellState));
  const shellValueAtom = Atom.make(shellState);

  overrideProp(
    stack,
    environmentCatalog,
    "catalogAtom",
    Atom.make(AsyncResult.success(catalog)) as never,
  );
  overrideProp(stack, environmentCatalog, "catalogValueAtom", Atom.make(catalog));
  overrideProp(
    stack,
    environmentCatalog,
    "networkStatusAtom",
    Atom.make(AsyncResult.success("online" as const)) as never,
  );
  overrideProp(stack, environmentCatalog, "networkStatusValueAtom", Atom.make("online" as const));
  overrideProp(stack, environmentCatalog, "stateAtom", (() => connectionStateAtom) as never);

  overrideProp(
    stack,
    environmentPresentations,
    "presentationsAtom",
    Atom.make(new Map([[TEST_ENV_ID, presentation]])),
  );
  overrideProp(
    stack,
    environmentPresentations,
    "serverConfigsAtom",
    Atom.make(new Map([[TEST_ENV_ID, serverConfig]])),
  );
  overrideProp(stack, environmentPresentations, "providersByEnvironmentAtom", Atom.make(new Map()));
  overrideProp(stack, environmentPresentations, "presentationAtom", (() =>
    Atom.make<EnvironmentPresentation | null>(presentation)) as never);

  overrideProp(
    stack,
    environmentSummaries,
    "connectedEnvironmentIdsAtom",
    Atom.make([TEST_ENV_ID]),
  );
  overrideProp(stack, environmentSummaries, "identitiesAtom", Atom.make([]));
  overrideProp(
    stack,
    environmentSummaries,
    "machineByIdAtom",
    Atom.make(new Map([[TEST_ENV_ID, "laptop" as const]])),
  );

  const presentedProject: EnvironmentProject = {
    id: TEST_PROJECT_ID,
    environmentId: TEST_ENV_ID,
    title: "trucode",
    workspaceRoot: "/projects/trucode",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
  overrideProp(stack, environmentProjects, "projectsAtom", Atom.make([presentedProject]));
  overrideProp(stack, environmentProjects, "projectConfigsReadyAtom", Atom.make(true));

  const presentedThreads = rawThreads.map((thread) => presentThreadShell(TEST_ENV_ID, thread));
  const presentedThreadByKey = new Map<string, (typeof presentedThreads)[number]>(
    presentedThreads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread] as const),
  );
  const quietShellAtomCache = new Map<
    string,
    ReturnType<typeof Atom.make<(typeof presentedThreads)[number] | null>>
  >();
  overrideProp(stack, environmentThreadShells, "quietThreadShellAtom", ((ref: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => {
    const key = `${ref.environmentId}:${ref.threadId}`;
    let atom = quietShellAtomCache.get(key);
    if (!atom) {
      atom = Atom.make(presentedThreadByKey.get(key) ?? null);
      quietShellAtomCache.set(key, atom);
    }
    return atom;
  }) as never);
  overrideProp(
    stack,
    environmentThreadShells,
    "quietThreadShellsAtom",
    Atom.make(presentedThreads),
  );
  overrideProp(
    stack,
    environmentThreadShells,
    "visibleThreadShellsAtom",
    Atom.make(presentedThreads),
  );
  overrideProp(stack, environmentThreadShells, "threadShellsAtom", Atom.make(presentedThreads));
  overrideProp(
    stack,
    environmentThreadShells,
    "hiddenThreadKeysAtom",
    Atom.make(new Set<string>()),
  );

  overrideProp(stack, teamRelayEnvironment, "status", (() => statusAtom) as never);
  overrideProp(stack, teamRelayEnvironment, "chatOverview", (() => overviewAtom) as never);
  overrideProp(stack, teamRelayEnvironment, "chatLive", (() => liveAtom) as never);
  overrideProp(stack, teamRelayEnvironment, "chatHistory", (() => historyAtom) as never);
  overrideProp(stack, teamRelayEnvironment, "bots", (() => relayBotsAtom) as never);
  overrideProp(
    stack,
    teamRelayEnvironment.startTruSphereSignIn,
    "permissionAtom",
    (() => allowAtom) as never,
  );
  overrideProp(
    stack,
    teamRelayEnvironment.chatAction,
    "permissionAtom",
    (() => allowAtom) as never,
  );
  const pingAtoms = new Map(
    Object.entries(options.pingDocuments ?? {}).map(([doc, entries]) => [doc, Atom.make(entries)]),
  );
  const noDocument = Atom.make(null);
  overrideProp(
    stack,
    teamRelayEnvironment,
    "pingDocument",
    ((_environmentId: EnvironmentId, doc: string) => pingAtoms.get(doc) ?? noDocument) as never,
  );
  const { onPingUpdate } = options;
  if (onPingUpdate)
    overrideProp(stack, teamRelayEnvironment.updatePingState, "run", (_registry, { input }) =>
      Effect.sync(() => {
        onPingUpdate(input);
        return { doc: input.doc, entries: [] };
      }),
    );
  const { onChatAction } = options;
  if (onChatAction)
    overrideProp(stack, teamRelayEnvironment.chatAction, "run", (_registry, { input }) =>
      Effect.sync(() => onChatAction(input)),
    );
  overrideProp(stack, botsEnvironment, "list", (() => localBotsAtom) as never);
  overrideProp(stack, serverEnvironment, "scheduledTasksLive", (() => tasksAtom) as never);
  overrideProp(stack, serverEnvironment, "configValueAtom", (() => configAtom) as never);
  const sessionStateAtom = Atom.make(
    AsyncResult.success({
      authenticated: true,
      auth: serverConfig.auth,
      sessionId: "test-session",
      permissions: [AuthOrchestrationOperateScope],
    }),
  );
  overrideProp(stack, environmentSession, "initialConfigValueAtom", (() => configAtom) as never);
  overrideProp(stack, environmentSession, "sessionStateAtom", (() => sessionStateAtom) as never);
  const liveShellStatusAtom = Atom.make("live" as const);
  const disconnectedShellStatusAtom = Atom.make("disconnected" as const);
  overrideProp(stack, environmentShell, "stateAtom", (() => shellStateAtom) as never);
  overrideProp(stack, environmentShell, "stateValueAtom", (() => shellValueAtom) as never);
  overrideProp(stack, environmentShell, "statusAtom", ((envId: string) =>
    envId === TEST_ENV_ID ? liveShellStatusAtom : disconnectedShellStatusAtom) as never);

  const registry = stack.adopt(
    AtomRegistry.make({
      initialValues: [Atom.initialValue(primaryEnvironmentIdAtom, TEST_ENV_ID)],
    }),
    (value) => value.dispose(),
  );

  return {
    registry,
    [Symbol.dispose]() {
      stack.dispose();
    },
  };
}
