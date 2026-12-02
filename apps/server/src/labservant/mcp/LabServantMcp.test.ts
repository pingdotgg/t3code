import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  isLabServantRefusal,
  type LabServantAction,
  type LabServantEnabledSnapshot,
  type LabServantEnvironment,
  type LabServantJobSummary,
  LabServantRefusal,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter } from "effect/http";

import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import * as McpClientInput from "../../mcp/McpClientInput.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as LabServant from "../LabServant.ts";
import * as LabServantJobs from "../LabServantJobs.ts";
import * as LabServantHandlers from "./handlers.ts";
import * as LabServantMcp from "./LabServantMcp.ts";
import { LabServantToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment-labservant-mcp-test");
const GHENT_ROOT = "/environments/labservant.ghent";
const SOURCE_ROOT = "/environments/labservant";

const environment = (city: string): LabServantEnvironment => ({
  id: `id-${city}`,
  name: `labservant.${city}`,
  path: `/environments/labservant.${city}`,
  client: "ACME",
  status: "ready",
  createdAt: "2026-11-01T00:00:00.000Z",
  linked: false,
  siteUrl: null,
  database: `lsm_${city}_0123456789`,
  testDatabase: `lsm_${city}_0123456789_test`,
  otherOwnedDatabases: [],
  cloneProfile: "development",
  pinned: false,
  notes: "",
});

const job = (target: string): LabServantJobSummary => ({
  id: `job-${target}`,
  target,
  kind: "remove",
  title: "Remove",
  status: "queued",
  createdAt: "2026-11-01T00:00:00.000Z",
  stepCount: 0,
  cancellable: false,
  interruptible: false,
});

const SNAPSHOT: LabServantEnabledSnapshot = {
  enabled: true,
  configured: { ok: true },
  capabilities: {
    platform: "linux",
    herd: false,
    tablePlus: false,
    finder: false,
    mysqlClient: false,
    clone: "copy",
  },
  importNeeded: false,
  source: { path: SOURCE_ROOT, ready: true, siteUrl: "https://labservant.test" },
  environments: [environment("ghent"), environment("kyoto")],
  jobs: [job("id-ghent"), job("id-kyoto")],
  tasks: [],
};

const DESTRUCTIVE: ReadonlySet<LabServantAction["_tag"]> = new Set([
  "environment.remove",
  "environment.resetTests",
  "environment.switchClient",
]);

/**
 * The facade as far as MCP sees it: a destructive action checks the typed name, refuses outside
 * clients and asks an agent through `approve`, with a new nonce each call as the real one does.
 */
const makeFacade = Effect.fn("test.makeFacade")(function* () {
  const enabled = yield* Ref.make(true);
  const acted = yield* Ref.make<ReadonlyArray<LabServantAction>>([]);
  const asked = yield* Ref.make(0);
  const target = (action: LabServantAction) =>
    "environmentId" in action && action.environmentId !== undefined
      ? action.environmentId
      : "target" in action
        ? action.target
        : "source";
  const layer = Layer.mock(LabServant.LabServant)({
    snapshot: Effect.map(Ref.get(enabled), (on) => (on ? SNAPSHOT : { enabled: false as const })),
    matchProject: (root) =>
      Effect.succeed(
        root === GHENT_ROOT
          ? Option.some("id-ghent")
          : root === SOURCE_ROOT
            ? Option.some("source")
            : Option.none(),
      ),
    read: (query) => {
      switch (query._tag) {
        case "job":
          return Effect.succeed({
            _tag: "job" as const,
            job: { ...job(query.jobId.replace(/^job-/, "")), steps: [] },
          });
        case "importCandidates":
          return Effect.succeed({
            _tag: "importCandidates" as const,
            candidates: [],
            defaultPath: "/ls-manager/state.json",
          });
        case "logs.list":
          return Effect.succeed({
            _tag: "logs.list" as const,
            files: [
              {
                path: "storage/logs/laravel.log",
                size: 10,
                modifiedAt: "2026-11-01T00:00:00.000Z",
                kind: "laravel" as const,
              },
            ],
          });
        case "logs.read":
          return Effect.succeed({
            _tag: "logs.read" as const,
            file: query.file,
            size: 10,
            from: 0,
            entries: ["12:03", "12:02", "12:01"].map((time, offset) => ({
              time,
              level: "ERROR",
              channel: "local",
              message: time,
              details: "",
              offset,
            })),
            truncated: false,
            cursor: { file: query.file, offset: 10, size: 10 },
            rotated: false,
          });
        default:
          return Effect.fail(new LabServantRefusal({ reason: "not-implemented" }));
      }
    },
    act: (action, caller) =>
      Effect.gen(function* () {
        if (DESTRUCTIVE.has(action._tag) && "confirm" in action) {
          const name = SNAPSHOT.environments.find((env) => env.id === target(action))?.name;
          if (action.confirm !== name)
            return yield* new LabServantRefusal({ reason: "confirm-mismatch" });
          if (caller._tag !== "agent" || caller.approve === undefined)
            return yield* new LabServantRefusal({ reason: "approval-unavailable" });
          const count = yield* Ref.updateAndGet(asked, (value) => value + 1);
          const answer = yield* caller.approve({
            key: "labservant-destructive",
            action: action._tag,
            environmentId: target(action),
            environmentName: name,
            nonce: `facade-${count}`,
            message: `Change ${name} (request ${count})`,
          });
          if (answer !== "accepted")
            return yield* new LabServantRefusal({
              reason: answer === "declined" ? "approval-declined" : "approval-unavailable",
            });
        }
        yield* Ref.update(acted, (actions) => [...actions, action]);
        if (action._tag === "loginLink")
          return {
            _tag: "url" as const,
            url: `https://${action.environmentId}.test/login/signed?signature=abc`,
          };
        if (action._tag === "openInBrowser" || action._tag === "openOnHost")
          return { _tag: "done" as const };
        return { _tag: "job" as const, job: job(target(action)) };
      }),
  });
  return { layer, enabled, acted };
});

/** Thread `thread-<name>` belongs to project `project-<name>`, whose folder `roots` names. */
const layerProjects = (roots: Readonly<Record<string, string>>) =>
  Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed({
          ...liveThreadShell(threadId),
          projectId: ProjectId.make(threadId.replace(/^thread-/, "project-")),
        }),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (projectId) =>
        Effect.succeed(
          Option.fromNullishOr(roots[projectId]).pipe(
            Option.map((workspaceRoot) => ({ id: projectId, workspaceRoot }) as never),
          ),
        ),
    }),
  );

