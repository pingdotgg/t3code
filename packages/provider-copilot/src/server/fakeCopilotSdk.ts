import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeCopilotAdapter } from "./adapter.ts";
import {
  CopilotSdk,
  CopilotSdkError,
  type CopilotClientHandle,
  type CopilotEvent,
  type CopilotMcpServer,
  type CopilotMessageOptions,
  type CopilotSessionHandle,
  type CopilotSessionOptions,
  type CopilotTask,
  type CopilotTodo,
  type CopilotSettingsDocument,
  type CopilotSignInStep,
} from "./sdk.ts";

export const COPILOT_TEST_LAYER = ProviderContinuationRequests.layer.pipe(
  Layer.provideMerge(AdapterHarness.testLayer()),
);

export class FakeCopilotSession {
  readonly history: Array<CopilotEvent>;
  readonly calls: Array<string> = [];
  readonly permissionModes: Array<string> = [];
  tasks: ReadonlyArray<CopilotTask> = [];
  todos: ReadonlyArray<CopilotTodo> = [];
  skills: Readonly<Record<string, string>> = {};
  disconnected = false;
  canCancelTask = true;
  readonly sessionId: string;
  readonly options: CopilotSessionOptions;
  readonly restartedServers: Array<CopilotMcpServer> = [];
  private readonly runtime: FakeCopilotRuntime;

  constructor(
    sessionId: string,
    options: CopilotSessionOptions,
    runtime: FakeCopilotRuntime,
    history: ReadonlyArray<CopilotEvent> = [],
  ) {
    this.sessionId = sessionId;
    this.options = options;
    this.runtime = runtime;
    this.history = [...history];
  }

  /** Delivers one event as Copilot would, keeping the ones it stores. */
  emit(
    type: CopilotEvent["type"],
    data: Record<string, unknown> = {},
    extra: { readonly agentId?: string; readonly ephemeral?: true } = {},
  ) {
    this.runtime.eventCount += 1;
    const event = {
      id: `event-${this.runtime.eventCount}`,
      timestamp: "2026-01-01T00:00:00.000Z",
      parentId: null,
      type,
      data,
      ...extra,
    } as unknown as CopilotEvent;
    if (extra.ephemeral !== true) {
      this.history.push(event);
      if (type === "user.message") this.runtime.saved.add(this.sessionId);
    }
    this.options.events?.onEvent?.(event);
    return event.id;
  }

  readPrompt(message: CopilotMessageOptions) {
    this.emit("user.message", {
      content: message.prompt,
      ...(message.clientTurnId === undefined ? {} : { clientTurnId: message.clientTurnId }),
    });
    this.emit("assistant.turn_start", { turnId: "0" });
  }

  say(text: string) {
    const messageId = `message-${this.runtime.eventCount}`;
    this.emit("assistant.message_delta", { messageId, deltaContent: text }, { ephemeral: true });
    this.emit("assistant.message", { messageId, content: text });
  }

  idle(aborted = false) {
    this.emit("assistant.turn_end", { turnId: "0" });
    this.emit("assistant.idle", aborted ? { aborted } : {}, { ephemeral: true });
  }

  reply(message: CopilotMessageOptions, text: string) {
    this.readPrompt(message);
    this.say(text);
    this.idle();
  }

  handle(): CopilotSessionHandle {
    const call = async (name: string) => {
      if (this.runtime.dead) throw new Error("Connection is closed.");
      this.calls.push(name);
    };
    return {
      sessionId: this.sessionId,
      send: async (message) => {
        await call(`send:${message.mode}`);
        this.runtime.onSend(this, message);
        return `sent:${message.clientTurnId}`;
      },
      abort: async () => {
        await call("abort");
        this.runtime.onAbort(this);
      },
      interruptAnswer: async () => {
        await call("interruptAnswer");
        this.runtime.onAbort(this);
      },
      switchModel: (model) => call(`switchModel:${model}`),
      rename: (name) => call(`rename:${name}`),
      restartMcpServer: async (server, config) => {
        this.restartedServers.push(config);
        await call(`restartMcpServer:${server}`);
        if (this.runtime.refusesRestart) throw new Error("Cannot reconnect.");
      },
      mcpConnected: async () => false,
      signInToMcp: async () => undefined,
      events: async () => {
        await call("events");
        return this.history;
      },
      disconnect: async () => {
        await call("disconnect");
        this.disconnected = true;
      },
      setPermissionMode: async (mode) => {
        await call("setPermissionMode");
        this.permissionModes.push(mode);
        return mode;
      },
      setAgentMode: (mode) => call(`setAgentMode:${mode}`),
      selectAgent: async (id) => {
        await call(`selectAgent:${id}`);
        return id === undefined || this.runtime.agents.includes(id);
      },
      trustsProject: async () => this.runtime.trustsProject,
      allowProjectCommands: (servers) => call(`allowProjectCommands:${servers.join()}`),
      withholdAgentServers: () => call("withholdAgentServers"),
      todos: async () => this.todos,
      tasks: async () => this.tasks,
      endShells: async () => {},
      cancelTask: async (id) => {
        await call(`cancelTask:${id}`);
        return this.canCancelTask;
      },
      truncate: async (eventId) => {
        await call(`truncate:${eventId}`);
        const index = this.history.findIndex((event) => event.id === eventId);
        if (index === -1) throw new Error("Event not found");
        this.history.length = index;
      },
      compact: async (instructions) => {
        await call(instructions === undefined ? "compact" : `compact:${instructions}`);
        return true;
      },
      abortCompaction: () => call("abortCompaction"),
      commandNames: async () => Object.keys(this.skills),
      commandPrompt: async (name) => {
        const prompt = this.skills[name];
        if (prompt === undefined) throw new Error("Unknown command");
        return prompt;
      },
      suppressInitSuggestion: async () => {
        await call("init suppress");
        return "Init suggestion suppressed for this repository.";
      },
    };
  }
}

