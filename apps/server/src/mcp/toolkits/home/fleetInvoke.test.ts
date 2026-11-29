import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FleetInvokeInput,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, type HttpClientError, HttpRouter } from "effect/http";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as FleetBroker from "../../../home/FleetBroker.ts";
import * as FleetService from "../../../home/FleetService.ts";
import * as HomeService from "../../../home/HomeService.ts";
import * as WorktreeForks from "../../../home/WorktreeForks.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as HomeHandlers from "./handlers.ts";
import { HomeToolkit } from "./tools.ts";

const hub = EnvironmentId.make("hub");
const homeThread = ThreadId.make("home");
const target = ThreadId.make("target");
const requestId = "request-1";

const clientScope = (
  access: "full-access" | "auto" | "read-only",
  linked: boolean,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: hub,
  requestNamespace: `client:${access}:${linked}`,
  thread: undefined,
  client: { sessionId: "peer", label: "T3 Code · mini PC", access, linked },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const threadScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: hub,
  requestNamespace: "threadToken",
  thread: {
    threadId: homeThread,
    providerSessionId: "threadToken",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const scopes: Record<string, McpInvocationContext.McpInvocationScope> = {
  plainClient: clientScope("full-access", false),
  linkedReadOnly: clientScope("read-only", true),
  linkedAuto: clientScope("auto", true),
  linkedFull: clientScope("full-access", true),
};

const executed: Array<FleetInvokeInput> = [];

const serverLayer = McpHttpServer.layerMcpTransport(
  McpHttpServer.toolkitRegistration(HomeToolkit, HomeHandlers.layer),
).pipe(
  Layer.provide(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
  Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provide(Layer.mock(ServerEnvironment.ServerEnvironment)({})),
  Layer.provide(Layer.mock(WorktreeForks.WorktreeForks)({ enabled: false, bunShim: null })),
  Layer.provide(Layer.mock(FleetBroker.FleetBroker)({})),
  Layer.provide(
    Layer.mock(HomeService.HomeService)({ available: true, isHome: () => Effect.succeed(false) }),
  ),
  Layer.provide(
    Layer.mock(FleetService.FleetService)({
      execute: (input) =>
        Effect.sync(() => {
          executed.push(input);
          return { requestIds: [requestId] };
        }),
    }),
  ),
  Layer.provide(
    Layer.mock(McpSessionRegistry.McpSessionRegistry)({
      resolve: (token) => Effect.succeed(token === "threadToken" ? threadScope : undefined),
    }),
  ),
  Layer.provide(
    Layer.succeed(McpHttpServer.McpClientAuthenticator)({
      authenticate: (request) =>
        Effect.succeed(scopes[request.headers.authorization?.replace("Bearer ", "") ?? ""]),
    }),
  ),
);

type RpcBody = {
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly structuredContent?: unknown;
    readonly isError?: boolean;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
  };
  readonly error?: { readonly code: number; readonly message: string };
};

const withServer = <A, E, R>(body: (rpc: Rpc) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const rpc: Rpc = (token, method, params, limit) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(limit === undefined ? {} : { "t3-mode-limit": limit }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          });
          const json = (yield* response.json) as RpcBody;
          return json;
        });
      return yield* body(rpc);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest));

type Rpc = (
  token: string,
  method: string,
  params: object,
  limit?: string,
) => Effect.Effect<RpcBody, HttpClientError.HttpClientError, HttpClient.HttpClient>;

const listed = (rpc: Rpc, token: string) =>
  rpc(token, "tools/list", {}).pipe(
    Effect.map((body) => body.result?.tools?.map((tool) => tool.name) ?? []),
  );

const invokeAs = (rpc: Rpc, token: string, request: FleetInvokeInput["request"], limit?: string) =>
  rpc(
    token,
    "tools/call",
    {
      name: "t3_fleet_invoke",
      arguments: {
        actor: { environmentId: EnvironmentId.make("mini-pc"), threadId: homeThread },
        request,
      },
    },
    limit,
  ).pipe(Effect.map((body) => body.result));

const refusalCode = (result: RpcBody["result"]) =>
  result?.isError === true ? JSON.parse(result.content?.[0]?.text ?? "{}").code : undefined;

const threadsList = { op: "threads.list", input: {} } as const;
const threadsSend = {
  op: "threads.send",
  input: { threadId: target, message: "Ship it." },
} as const;

it.effect("lists t3_fleet_invoke to a peer link only", () =>
  withServer((rpc) =>
    Effect.gen(function* () {
      expect(yield* listed(rpc, "threadToken")).not.toContain("t3_fleet_invoke");
      expect(yield* listed(rpc, "plainClient")).not.toContain("t3_fleet_invoke");
      expect(yield* listed(rpc, "linkedFull")).toContain("t3_fleet_invoke");
    }),
  ),
);

