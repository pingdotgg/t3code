import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  BlenderJobId,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type BlenderJob,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as Blender from "../../../blender/Blender.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as BlenderHandlers from "./handlers.ts";
import { BlenderOutputLinks } from "./outputLinks.ts";
import { BlenderToolkit } from "./tools.ts";

const BLENDER_TOOLS = [
  "blender_cancel",
  "blender_edit",
  "blender_inspect",
  "blender_job",
  "blender_run",
];

const inspection: Blender.SceneInspection = {
  objectCount: 1,
  renderEngine: "CYCLES",
  activeCamera: "Camera",
  objects: [{ name: "Shelf", type: "MESH", dimensions: [1, 0.3, 2], selected: true }],
};

const editJob: BlenderJob = {
  id: BlenderJobId.make("job-edit"),
  threadId: ThreadId.make("thread-flat"),
  sequence: 1,
  input: "scenes/shelf.blend",
  outputs: ["preview"],
  createdAt: 0,
  status: "succeeded",
  result: { preview: { bytes: 16, current: true, revision: 2 } },
};

interface McpAnswer {
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string }>;
    readonly structuredContent?: unknown;
    readonly isError?: boolean;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
  };
  readonly error?: { readonly message: string };
}

/** A T3 MCP server with only Blender's tools and tool search, over HTTP as agents reach it. */
const startServer = Effect.fn(function* () {
  const opened = new Set<ThreadId>();
  const scripts: Array<Blender.BlenderScriptInput> = [];
  const scope = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
    environmentId: EnvironmentId.make("environment-blender"),
    requestNamespace: token,
    thread: {
      threadId: ThreadId.make(`thread-${token}`),
      providerSessionId: token,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const settingsContext = yield* Layer.build(ServerSettings.layerTest());
  const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
  const blender = Layer.mock(Blender.Blender)({
    hasOpenedScene: (threadId) => opened.has(threadId),
    sceneOpens: Stream.empty,
    inspect: () => Effect.succeed(inspection),
    runScript: (input) => Effect.sync(() => scripts.push(input)).pipe(Effect.as(editJob)),
    jobDetail: () => Effect.succeed({ job: editJob, log: "made it\n", saved: editJob.input }),
  });
  const serverLayer = McpHttpServer.layerMcpTransport(
    Layer.mergeAll(
      McpHttpServer.toolkitRegistration(BlenderToolkit, BlenderHandlers.layer),
      McpHttpServer.layerToolSearch,
    ),
  ).pipe(
    Layer.provide(Layer.succeedContext(settingsContext)),
    Layer.provide(blender),
    Layer.provide(
      Layer.succeed(BlenderOutputLinks)({
        mint: (ref) => Effect.succeed(`/api/assets/signed/${ref.output}-${ref.revision}`),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          Effect.succeed(
            liveThreadShell(
              threadId,
              threadId === "thread-restricted" ? { runtimeMode: "auto-accept-edits" } : {},
            ),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(McpSessionRegistry.McpSessionRegistry)({
        resolve: (token) => Effect.succeed(scope(token)),
      }),
    ),
  );
  yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
    Layer.build,
  );
  const httpClient = yield* HttpClient.HttpClient;
  const session = (token: string, exposure?: "deferred" | "deferred-proxy") =>
    Effect.gen(function* () {
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const rpc = (method: string, params: object) =>
        httpClient
          .post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          })
          .pipe(
            Effect.flatMap((response) => response.text),
            // tool_search answers over SSE, after its list_changed notification.
            Effect.map((text) =>
              text
                .split("\n")
                .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                .map(
                  (line) => JSON.parse(line.replace(/^data: /u, "")) as McpAnswer & { id?: number },
                )
                .find((message) => message.id === 2),
            ),
          );
      const listed = rpc("tools/list", {}).pipe(
        Effect.map((answer) => (answer?.result?.tools ?? []).map((tool) => tool.name).sort()),
      );
      const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
      const searched = (query: string) =>
        call("tool_search", { query }).pipe(
          Effect.map((answer) =>
            (
              (answer?.result?.structuredContent as { tools?: ReadonlyArray<{ name: string }> })
                ?.tools ?? []
            )
              .map((tool) => tool.name)
              .sort(),
          ),
        );
      return { listed, call, searched };
    });
  return { settings, opened, scripts, session };
});

it.effect("costs agents no context until Blender is on and in use", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { settings, opened, session } = yield* startServer();
      const flat = yield* session("flat");
      const deferring = yield* session("deferring", "deferred");
      const proxying = yield* session("proxying", "deferred-proxy");

      // Off, which is the default: no listing, no search hit and no dispatch anywhere.
      opened.add(ThreadId.make("thread-flat"));
      expect(yield* flat.listed).toEqual([]);
      expect(yield* deferring.searched("blender scene")).toEqual([]);
      expect(yield* proxying.searched("blender scene")).toEqual([]);
      expect(yield* flat.call("blender_inspect", { path: "scenes/shelf.blend" })).toMatchObject({
        error: { message: "Tool 'blender_inspect' not found" },
      });
      expect(
        (yield* proxying.call("tool_call", {
          name: "blender_inspect",
          arguments: { path: "scenes/shelf.blend" },
        }))?.error,
      ).toBeDefined();

      yield* settings.updateSettings({ blender: { enabled: true } });
      // Never in the core lists a deferring session starts with.
      expect(yield* deferring.listed).toEqual(["tool_search"]);
      expect(yield* proxying.listed).toEqual(["tool_call", "tool_search"]);
      expect(yield* deferring.searched("blender")).toEqual(BLENDER_TOOLS);
      expect(yield* deferring.listed).toEqual([...BLENDER_TOOLS, "tool_search"]);
      expect(yield* proxying.searched("blender")).toEqual(BLENDER_TOOLS);
      expect(
        (yield* proxying.call("tool_call", {
          name: "blender_inspect",
          arguments: { path: "scenes/shelf.blend" },
        }))?.result?.structuredContent,
      ).toEqual(inspection);

      // A session that cannot search sees them only once its thread opened a .blend.
      expect(yield* flat.listed).toEqual(BLENDER_TOOLS);
      const unopened = yield* session("unopened");
      expect(yield* unopened.listed).toEqual([]);

      yield* settings.updateSettings({ blender: { enabled: false } });
      expect(yield* flat.listed).toEqual([]);
      expect(yield* deferring.listed).toEqual(["tool_search"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("edits a scene for a full-access thread and answers with the saved file and links", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { settings, scripts, session } = yield* startServer();
      yield* settings.updateSettings({ blender: { enabled: true } });
      const flat = yield* session("restricted", "deferred");
      const refused = yield* flat.call("blender_edit", {
        path: "scenes/shelf.blend",
        code: "import bpy",
      });
      expect(refused?.result?.isError).toBe(true);
      expect(refused?.result?.content?.[0]?.text).toContain("full-access");
      expect(scripts).toEqual([]);

      const allowed = yield* session("owner", "deferred");
      const edited = yield* allowed.call("blender_edit", {
        path: "scenes/shelf.blend",
        code: "import bpy",
      });
      expect(scripts).toMatchObject([
        {
          input: "scenes/shelf.blend",
          code: { inline: "import bpy" },
          saveAs: "scenes/shelf.blend",
          outputs: ["preview"],
        },
      ]);
      expect(edited?.result?.structuredContent).toEqual({
        jobId: "job-edit",
        status: "succeeded",
        input: "scenes/shelf.blend",
        saved: "scenes/shelf.blend",
        log: "made it\n",
        links: { preview: expect.stringMatching(/\/api\/assets\/signed\/preview-2$/u) },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
