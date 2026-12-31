import type {
  ApplicationProjectEvent,
  ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import { NodeId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2StoredEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import type {
  BridgeCompleteFastInput,
  BridgeEvent,
  BridgeLaunchThreadInput,
  BridgeProject,
  BridgeSendTurnInput,
  BridgeThread,
  T3Bridge,
} from "@t3tools/society/bridge";
import type {
  BridgeProviderModels,
  PrState,
  ProviderModelInfo,
  RoleModelSelection,
  SocietyProcess,
} from "@t3tools/society/protocol";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

const SOCIETY_MCP_BASE_PATH = "/mcp/base";
const COMPLETE_FAST_TIMEOUT = "15 seconds";
const PROCESS_DELIMITER = "\u001f";

/** The services the bridge drives; every one is captured when the runtime layer is built. */
export interface T3BridgeServices {
  readonly context: Context.Context<never>;
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly projectService: ProjectService.ProjectService["Service"];
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly threadLaunch: ThreadLaunch.ThreadLaunchService["Service"];
  readonly threadManagement: ThreadManagement.ThreadManagementService["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly eventStore: OrchestrationEventStore.OrchestrationEventStore["Service"];
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly providerInstances: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"];
  readonly terminalManager: TerminalManager.TerminalManager["Service"];
  readonly textGeneration: TextGeneration.TextGeneration["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly port: { current: number };
}

export interface T3BridgeRuntime {
  readonly bridge: T3Bridge;
  readonly setBoundPort: (port: number) => void;
  /** Streams T3's committed events into the bridge's subscribers; lives as long as the scope. */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

function isoOf(value: DateTime.Utc | null | undefined): string {
  return value === null || value === undefined
    ? "1970-01-01T00:00:00.000Z"
    : DateTime.formatIso(value);
}

function roleModelSelectionOf(
  selection: ModelSelection | null | undefined,
): RoleModelSelection | null {
  if (selection === null || selection === undefined) return null;
  const entries = (selection.options ?? []).map((option) => [option.id, option.value] as const);
  const options = entries.length === 0 ? undefined : Object.fromEntries(entries);
  return {
    providerInstanceId: selection.instanceId,
    model: selection.model,
    ...(options === undefined ? {} : { options }),
  };
}

function toModelSelection(selection: RoleModelSelection): ModelSelection {
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  for (const [id, value] of Object.entries(selection.options ?? {})) {
    if (typeof value === "boolean") {
      options.push({ id, value });
    } else if (typeof value === "string" && value.trim().length > 0) {
      options.push({ id, value: value.trim() });
    }
  }
  return {
    instanceId: ProviderInstanceId.make(selection.providerInstanceId),
    model: selection.model,
    ...(options.length === 0 ? {} : { options }),
  };
}

function prStateOf(link: ThreadPullRequestLink): PrState | null {
  const snapshot = link.snapshot;
  if (snapshot === null) return null;
  if (snapshot.state === "merged") return "merged";
  if (snapshot.state === "closed") return "closed";
  return snapshot.isDraft ? "draft" : "open";
}

function pullRequestOfThread(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
}): { readonly url: string; readonly state: PrState } | null {
  for (const link of thread.pullRequests ?? []) {
    const state = prStateOf(link);
    if (state !== null) return { url: link.url, state };
  }
  return null;
}

function settledOf(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return thread.settledOverride === "settled" || thread.settledAt !== null;
}

function bridgeProjectOf(shell: {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
  readonly createdAt?: string | undefined;
}): BridgeProject {
  return {
    id: shell.id,
    title: shell.title,
    workspaceRoot: shell.workspaceRoot,
    ...(shell.repositoryIdentity != null ? { isGit: true } : {}),
    ...(shell.createdAt === undefined ? {} : { createdAt: shell.createdAt }),
  };
}

function bridgeThreadOfShell(
  shell: OrchestrationV2ThreadShell,
  workspaceRoot: string | null,
): BridgeThread {
  const pr = pullRequestOfThread(shell);
  return {
    id: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    cwd: shell.worktreePath ?? workspaceRoot,
    branch: shell.branch,
    worktreePath: shell.worktreePath,
    settled: settledOf(shell),
    modelSelection: roleModelSelectionOf(shell.modelSelection),
    prUrl: pr?.url ?? null,
    prState: pr?.state ?? null,
    updatedAt: isoOf(shell.updatedAt),
  };
}

function bridgeThreadOfAppThread(
  thread: OrchestrationV2AppThread,
  workspaceRoot: string | null,
): BridgeThread {
  const pr = pullRequestOfThread(thread);
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    cwd: thread.worktreePath ?? workspaceRoot,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    settled: thread.settledOverride === "settled" || thread.settledAt !== null,
    modelSelection: roleModelSelectionOf(thread.modelSelection),
    prUrl: pr?.url ?? null,
    prState: pr?.state ?? null,
    updatedAt: isoOf(thread.updatedAt),
  };
}

function providerModelsOf(
  providerInstanceId: string,
  driver: string,
  displayName: string,
  available: boolean,
  models: ReadonlyArray<ServerProviderModel>,
): BridgeProviderModels {
  const modelInfos: ProviderModelInfo[] = models.map((model) => {
    const descriptors = model.capabilities?.optionDescriptors ?? [];
    const reasoning = descriptors.find(
      (descriptor) =>
        descriptor.type === "select" &&
        (descriptor.role === "reasoning" || /effort|reasoning/i.test(descriptor.id)),
    );
    if (reasoning === undefined || reasoning.type !== "select") {
      return { slug: model.slug, label: model.name };
    }
    const efforts = reasoning.options.map((option) => option.id);
    const defaultEffort =
      reasoning.currentValue ?? reasoning.options.find((option) => option.isDefault === true)?.id;
    return {
      slug: model.slug,
      label: model.name,
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(efforts.length === 0 ? {} : { efforts }),
    };
  });
  return { providerInstanceId, driver, displayName, available, models: modelInfos };
}

const MAX_TRANSLATOR_CACHE = 500;

export interface T3EventTranslatorState {
  readonly startedRuns: Set<string>;
  readonly completedRuns: Set<string>;
  readonly seenUserMessages: Set<string>;
  readonly itemText: Map<string, string>;
  readonly itemKeysByRun: Map<string, Set<string>>;
  readonly runText: Map<string, string>;
  readonly runErrors: Map<string, string>;
}

export function createT3EventTranslatorState(): T3EventTranslatorState {
  return {
    startedRuns: new Set(),
    completedRuns: new Set(),
    seenUserMessages: new Set(),
    itemText: new Map(),
    itemKeysByRun: new Map(),
    runText: new Map(),
    runErrors: new Map(),
  };
}

function rememberBounded(set: Set<string>, value: string): void {
  set.add(value);
  if (set.size > MAX_TRANSLATOR_CACHE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

function runStatusOf(status: OrchestrationV2Run["status"]): "completed" | "failed" | "interrupted" {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "interrupted";
}

function isTerminalRun(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "rolled_back"
  );
}

function translateRunEvent(
  event: OrchestrationV2DomainEvent,
  run: OrchestrationV2Run,
  state: T3EventTranslatorState,
): ReadonlyArray<BridgeEvent> {
  const ts = isoOf(event.occurredAt);
  const out: BridgeEvent[] = [];
  if ((run.status === "running" || run.status === "starting") && !state.startedRuns.has(run.id)) {
    state.startedRuns.add(run.id);
    out.push({ type: "turn.started", threadId: run.threadId, turnId: run.id, ts });
  }
  if (isTerminalRun(run.status) && !state.completedRuns.has(run.id)) {
    rememberBounded(state.completedRuns, run.id);
    state.startedRuns.delete(run.id);
    const status = runStatusOf(run.status);
    const runKey = `${run.threadId}${PROCESS_DELIMITER}${run.id}`;
    const finalText = state.runText.get(runKey) ?? "";
    const error = status === "failed" ? state.runErrors.get(run.id) : undefined;
    out.push({
      type: "turn.completed",
      threadId: run.threadId,
      turnId: run.id,
      finalText,
      status,
      ...(error === undefined ? {} : { error }),
      ts,
    });
    state.runText.delete(runKey);
    state.runErrors.delete(run.id);
    const itemKeys = state.itemKeysByRun.get(runKey);
    if (itemKeys !== undefined) {
      for (const itemKey of itemKeys) state.itemText.delete(itemKey);
      state.itemKeysByRun.delete(runKey);
    }
  }
  return out;
}

function translateTurnItem(
  event: OrchestrationV2DomainEvent,
  item: OrchestrationV2TurnItem,
  state: T3EventTranslatorState,
): ReadonlyArray<BridgeEvent> {
  const ts = isoOf(event.occurredAt);
  const turnId = item.runId ?? event.runId ?? item.id;
  if (item.type === "assistant_message") {
    const itemKey = `${item.threadId}${PROCESS_DELIMITER}${item.id}`;
    const previous = state.itemText.get(itemKey) ?? "";
    const text = item.text ?? "";
    const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
    state.itemText.set(itemKey, text);
    if (item.runId !== null) {
      const runKey = `${item.threadId}${PROCESS_DELIMITER}${item.runId}`;
      state.runText.set(runKey, text);
      let keys = state.itemKeysByRun.get(runKey);
      if (keys === undefined) {
        keys = new Set();
        state.itemKeysByRun.set(runKey, keys);
      }
      keys.add(itemKey);
    }
    if (delta.length === 0) return [];
    return [{ type: "turn.delta", threadId: item.threadId, turnId, kind: "text", text: delta, ts }];
  }
  if (item.type === "reasoning") {
    const itemKey = `${item.threadId}${PROCESS_DELIMITER}${item.id}`;
    const previous = state.itemText.get(itemKey) ?? "";
    const text = item.text ?? "";
    const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
    state.itemText.set(itemKey, text);
    if (item.runId !== null) {
      const runKey = `${item.threadId}${PROCESS_DELIMITER}${item.runId}`;
      let keys = state.itemKeysByRun.get(runKey);
      if (keys === undefined) {
        keys = new Set();
        state.itemKeysByRun.set(runKey, keys);
      }
      keys.add(itemKey);
    }
    if (delta.length === 0) return [];
    return [
      { type: "turn.delta", threadId: item.threadId, turnId, kind: "thought", text: delta, ts },
    ];
  }
  if (item.type === "user_message") {
    const msgKey = `${item.threadId}${PROCESS_DELIMITER}${item.messageId}`;
    if (state.seenUserMessages.has(msgKey)) return [];
    rememberBounded(state.seenUserMessages, msgKey);
    return [
      {
        type: "user.message",
        threadId: item.threadId,
        messageId: item.messageId,
        text: item.text ?? "",
        ts,
      },
    ];
  }
  if (item.type === "error") {
    state.runErrors.set(turnId, item.failure.message);
    return [];
  }
  return [];
}

function translateRuntimeRequest(
  event: OrchestrationV2DomainEvent,
  request: OrchestrationV2RuntimeRequest,
): ReadonlyArray<BridgeEvent> {
  const ts = isoOf(event.occurredAt);
  if (request.status === "pending") {
    return [
      {
        type: "request.pending",
        threadId: event.threadId,
        requestId: request.id,
        summary: `Waiting for a person: ${request.kind}`,
        ts,
      },
    ];
  }
  if (
    request.status === "resolved" ||
    request.status === "expired" ||
    request.status === "cancelled"
  ) {
    return [{ type: "request.resolved", threadId: event.threadId, requestId: request.id, ts }];
  }
  return [];
}

function translatePullRequestLink(
  event: OrchestrationV2DomainEvent,
  link: ThreadPullRequestLink,
): ReadonlyArray<BridgeEvent> {
  const state = prStateOf(link);
  if (state === null) return [];
  return [
    {
      type: "pr.updated",
      threadId: event.threadId,
      prUrl: link.url,
      prState: state,
      ts: isoOf(event.occurredAt),
    },
  ];
}

/**
 * Converts one T3 orchestration domain event into the society's bridge events. Streaming assistant
 * and reasoning items carry cumulative text, so the translator keeps the previous text and emits
 * only the new suffix as a delta.
 */
export function translateT3DomainEvent(
  event: OrchestrationV2DomainEvent,
  state: T3EventTranslatorState = createT3EventTranslatorState(),
): ReadonlyArray<BridgeEvent> {
  switch (event.type) {
    case "run.created":
    case "run.updated":
      return translateRunEvent(event, event.payload, state);
    case "turn-item.updated":
      return translateTurnItem(event, event.payload, state);
    case "runtime-request.updated":
      return translateRuntimeRequest(event, event.payload);
    case "thread.settled":
      return [
        {
          type: "thread.settled",
          threadId: event.threadId,
          settled: true,
          ts: isoOf(event.occurredAt),
        },
      ];
    case "thread.unsettled":
      return [
        {
          type: "thread.settled",
          threadId: event.threadId,
          settled: false,
          ts: isoOf(event.occurredAt),
        },
      ];
    case "thread.deleted":
      return [{ type: "thread.deleted", threadId: event.threadId, ts: isoOf(event.occurredAt) }];
    case "thread.pull-request-link-updated":
      return translatePullRequestLink(event, event.payload);
    case "thread.pull-request-synced": {
      const thread = event.payload;
      const ts = isoOf(event.occurredAt);
      return (thread.pullRequests ?? []).flatMap((link) => {
        const prState = prStateOf(link);
        return prState === null
          ? []
          : [
              {
                type: "pr.updated" as const,
                threadId: event.threadId,
                prUrl: link.url,
                prState,
                ts,
              },
            ];
      });
    }
    default:
      return [];
  }
}

/** Converts a project application event into a bridge event; metadata updates have no bridge shape. */
export function translateT3ProjectEvent(event: ApplicationProjectEvent): BridgeEvent | null {
  if (event.type === "project.created") {
    const project = event.payload;
    return {
      type: "project.created",
      project: {
        id: project.projectId,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
        ...(project.repositoryIdentity != null ? { isGit: true } : {}),
        createdAt: project.createdAt,
      },
      ts: event.occurredAt,
    };
  }
  if (event.type === "project.deleted") {
    return { type: "project.deleted", projectId: event.payload.projectId, ts: event.occurredAt };
  }
  return null;
}

function dispatchProjectStoredEvent(
  stored: ApplicationStoredEvent,
  emit: (event: BridgeEvent) => void,
  isScratchProject: (project: { readonly workspaceRoot: string }) => boolean,
): void {
  // Thread domain events arrive through `eventSink.stream()`; only project events come from here.
  if ("event" in stored) return;
  if (stored.aggregateKind !== "project") return;
  const translated = translateT3ProjectEvent(stored);
  if (translated === null) return;
  if (translated.type === "project.created" && isScratchProject(translated.project)) return;
  emit(translated);
}

export function createT3Bridge(services: T3BridgeServices): T3BridgeRuntime {
  const {
    context,
    config,
    projectService,
    projectionStore,
    threadLaunch,
    threadManagement,
    eventSink,
    eventStore,
    serverSettings,
    providerInstances,
    terminalManager,
    textGeneration,
    idAllocator,
    port,
  } = services;
  const listeners = new Set<(event: BridgeEvent) => void>();

  const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> =>
    Effect.runPromiseWith(context)(effect);

  const runOr = <A, E, B>(effect: Effect.Effect<A, E, never>, fallback: B): Promise<A | B> =>
    run(effect.pipe(Effect.orElseSucceed(() => fallback)));

  const emit = (event: BridgeEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // One broken subscriber must not break the bridge or its siblings.
      }
    }
  };

  const projectWorkspaceRoot = async (projectId: string | null): Promise<string | null> => {
    if (projectId === null) return null;
    const shell = await runOr(projectService.getShell(ProjectId.make(projectId)), null);
    return shell !== null && Option.isSome(shell) ? shell.value.workspaceRoot : null;
  };

  const mcpBaseUrl = (): string | null => {
    if (!Number.isFinite(port.current) || port.current <= 0) return null;
    const rawHost = config.host?.trim();
    const host =
      rawHost === undefined || rawHost.length === 0 || rawHost === "0.0.0.0" || rawHost === "::"
        ? "127.0.0.1"
        : rawHost.includes(":") && !rawHost.startsWith("[")
          ? `[${rawHost}]`
          : rawHost;
    return `http://${host}:${Math.trunc(port.current)}${SOCIETY_MCP_BASE_PATH}`;
  };

  const getDefaultModel = async (): Promise<RoleModelSelection | null> => {
    const settings = await runOr(serverSettings.getSettings, null);
    if (settings === null) return null;
    return roleModelSelectionOf(settings.defaultModelSelection);
  };

  const listAvailableModels = async (): Promise<BridgeProviderModels[]> => {
    const instances = await runOr(providerInstances.listInstances, []);
    const out: BridgeProviderModels[] = [];
    for (const instance of instances) {
      const snapshot = await runOr(instance.snapshot.getSnapshot, null);
      if (snapshot === null) continue;
      const available =
        snapshot.enabled &&
        snapshot.installed &&
        snapshot.status === "ready" &&
        snapshot.auth.status !== "unauthenticated";
      out.push(
        providerModelsOf(
          instance.instanceId,
          instance.driverKind,
          snapshot.displayName ?? instance.displayName ?? instance.instanceId,
          available,
          snapshot.models,
        ),
      );
    }
    return out;
  };

  const resolveLaunchModel = async (
    requested: RoleModelSelection | null | undefined,
  ): Promise<RoleModelSelection> => {
    if (requested !== null && requested !== undefined) return requested;
    const fallback = await getDefaultModel();
    if (fallback !== null) return fallback;
    const available = await listAvailableModels();
    for (const provider of available) {
      if (!provider.available) continue;
      const model = provider.models[0];
      if (model !== undefined) {
        return { providerInstanceId: provider.providerInstanceId, model: model.slug };
      }
    }
    throw new Error("No model is available to launch a society thread.");
  };

  const resolveProjectId = async (projectId: string | null): Promise<ProjectId> => {
    if (projectId !== null) return ProjectId.make(projectId);
    const shells = await runOr(projectService.listShells(), []);
    const first = shells[0];
    if (first !== undefined) return first.id;
    const commandId = await run(
      idAllocator.allocate.command({ fixtureName: "society", commandName: "bootstrap-project" }),
    );
    const newProjectId = await run(idAllocator.allocate.project({ fixtureName: "society" }));
    const segment = config.cwd.split(/[/\\]/).filter(Boolean).at(-1) ?? "society";
    const bootstrapped = await run(
      projectService.bootstrap({
        commandId,
        projectId: newProjectId,
        title: segment,
        workspaceRoot: config.cwd,
      }),
    );
    return bootstrapped.project.id;
  };

  const readProcesses = async (): Promise<SocietyProcess[]> => {
    const [terminals, threads] = await Promise.all([
      runOr(terminalManager.listMetadata, []),
      runOr(projectionStore.listActiveThreads(undefined, true), []),
    ]);
    const out: SocietyProcess[] = [];
    for (const terminal of terminals) {
      if (terminal.status !== "running" && terminal.status !== "starting") continue;
      out.push({
        id: ["terminal", terminal.threadId, terminal.terminalId].join(PROCESS_DELIMITER),
        kind: "terminal",
        label: terminal.label.length > 0 ? terminal.label : terminal.terminalId,
        command: terminal.label.length > 0 ? terminal.label : terminal.terminalId,
        cwd: terminal.worktreePath ?? terminal.cwd,
        t3_project_id: null,
        project_slug: null,
        t3_thread_id: terminal.threadId,
        agent_address: null,
        pid: terminal.pid,
        status: "running",
        started_at: terminal.updatedAt,
        can_stop: true,
      });
    }
    for (const entry of threads) {
      const records = await runOr(
        projectionStore.getThreadRecords(entry.id, ["subagents", "turnItems"], {
          subagentStatuses: ["pending", "running", "waiting"],
          turnItemTypes: ["command_execution"],
          turnItemStatuses: ["pending", "running", "waiting"],
        }),
        null,
      );
      if (records === null) continue;
      for (const subagent of records.subagents) {
        if (
          subagent.status !== "pending" &&
          subagent.status !== "running" &&
          subagent.status !== "waiting"
        ) {
          continue;
        }
        out.push({
          id: ["subagent", subagent.threadId, subagent.id].join(PROCESS_DELIMITER),
          kind: "subagent",
          label: subagent.title ?? subagent.prompt.slice(0, 80),
          command: subagent.prompt.slice(0, 200),
          cwd: null,
          t3_project_id: entry.projectId,
          project_slug: null,
          t3_thread_id: subagent.threadId,
          agent_address: null,
          pid: null,
          status: subagent.status === "pending" ? "idle" : "running",
          started_at: isoOf(subagent.startedAt ?? subagent.updatedAt),
          can_stop: true,
        });
      }
      for (const item of records.turnItems) {
        if (item.type !== "command_execution") continue;
        if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting") {
          continue;
        }
        out.push({
          id: ["command", item.threadId, item.id].join(PROCESS_DELIMITER),
          kind: "command",
          label: item.description ?? item.title ?? item.input.slice(0, 80),
          command: item.input,
          cwd: null,
          t3_project_id: entry.projectId,
          project_slug: null,
          t3_thread_id: item.threadId,
          agent_address: null,
          pid: null,
          status: "running",
          started_at: isoOf(item.startedAt ?? item.updatedAt),
          can_stop: true,
        });
      }
    }
    return out;
  };

  const stopProcessById = async (processId: string): Promise<boolean> => {
    const [kind, rawThreadId, rawTargetId] = processId.split(PROCESS_DELIMITER);
    if (kind === undefined || rawThreadId === undefined || rawTargetId === undefined) return false;
    const threadId = ThreadId.make(rawThreadId);
    if (kind === "terminal") {
      return run(
        terminalManager.close({ threadId: rawThreadId, terminalId: rawTargetId }).pipe(
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        ),
      );
    }
    if (kind === "subagent") {
      const records = await runOr(
        projectionStore.getThreadRecords(threadId, ["subagents"], {
          subagentIds: [NodeId.make(rawTargetId)],
        }),
        null,
      );
      const subagent: OrchestrationV2Subagent | undefined = records?.subagents.find(
        (candidate) => candidate.id === rawTargetId,
      );
      if (subagent === undefined) return false;
      const commandId = await run(
        idAllocator.allocate.command({ fixtureName: "society", commandName: "subagent-stop" }),
      );
      if (subagent.runId !== null) {
        await runOr(
          threadManagement.dispatch({
            type: "subagent.stop",
            commandId,
            threadId,
            runId: subagent.runId,
            subagentId: subagent.id,
          }),
          null,
        );
      } else {
        await runOr(threadManagement.dispatch({ type: "thread.stop", commandId, threadId }), null);
      }
      return true;
    }
    if (kind === "command") {
      const item = await runOr(
        projectionStore.getTurnItem({ threadId, itemId: TurnItemId.make(rawTargetId) }),
        null,
      );
      if (item === null) return false;
      const commandId = await run(
        idAllocator.allocate.command({ fixtureName: "society", commandName: "run-interrupt" }),
      );
      if (item.runId !== null) {
        await runOr(
          threadManagement.dispatch({
            type: "run.interrupt",
            commandId,
            threadId,
            runId: item.runId,
            reason: "Stopped from the society Processes view",
          }),
          null,
        );
      } else {
        await runOr(threadManagement.dispatch({ type: "thread.stop", commandId, threadId }), null);
      }
      return true;
    }
    return false;
  };

  const scratchRoot =
    typeof config.baseDir === "string" && config.baseDir.length > 0
      ? normalizeProjectPathForComparison(`${config.baseDir.replace(/[/\\]+$/, "")}/scratch`)
      : null;
  const isScratchProject = (project: { readonly workspaceRoot: string }): boolean =>
    scratchRoot !== null &&
    normalizeProjectPathForComparison(project.workspaceRoot) === scratchRoot;

  const bridge: T3Bridge = {
    dataDir: config.stateDir,
    mcpBaseUrl,
    listProjects: async () => {
      const shells = await runOr(projectService.listShells(), []);
      return shells
        .filter((shell) => !isScratchProject(shell))
        .map((shell) => bridgeProjectOf(shell));
    },
    getProject: async (projectId) => {
      const shell = await runOr(projectService.getShell(ProjectId.make(projectId)), null);
      if (shell === null || Option.isNone(shell) || isScratchProject(shell.value)) return null;
      return bridgeProjectOf(shell.value);
    },
    listThreads: async () => {
      const decode = await runOr(projectionStore.readShellSnapshot({ location: "active" }), null);
      if (decode === null) return [];
      const snapshot = await runOr(decode, null);
      if (snapshot === null) return [];
      const shells = await runOr(projectService.listShells(), []);
      const roots = new Map(shells.map((shell) => [shell.id, shell.workspaceRoot] as const));
      return [...snapshot.threads, ...snapshot.archivedThreads].map((thread) =>
        bridgeThreadOfShell(thread, roots.get(thread.projectId) ?? null),
      );
    },
    getThread: async (threadId) => {
      const thread = await runOr(projectionStore.findThread(ThreadId.make(threadId)), null);
      if (thread === null) return null;
      const workspaceRoot = await projectWorkspaceRoot(thread.projectId);
      return bridgeThreadOfAppThread(thread, workspaceRoot);
    },
    readThreadMessages: async (threadId, opts) => {
      const records = await runOr(
        projectionStore.getThreadRecords(
          ThreadId.make(threadId),
          ["messages"],
          opts?.limit === undefined ? {} : { recentMessageLimit: opts.limit },
        ),
        null,
      );
      if (records === null) return [];
      return records.messages.map((message) => ({
        id: message.id,
        role: message.role,
        text: message.text,
        createdAt: isoOf(message.createdAt),
      }));
    },
    launchThread: async (input: BridgeLaunchThreadInput) => {
      const model = await resolveLaunchModel(input.modelSelection);
      const projectId = await resolveProjectId(input.projectId);
      const strategy = input.workspaceStrategy;
      const workspaceStrategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy =
        strategy?.type === "worktree"
          ? {
              type: "worktree",
              baseRef: strategy.baseRef ?? "HEAD",
              ...(strategy.branch === undefined ? {} : { branch: strategy.branch }),
              startFromOrigin: false,
            }
          : {
              type: "root",
              ...(strategy?.branch === undefined ? {} : { branch: strategy.branch }),
            };
      const commandId = await run(
        idAllocator.allocate.command({ fixtureName: "society", commandName: "launch-thread" }),
      );
      const launched = await run(
        threadLaunch.launch({
          commandId,
          projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection: toModelSelection(model),
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy,
          ...(input.initialMessage !== undefined && input.initialMessage.length > 0
            ? { initialMessage: { text: input.initialMessage, attachments: [] } }
            : {}),
          createdBy: "system",
          creationSource: "server",
        }),
      );
      const workspaceRoot = await projectWorkspaceRoot(launched.projection.thread.projectId);
      return bridgeThreadOfAppThread(launched.projection.thread, workspaceRoot);
    },
    sendTurn: async (input: BridgeSendTurnInput) => {
      const threadId = ThreadId.make(input.threadId);
      const thread = await runOr(projectionStore.findThread(threadId), null);
      if (thread === null) throw new Error(`Thread ${input.threadId} was not found.`);
      const commandId = await run(
        idAllocator.allocate.command({ fixtureName: "society", commandName: "send-turn" }),
      );
      const messageId = await run(idAllocator.allocate.message({ threadId, ordinal: 1 }));
      await run(
        threadManagement.sendToThread({
          projectId: thread.projectId,
          commandId,
          threadId,
          messageId,
          text: input.text,
          attachments: [],
          mode: input.delivery === "steer" ? "steer" : "queue",
          ...(input.senderThreadId === undefined
            ? {}
            : { senderThreadId: ThreadId.make(input.senderThreadId) }),
          createdBy: input.senderThreadId === undefined ? "user" : "agent",
          creationSource: "server",
        }),
      );
    },
    interruptThread: async (threadId) => {
      const commandId = await run(
        idAllocator.allocate.command({ fixtureName: "society", commandName: "interrupt-thread" }),
      );
      await runOr(
        threadManagement.dispatch({
          type: "thread.stop",
          commandId,
          threadId: ThreadId.make(threadId),
          reason: "Stopped by the society",
        }),
        null,
      );
    },
    settleThread: async (threadId, settled) => {
      const commandId = await run(
        idAllocator.allocate.command({ fixtureName: "society", commandName: "settle-thread" }),
      );
      const id = ThreadId.make(threadId);
      await runOr(
        settled
          ? threadManagement.dispatch({ type: "thread.settle", commandId, threadId: id })
          : threadManagement.dispatch({
              type: "thread.unsettle",
              commandId,
              threadId: id,
              reason: "user",
            }),
        null,
      );
    },
    updateThreadModel: async (threadId, model) => {
      const commandId = await run(
        idAllocator.allocate.command({ fixtureName: "society", commandName: "update-model" }),
      );
      await runOr(
        threadManagement.dispatch({
          type: "thread.model-selection.set",
          commandId,
          threadId: ThreadId.make(threadId),
          modelSelection: toModelSelection(model),
        }),
        null,
      );
    },
    getDefaultModel,
    listAvailableModels,
    listProcesses: readProcesses,
    stopProcess: stopProcessById,
    completeFast: async (input: BridgeCompleteFastInput) => {
      const model = input.model ?? (await getDefaultModel()) ?? (await resolveLaunchModel(null));
      const selection = toModelSelection(model);
      const shells = await runOr(projectService.listShells(), []);
      const cwd = shells[0]?.workspaceRoot ?? config.cwd;
      const prompt = [input.system.trim(), input.prompt.trim()]
        .filter((part) => part.length > 0)
        .join("\n\n");
      let result: Option.Option<{ readonly transcription: string }>;
      try {
        result = await run(
          textGeneration
            .generateTranscriptionPostProcessing({ cwd, prompt, modelSelection: selection })
            .pipe(Effect.timeoutOption(COMPLETE_FAST_TIMEOUT)),
        );
      } catch (error) {
        throw new Error(String(error), { cause: error });
      }
      if (Option.isNone(result)) {
        throw new Error("Fast completion timed out.");
      }
      return result.value.transcription;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  const state = createT3EventTranslatorState();

  const start: Effect.Effect<void, never, Scope.Scope> = Effect.all(
    [
      eventSink.stream().pipe(
        Stream.runForEach((stored: OrchestrationV2StoredEvent) =>
          Effect.sync(() => {
            for (const event of translateT3DomainEvent(stored.event, state)) emit(event);
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Society bridge stopped reading T3 thread events", { cause }),
        ),
      ),
      Effect.flatMap(
        (eventStore.latestApplicationSequence ?? Effect.succeed(0)).pipe(
          Effect.orElseSucceed(() => 0),
        ),
        (latestSequence) =>
          eventStore.streamApplicationEvents({ afterSequence: latestSequence }).pipe(
            Stream.runForEach((stored: ApplicationStoredEvent) =>
              Effect.sync(() => {
                dispatchProjectStoredEvent(stored, emit, isScratchProject);
              }),
            ),
          ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Society bridge stopped reading T3 project events", { cause }),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.asVoid);

  return {
    bridge,
    setBoundPort: (nextPort: number) => {
      port.current = nextPort;
    },
    start,
  };
}