it.effect("refuses a client that is not a link, and a link without full access", () =>
  withServer((rpc) =>
    Effect.gen(function* () {
      executed.length = 0;
      // Hidden tools are not callable either.
      const plain = yield* rpc("plainClient", "tools/call", {
        name: "t3_fleet_invoke",
        arguments: {
          actor: { environmentId: EnvironmentId.make("mini-pc"), threadId: homeThread },
          request: threadsList,
        },
      });
      expect(plain.error?.message).toContain("not found");
      expect(refusalCode(yield* invokeAs(rpc, "linkedReadOnly", threadsList))).toBe(
        "capability_denied",
      );
      expect(refusalCode(yield* invokeAs(rpc, "linkedAuto", threadsList))).toBe(
        "capability_denied",
      );
      expect(executed).toEqual([]);
    }),
  ),
);

it.effect("runs a full-access link's call through FleetService and returns its result", () =>
  withServer((rpc) =>
    Effect.gen(function* () {
      executed.length = 0;
      const outcome = yield* invokeAs(rpc, "linkedFull", threadsList);
      expect(outcome?.isError).not.toBe(true);
      expect(outcome?.structuredContent).toEqual({ result: { requestIds: [requestId] } });
      expect(executed).toEqual([
        {
          actor: { environmentId: "mini-pc", threadId: homeThread },
          request: threadsList,
        },
      ]);
    }),
  ),
);

it.effect("lets a plan-limited link read but not change anything", () =>
  withServer((rpc) =>
    Effect.gen(function* () {
      executed.length = 0;
      const read = yield* invokeAs(rpc, "linkedFull", threadsList, "full-access/plan");
      expect(read?.isError).not.toBe(true);
      const change = yield* invokeAs(rpc, "linkedFull", threadsSend, "full-access/plan");
      expect(refusalCode(change)).toBe("capability_denied");
      expect(executed.map((input) => input.request.op)).toEqual(["threads.list"]);
      // Without the limit the same change goes through.
      const allowed = yield* invokeAs(rpc, "linkedFull", threadsSend);
      expect(allowed?.isError).not.toBe(true);
      expect(executed.map((input) => input.request.op)).toEqual(["threads.list", "threads.send"]);
    }),
  ),
);

it.effect("keeps forks on their own machine, but answers approvals and questions", () =>
  withServer((rpc) =>
    Effect.gen(function* () {
      executed.length = 0;
      const fork = yield* invokeAs(rpc, "linkedFull", {
        op: "forks.run",
        input: { jobs: [{ command: "echo hi" }] },
      });
      expect(refusalCode(fork)).toBe("capability_denied");
      expect(executed).toEqual([]);

      const approval = {
        op: "requests.respond",
        input: { requestId: "request-1" as never, decision: "accept" },
      } as const;
      const planned = yield* invokeAs(rpc, "linkedFull", approval, "full-access/plan");
      expect(refusalCode(planned)).toBe("capability_denied");
      expect(executed).toEqual([]);

      const approved = yield* invokeAs(rpc, "linkedFull", approval);
      expect(approved?.isError).not.toBe(true);
      const question = yield* invokeAs(rpc, "linkedFull", {
        op: "requests.respond",
        input: { requestId: "request-1" as never, answers: { q1: "yes" } },
      });
      expect(question?.isError).not.toBe(true);
      expect(executed.map((input) => input.request.op)).toEqual([
        "requests.respond",
        "requests.respond",
      ]);
    }),
  ),
);

it.effect("refuses a non-link client that reaches the handler directly", () => {
  const layer = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, scopes.plainClient!),
    Layer.mock(ThreadManagement.ThreadManagementService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(WorktreeForks.WorktreeForks)({ enabled: false, bunShim: null }),
    Layer.mock(FleetBroker.FleetBroker)({}),
    Layer.mock(HomeService.HomeService)({ available: true, isHome: () => Effect.succeed(false) }),
    Layer.mock(FleetService.FleetService)({
      execute: () => Effect.die("must not run"),
    }),
  );
  return Effect.gen(function* () {
    const toolkit = yield* HomeToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(HomeHandlers.layer).pipe(Layer.provide(layer)),
      ),
    );
    const outcome = yield* toolkit
      .handle("t3_fleet_invoke", {
        actor: { environmentId: hub, threadId: homeThread },
        request: threadsList,
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(outcome.at(-1)?.isFailure).toBe(true);
  }).pipe(Effect.provide(layer));
});