const ROOTS = {
  "project-ghent": GHENT_ROOT,
  "project-source": SOURCE_ROOT,
  "project-elsewhere": "/home/someone/app",
};

const layerHandlerServices = (facade: Layer.Layer<LabServant.LabServant>) =>
  Layer.mergeAll(
    facade,
    Layer.mock(LabServantJobs.LabServantJobs)({
      wait: (jobId) => Effect.succeed(job(jobId.replace(/^job-/, ""))),
    }),
    layerProjects(ROOTS),
    NodeCrypto.layer,
  );

const threadScope = (name: string): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `provider-session-${name}`,
  thread: {
    threadId: ThreadId.make(`thread-${name}`),
    providerSessionId: `provider-session-${name}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const clientScope = (
  client: Partial<McpInvocationContext.McpClientCaller> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "client-session",
  thread: undefined,
  client: {
    sessionId: "client-session",
    label: "t3 labservant cli",
    access: "full-access",
    ...client,
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

/** How the calling MCP client can be asked, as the transport would provide it. */
type Client =
  | {
      readonly _tag: "session";
      readonly answer: "accept" | "decline";
      readonly elicitation?: boolean;
    }
  | {
      readonly _tag: "sessionless";
      readonly reply?: { readonly action: string; readonly state: string };
    };

const makeHarness = Effect.fn("test.makeLabServantMcpHarness")(function* () {
  const facade = yield* makeFacade();
  const services = layerHandlerServices(facade.layer);
  const toolkit = yield* LabServantToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(LabServantHandlers.layer).pipe(Layer.provide(services)),
    ),
  );
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const elicited: Array<string> = [];

  /** Makes thread `name` sessionful: its provider session holds a live T3 MCP session. */
  const startSession = (name: string) => {
    const scope = threadScope(name);
    return sessions.set({
      environmentId,
      threadId: scope.thread!.threadId,
      providerSessionId: scope.thread!.providerSessionId,
      providerInstanceId: scope.thread!.providerInstanceId,
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer test",
      browserToolsAvailable: false,
    });
  };

  const call = <Name extends keyof typeof LabServantToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    scope: McpInvocationContext.McpInvocationScope,
    client: Client = { _tag: "session", answer: "accept" },
  ) =>
    Effect.gen(function* () {
      const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
      const chunks = yield* toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: client._tag === "session" ? "2025-06-18" : "2026-07-28",
            clientCapabilities: new McpSchema.ClientCapabilities(
              client._tag === "session" && client.elicitation === false ? {} : { elicitation: {} },
            ),
            ...(client._tag === "sessionless" && client.reply !== undefined
              ? {
                  inputResponses: { "labservant-destructive": { action: client.reply.action } },
                  requestState: client.reply.state,
                }
              : {}),
          }),
        ),
        client._tag === "session"
          ? Effect.provideService(McpSchema.McpServerClient, {
              getClient: Effect.succeed({
                elicit: (input: { readonly message: string }) =>
                  Effect.sync(() => {
                    elicited.push(input.message);
                    return { action: client.answer, content: {} };
                  }),
              }),
            } as never)
          : (effect) => effect,
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      );
      const last = chunks.at(-1)!;
      return {
        result: last.result as unknown,
        failed: last.isFailure,
        asked: yield* Ref.get(request),
      };
    });

  const refusal = (outcome: { readonly result: unknown; readonly failed: boolean }) =>
    outcome.failed && isLabServantRefusal(outcome.result) ? outcome.result.reason : undefined;

  return { call, refusal, startSession, sessions, elicited, ...facade };
});

const REMOVE_GHENT = { environment: "ghent", confirm: "labservant.ghent" } as const;

describe("labservant MCP tools", () => {
  it.effect("opens the requested browser page and respects checkout access", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const ghent = threadScope("ghent");
      const source = threadScope("source");
      for (const app of ["site", "login"] as const) {
        expect(
          yield* harness.call("open_on_host", { environment: "ghent", app }, ghent),
        ).toMatchObject({
          failed: false,
          result: { _tag: "done" },
        });
      }
      expect(
        harness.refusal(
          yield* harness.call("open_on_host", { environment: "kyoto", app: "login" }, ghent),
        ),
      ).toBe("outside-project");
      expect(
        harness.refusal(
          yield* harness.call("open_on_host", { environment: "source", app: "site" }, ghent),
        ),
      ).toBe("outside-project");
      expect(
        harness.refusal(yield* harness.call("login_link", { environment: "source" }, ghent)),
      ).toBe("outside-project");
      for (const scope of [clientScope(), source]) {
        for (const app of ["site", "login"] as const) {
          expect(
            yield* harness.call("open_on_host", { environment: "source", app }, scope),
          ).toMatchObject({ failed: false, result: { _tag: "done" } });
        }
        expect(yield* harness.call("login_link", { environment: "source" }, scope)).toMatchObject({
          failed: false,
          result: { url: "https://source.test/login/signed?signature=abc" },
        });
      }
      expect(
        yield* harness.call(
          "open_on_host",
          { environment: "source", app: "finder" },
          clientScope(),
        ),
      ).toMatchObject({ failed: false, result: { _tag: "done" } });
      expect(yield* Ref.get(harness.acted)).toEqual([
        { _tag: "openInBrowser", environmentId: "id-ghent", login: false },
        { _tag: "openInBrowser", environmentId: "id-ghent", login: true },
        { _tag: "openInBrowser", environmentId: "source", login: false },
        { _tag: "openInBrowser", environmentId: "source", login: true },
        { _tag: "loginLink", environmentId: "source" },
        { _tag: "openInBrowser", environmentId: "source", login: false },
        { _tag: "openInBrowser", environmentId: "source", login: true },
        { _tag: "loginLink", environmentId: "source" },
        { _tag: "openOnHost", target: "source", app: "finder" },
      ]);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("refuse a thread whose project is no environment, and other targets than its own", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const elsewhere = threadScope("elsewhere");
      expect(harness.refusal(yield* harness.call("status", {}, elsewhere))).toBe("outside-project");
      expect(
        harness.refusal(
          yield* harness.call("test", { environment: "ghent", filter: "Login" }, elsewhere),
        ),
      ).toBe("outside-project");

      const ghent = threadScope("ghent");
      expect(
        yield* harness.call("test", { environment: "ghent", filter: "Login" }, ghent),
      ).toMatchObject({ failed: false, result: { job: { target: "id-ghent" } } });
      for (const [name, params] of [
        ["test", { environment: "kyoto", filter: "Login" }],
        ["environment_create", { name: "haarlem", client: "ACME" }],
        ["source_update", {}],
        ["job_stop", { jobId: "job-id-kyoto" }],
      ] as const)
        expect(harness.refusal(yield* harness.call(name, params as never, ghent))).toBe(
          "outside-project",
        );
      expect(yield* harness.call("jobs", {}, ghent)).toMatchObject({
        result: { jobs: [{ target: "id-ghent" }] },
      });
      expect((yield* Ref.get(harness.acted)).map((action) => action._tag)).toEqual(["test"]);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "fill in the newest LS Manager state file for the CLI's import, and name the log read",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.call("import", { dryRun: true }, clientScope());
        yield* harness.call("import", { stateFile: "" }, clientScope());
        yield* harness.call("import", { stateFile: "/elsewhere/state.json" }, clientScope());
        expect(
          harness.refusal(yield* harness.call("import", { dryRun: true }, threadScope("ghent"))),
        ).toBe("approval-unavailable");
        expect(yield* Ref.get(harness.acted)).toEqual([
          { _tag: "import", stateFile: "/ls-manager/state.json", dryRun: true },
          { _tag: "import", stateFile: "/ls-manager/state.json", dryRun: false },
          { _tag: "import", stateFile: "/elsewhere/state.json", dryRun: false },
        ]);
        const logs = yield* harness.call("logs", { environment: "ghent", limit: 2 }, clientScope());
        expect(logs).toMatchObject({ result: { file: "storage/logs/laravel.log" } });
        expect(
          (logs as { result: { entries: Array<{ time: string }> } }).result.entries.map(
            (entry) => entry.time,
          ),
        ).toEqual(["12:02", "12:03"]);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("serve outside clients only with full access and no link", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      expect(yield* harness.call("environments", {}, clientScope())).toMatchObject({
        failed: false,
        result: { environments: [{ name: "labservant.ghent" }, { name: "labservant.kyoto" }] },
      });
      for (const scope of [
        clientScope({ access: "auto" }),
        clientScope({ narrowedTo: { runtimeMode: "auto", interactionMode: "default" } }),
        clientScope({ linked: true }),
      ])
        expect(harness.refusal(yield* harness.call("environments", {}, scope))).toBe(
          "approval-unavailable",
        );
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("refuse everything while LabServant is off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.enabled, false);
      yield* harness.startSession("ghent");
      for (const scope of [clientScope(), threadScope("ghent")]) {
        expect(harness.refusal(yield* harness.call("status", {}, scope))).toBe("disabled");
        expect(
          harness.refusal(yield* harness.call("environment_remove", REMOVE_GHENT, scope)),
        ).toBe("disabled");
      }
      expect(harness.elicited).toEqual([]);
      expect(yield* Ref.get(harness.acted)).toEqual([]);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect(
    "run a destructive tool only with the person's approval through a sessionful thread",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const ghent = threadScope("ghent");
        const removed = () =>
          Ref.get(harness.acted).pipe(
            Effect.map((actions) =>
              actions.filter((action) => action._tag === "environment.remove"),
            ),
          );

        // Without a live MCP session there is nowhere to keep the request, so nobody is asked.
        expect(
          harness.refusal(yield* harness.call("environment_remove", REMOVE_GHENT, ghent)),
        ).toBe("approval-unavailable");
        expect(harness.elicited).toEqual([]);

        yield* harness.startSession("ghent");
        expect(
          yield* harness.call("environment_remove", REMOVE_GHENT, ghent, {
            _tag: "session",
            answer: "accept",
          }),
        ).toMatchObject({ failed: false, result: { job: { target: "id-ghent" } } });
        expect(harness.elicited).toHaveLength(1);
        expect(harness.elicited[0]).toMatch(
          /^Remove labservant\.ghent: its checkout, its site and its databases lsm_ghent_0123456789 and lsm_ghent_0123456789_test \(request [0-9a-f]{8}\)$/,
        );

        expect(
          harness.refusal(
            yield* harness.call("environment_remove", REMOVE_GHENT, ghent, {
              _tag: "session",
              answer: "decline",
            }),
          ),
        ).toBe("approval-declined");
        expect(
          harness.refusal(
            yield* harness.call("environment_remove", REMOVE_GHENT, ghent, {
              _tag: "session",
              answer: "accept",
              elicitation: false,
            }),
          ),
        ).toBe("approval-unavailable");
        // Each call is asked anew: no "allow for session" grant can match a later message.
        expect(new Set(harness.elicited).size).toBe(harness.elicited.length);

        // Where the provider shows T3's approval cards, its client's accept alone is no approval.
        yield* harness.sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
        expect(
          harness.refusal(yield* harness.call("environment_remove", REMOVE_GHENT, ghent)),
        ).toBe("approval-declined");

        expect(
          harness.refusal(
            yield* harness.call(
              "environment_remove",
              { environment: "ghent", confirm: "ghent" },
              ghent,
            ),
          ),
        ).toBe("confirm-mismatch");
        expect(
          harness.refusal(yield* harness.call("environment_remove", REMOVE_GHENT, clientScope())),
        ).toBe("approval-unavailable");
        expect(yield* removed()).toHaveLength(1);
        expect(harness.elicited).toHaveLength(3);
      }).pipe(Effect.provide(McpProviderSessions.layer)),
  );

  it.effect("keep the nonce when a sessionless client calls back with the person's reply", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const ghent = threadScope("ghent");
      yield* harness.startSession("ghent");

      const first = yield* harness.call("environment_remove", REMOVE_GHENT, ghent, {
        _tag: "sessionless",
      });
      const state = first.asked?.requestState;
      expect(state).toMatch(/^environment_remove:id-ghent:[0-9a-f-]{36} request=[0-9a-f-]{36}$/);
      const nonce = state!.split(" ")[0]!.split(":")[2]!;
      const message = first.asked?.inputRequests?.["labservant-destructive"];
      expect(message).toMatchObject({
        method: "elicitation/create",
        params: { message: expect.stringContaining(`(request ${nonce.slice(0, 8)})`) },
      });

      // A reply for another operation is no reply to this one: it is asked again with a new nonce.
      const other = yield* harness.call(
        "client_switch",
        { environment: "ghent", client: "Globex", confirm: "labservant.ghent" },
        ghent,
        { _tag: "sessionless", reply: { action: "accept", state: state! } },
      );
      expect(other.asked?.requestState).toMatch(/^client_switch:id-ghent:/);
      expect(other.asked?.requestState).not.toContain(nonce);

      expect(
        yield* harness.call("environment_remove", REMOVE_GHENT, ghent, {
          _tag: "sessionless",
          reply: { action: "accept", state: state! },
        }),
      ).toMatchObject({ failed: false, asked: undefined, result: { job: { target: "id-ghent" } } });

      // The request is answered: the same reply sent again asks again.
      const replayed = yield* harness.call("environment_remove", REMOVE_GHENT, ghent, {
        _tag: "sessionless",
        reply: { action: "accept", state: state! },
      });
      expect(replayed.asked?.requestState).not.toContain(nonce);
      expect((yield* Ref.get(harness.acted)).map((action) => action._tag)).toEqual([
        "environment.remove",
      ]);
    }).pipe(Effect.provide(McpProviderSessions.layer)),
  );
});

describe("labservant MCP server", () => {
  const ProbeToolkit = Toolkit.make(
    Tool.make("probe", { description: "Answers.", success: Schema.Struct({ ok: Schema.Boolean }) }),
  );

  it.effect("lists its tools only at /mcp/labservant, behind T3's MCP auth and browser CORS", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const facade = yield* makeFacade();
        const tokens: Record<string, McpInvocationContext.McpInvocationScope> = {
          threadToken: threadScope("ghent"),
          clientToken: clientScope(),
        };
        const routes = Layer.mergeAll(
          McpHttpServer.layerMcpTransport(
            McpHttpServer.toolkitRegistration(
              ProbeToolkit,
              McpToolAccess.toLayer(ProbeToolkit, {
                probe: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
              }),
            ),
          ),
          LabServantMcp.layer,
        ).pipe(
          Layer.provide(layerHandlerServices(facade.layer)),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) =>
                Effect.succeed(tokens[token] as McpInvocationContext.McpThreadInvocationScope),
            }),
          ),
          Layer.provide(ServerHttp.layerBrowserApiCors),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-labservant-mcp-test-" }),
          ),
          Layer.provide(NodeServices.layer),
        );
        yield* HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const client = yield* HttpClient.HttpClient;
        const rpc = (path: string, token: string, method: string, params: object = {}) =>
          client
            .pipe(HttpClient.mapRequest(HttpClientRequest.bearerToken(token)))
            .post(path, {
              headers: {
                accept: "application/json, text/event-stream",
                "mcp-method": method,
                "mcp-protocol-version": "2026-07-28",
                ...(method === "tools/call"
                  ? { "mcp-name": (params as { name: string }).name }
                  : {}),
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method,
                  params: {
                    ...params,
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {},
                      "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
                    },
                  },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map((body) => (body as { readonly result: Record<string, unknown> }).result),
            );
        const names = (result: Record<string, unknown>) =>
          (result.tools as ReadonlyArray<{ readonly name: string }>).map((tool) => tool.name);

        expect(names(yield* rpc("/mcp", "clientToken", "tools/list"))).toEqual(["probe"]);
        const forClient = names(yield* rpc("/mcp/labservant", "clientToken", "tools/list"));
        expect(forClient.toSorted()).toEqual(Object.keys(LabServantToolkit.tools).toSorted());
        // Import is the CLI's: a thread never lists it.
        const forThread = names(yield* rpc("/mcp/labservant", "threadToken", "tools/list"));
        expect(forThread).toEqual(forClient.filter((name) => name !== "import"));

        expect(
          yield* rpc("/mcp/labservant", "clientToken", "tools/call", {
            name: "environments",
            arguments: {},
          }),
        ).toMatchObject({
          structuredContent: { environments: [{ id: "id-ghent" }, { id: "id-kyoto" }] },
        });
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, McpProviderSessions.layer))),
  );
});