/** Stands in for the CLI behind the SDK: sessions live here and outlast the handles to them. */
export class FakeCopilotRuntime {
  eventCount = 0;
  readonly saved = new Set<string>();
  dead = false;
  trustsProject = false;
  refusesRestart = false;
  openElsewhere = false;
  readonly sessions: Array<FakeCopilotSession> = [];
  agents: ReadonlyArray<string> = [];
  agentServers: ReadonlyArray<string> = [];
  settings: CopilotSettingsDocument = {};
  login: Awaited<ReturnType<CopilotClientHandle["auth"]>> = {
    isAuthenticated: true,
    login: "octocat",
    authType: "user",
  };
  /** What sign-in answers in turn; it waits for the user once these run out. */
  signInSteps: Array<CopilotSignInStep> = [];
  signOutError: Error | undefined;
  /** Account calls in order, each with what it was given. */
  readonly accountCalls: Array<readonly [name: string, input?: unknown]> = [];
  onSend: (session: FakeCopilotSession, message: CopilotMessageOptions) => void = (
    session,
    message,
  ) => session.reply(message, `Reply to ${message.prompt}`);
  onAbort: (session: FakeCopilotSession) => void = (session) => session.idle(true);

  environment: NodeJS.ProcessEnv = {};

  get session(): FakeCopilotSession {
    const session = this.sessions.at(-1);
    if (session === undefined) throw new Error("Copilot has no session yet");
    return session;
  }

  private open(id: string, options: CopilotSessionOptions, history: ReadonlyArray<CopilotEvent>) {
    const session = new FakeCopilotSession(id, options, this, history);
    this.sessions.push(session);
    return session.handle();
  }

  readonly client: CopilotClientHandle = {
    ping: async () => {
      if (this.dead) throw new Error("Connection is closed.");
    },
    version: async () => "1.0.129",
    auth: async () => this.login,
    beginSignIn: async (request) => {
      this.accountCalls.push(["begin", request]);
      return "flow";
    },
    advanceSignIn: async (_flowId, allowPlaintext) => {
      if (allowPlaintext !== undefined) this.accountCalls.push(["allowPlaintext", allowPlaintext]);
      return this.signInSteps.shift() ?? new Promise<never>(() => {});
    },
    cancelSignIn: async (flowId) => {
      this.accountCalls.push(["cancel", flowId]);
    },
    useAccount: async (accountId) => {
      this.accountCalls.push(["useAccount", accountId]);
    },
    signOut: async () => {
      this.accountCalls.push(["signOut"]);
      if (this.signOutError) throw this.signOutError;
    },
    account: async () => ({
      plan: "individual",
      quotaReset: undefined,
      chatEnabled: true,
      canSignUp: false,
    }),
    settings: async () => this.settings,
    models: async () => [],
    ownModels: async () => [],
    autoTiers: async () => [],
    quota: async () => ({ quotaSnapshots: {} }),
    skills: async () => [],
    agents: async () => [],
    projectAgentServers: async () => this.agentServers,
    createSession: async (options) => this.open(options.sessionId, options, []),
    saveSession: async (id) => {
      this.saved.add(id);
    },
    resumeSession: async (id, options) => {
      const known = this.sessions.findLast((session) => session.sessionId === id);
      if (known === undefined || !this.saved.has(id)) {
        throw new CopilotSdkError({ operation: "resume", reason: "session_missing" });
      }
      return this.open(id, options, known.history);
    },
    isOpenElsewhere: async () => this.openElsewhere,
    forkSession: async (id, toEventId) => {
      const source = this.sessions.findLast((session) => session.sessionId === id);
      if (source === undefined) throw new Error("Session not found");
      const end =
        toEventId === undefined
          ? source.history.length
          : source.history.findIndex((event) => event.id === toEventId);
      const forkId = `${id}-fork`;
      this.saved.add(forkId);
      this.sessions.push(
        new FakeCopilotSession(forkId, source.options, this, source.history.slice(0, end)),
      );
      return forkId;
    },
    complete: async () => "",
  };
}

export const makeFakeCopilotAdapter = (
  runtime: FakeCopilotRuntime,
  environment: NodeJS.ProcessEnv = {},
) =>
  makeCopilotAdapter({
    instanceId: ProviderInstanceId.make("copilot-test"),
    binaryPath: "copilot",
    environment,
  }).pipe(
    Effect.provideService(CopilotSdk, {
      open: (input) =>
        Effect.sync(() => {
          runtime.environment = input.environment;
          return runtime.client;
        }),
    }),
  );
