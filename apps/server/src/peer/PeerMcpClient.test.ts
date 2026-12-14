import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpServer, Tool, Toolkit } from "effect/ai";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import packageJson from "../../package.json" with { type: "json" };
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const Result = Schema.Struct({ modes: Schema.String });
const toolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Returns this request's mode limits.",
    success: Result,
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
  Tool.make("hold", {
    description: "Holds a tool request open.",
    success: Result,
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
  Tool.make("refuse", {
    description: "Refuses the call.",
    success: Result,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
);

/** A client that probes linked peers with the supplied transport. */
const probeThrough = Effect.fn(function* (
  http: HttpClient.HttpClient,
  serverVersion = "0.0.0-test",
  unreadableVersions: Array<string> = [],
) {
  const box = descriptorOf("environment-box", "Box");
  const context = yield* Layer.build(
    PeerMcpClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          Layer.mock(PeerLinks.PeerLinks)({
            resolve: (environmentId) =>
              Effect.succeed({
                link: {
                  environmentId,
                  label: box.label,
                  urls: ["https://peer.example"],
                  access: "auto",
                  linkedAt: DateTime.makeUnsafe(0),
                  expiresAt: DateTime.makeUnsafe(1),
                  lastReachedAt: null,
                  lastError: null,
                },
                url:
                  environmentId === box.environmentId
                    ? "https://peer.example"
                    : "https://other.example",
                token: "fixture",
                serverVersion,
                capabilities: box.capabilities,
              }),
            recordOutcome: () => Effect.void,
            recordUnreadable: (_id, version) =>
              Effect.sync(() => {
                unreadableVersions.push(version);
              }),
          }),
        ),
      ),
    ),
  );
  return (environmentId = box.environmentId) =>
    Context.get(context, PeerMcpClient.PeerMcpClient).call({
      environmentId,
      tool: "probe",
      arguments: {},
      limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      success: Result,
    });
});

const probeResult = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: { content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }] },
});

it.effect.each([
  {
    name: "initialize 403",
    status: 403,
    body: "",
    code: "orchestration_error",
    executed: "no",
  },
  {
    name: "initialize 503",
    status: 503,
    body: "",
    code: "no_answer",
    executed: "no",
  },
  {
    name: "initialize 500 with a CodeShip error",
    status: 500,
    body: '{"_tag":"EnvironmentHttpInternalServerError","message":"Unavailable"}',
    code: "no_answer",
    executed: "no",
  },
  {
    name: "initialize 500 with a CodeShip error larger than the gateway prefix",
    status: 500,
    body: JSON.stringify({ _tag: "EnvironmentHttpInternalServerError", message: "x".repeat(1500) }),
    code: "no_answer",
    executed: "no",
  },
  {
    name: "same-version multi-event framing",
    sse: true,
    body: 'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\ndata: {truncated\n\n',
    code: "peer_framing_error",
    executed: "unknown",
  },
  {
    name: "unstructured tool failure",
    body: '{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"Internal error"}]}}',
    code: "orchestration_error",
    executed: "unknown",
  },
  {
    name: "JSON-RPC internal error",
    body: '{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"Internal error"}}',
    code: "invalid_request",
    executed: "unknown",
  },
  {
    name: "empty JSON-RPC result",
    body: '{"jsonrpc":"2.0","id":1}',
    code: "peer_envelope_error",
    executed: "unknown",
  },
  {
    name: "same-version result schema",
    body: '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{}"}]}}',
    code: "peer_schema_error",
    executed: "unknown",
  },
  {
    name: "unknown-version result schema",
    body: '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{}"}]}}',
    version: "dev",
    code: "peer_schema_error",
    executed: "unknown",
  },
  {
    name: "cross-version result schema",
    body: '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{}"}]}}',
    version: "0.0.1",
    code: "version_mismatch",
    executed: "unknown",
  },
])("classifies $name at the peer tool call", ({ status, body, sse, version, code, executed }) =>
  Effect.gen(function* () {
    const unreadableVersions: Array<string> = [];
    const methods: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const { method } = JSON.parse(
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
        ) as { method: string };
        methods.push(method);
        const response =
          method === "initialize"
            ? new Response(status === undefined ? "" : body, {
                status: status ?? 200,
                headers: { "mcp-session-id": "s", "content-type": "application/json" },
              })
            : method === "notifications/initialized"
              ? new Response("", { status: 202 })
              : new Response(body, {
                  headers: { "content-type": sse ? "text/event-stream" : "application/json" },
                });
        return HttpClientResponse.fromWeb(request, response);
      }),
    );
    const call = yield* probeThrough(http, version ?? packageJson.version, unreadableVersions);
    const failure = yield* Effect.flip(call());
    expect(failure).toMatchObject({ code, executed });
    if (status === 403) expect(failure).toBe(PeerMcpClient.linkedEnvironmentsOffThere);
    expect(PeerMcpClient.isPeerRefused(failure)).toBe(false);
    expect(failure.message).not.toContain("Update both environments");
    if (code === "version_mismatch") {
      expect(failure.message).toContain("Update T3.CodeShip on Box");
    }
    if (code === "peer_schema_error") {
      expect(failure).toMatchObject({ tool: "probe", schemaPath: "$.modes" });
    }
    expect(unreadableVersions).toEqual(code === "version_mismatch" ? [version] : []);
    expect(methods.includes("tools/call")).toBe(executed === "unknown");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { peerCode: "introduced_on_newer_peer", code: "orchestration_error" },
  { peerCode: "version_mismatch", code: "version_mismatch" },
])("preserves the peer's $peerCode refusal on the same local version", ({ peerCode, code }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const recorded: Array<string> = [];
      const message = "A linked dependency refused this tool.";
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const { method } = JSON.parse(
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
          ) as { method: string };
          const response =
            method === "initialize"
              ? new Response("", { headers: { "mcp-session-id": "s" } })
              : method === "notifications/initialized"
                ? new Response(null, { status: 202 })
                : new Response(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 1,
                      result: {
                        isError: true,
                        content: [
                          {
                            type: "text",
                            text: JSON.stringify({
                              code: peerCode,
                              message,
                              executed: "no",
                            }),
                          },
                        ],
                      },
                    }),
                  );
          return HttpClientResponse.fromWeb(request, response);
        }),
      );
      const probe = yield* probeThrough(http, packageJson.version, recorded);
      const failure = yield* Effect.flip(probe());
      expect(failure).toMatchObject({ code, message });
      if (code === "version_mismatch") expect(failure.executed).toBe("no");
      expect(recorded).toEqual([]);
    }),
  ),
);

const refusal = new OrchestratorMcpFailure({
  code: "repo_capacity_full",
  message: "This machine holds 2 of 2 implementation seats.",
  gateFailure: "machine_full",
});

const senderToolkit = Toolkit.make(
  Tool.make("sender", {
    description: "Returns the thread this request is made for.",
    success: Schema.Struct({ senderThread: Schema.NullOr(OrchestrationV2LinkedSender) }),
    failure: OrchestratorMcpFailure,
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagement.ThreadManagementService,
    ],
  }),
);

it.effect("tells the peer which thread a call is made for", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(senderToolkit, {
        sender: McpToolAccess.reads(() =>
          McpInvocationContext.McpInvocationContext.pipe(
            Effect.map((scope) => ({ senderThread: scope.client?.senderThread ?? null })),
          ),
        ),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(senderToolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      // A thread id may hold any character; it arrives as sent.
      const sender = {
        environmentId: EnvironmentId.make("environment-a"),
        threadId: ThreadId.make("import:claude/orc lead"),
        title: "orc lead / opus → fable",
      };
      const call = (input: { readonly sender?: typeof sender }) =>
        client.call({
          environmentId: box.environmentId,
          tool: "sender",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          ...input,
          success: Schema.Struct({ senderThread: Schema.NullOr(OrchestrationV2LinkedSender) }),
        });
      expect(yield* call({ sender })).toEqual({ senderThread: sender });
      expect(yield* call({})).toEqual({ senderThread: null });
      // A long title is cut to whole characters rather than breaking the call.
      const long = yield* call({ sender: { ...sender, title: "🧵".repeat(5000) } });
      expect(long.senderThread?.title).toBe("🧵".repeat(200));
      // A title holding an unpaired surrogate still lets the call through.
      const broken = yield* call({ sender: { ...sender, title: "Review \ud800" } });
      expect(broken.senderThread?.title).toBe("Review \ufffd");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("times out a peer that accepts a request and records the transport failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const received = yield* Deferred.make<void>();
      const handlers = McpToolAccess.toLayer(toolkit, {
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "probe" })),
        hold: McpToolAccess.reads(() =>
          Deferred.succeed(received, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const held = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "hold",
          arguments: {},
          limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
          success: Result,
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(received);
      yield* TestClock.adjust(74_999);
      expect(held.pollUnsafe()).toBeUndefined();

      const failure = yield* Fiber.join(held).pipe(Effect.timeoutOption(2), Effect.forkScoped);
      yield* TestClock.adjust(2);
      expect(yield* Fiber.join(failure)).toMatchObject(
        Option.some({
          code: "no_answer",
          message: "The linked environment stopped answering.",
        }),
      );
      expect(Option.getOrThrow(yield* links.get(box.environmentId)).lastError).toBe(
        "The linked environment stopped answering.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "reuses an initialized session before its first call finishes (cancelled: %s)",
  (cancelFirst) =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const modes = McpInvocationContext.McpInvocationContext.pipe(
          Effect.map((scope) => {
            const ceiling = McpInvocationContext.clientModeCeiling(scope.client);
            return { modes: `${ceiling.runtimeMode}/${ceiling.interactionMode}` };
          }),
        );
        const handlers = McpToolAccess.toLayer(toolkit, {
          probe: McpToolAccess.reads(() => modes),
          refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
          hold: McpToolAccess.reads(() =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(modes),
            ),
          ),
        });
        const box = descriptorOf("environment-box", "Box");
        const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const client = Context.get(context, PeerMcpClient.PeerMcpClient);
        yield* linkTo(links, b);
        const held = yield* client
          .call({
            environmentId: box.environmentId,
            tool: "hold",
            arguments: {},
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            success: Result,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        if (cancelFirst) yield* Fiber.interrupt(held);
        const before = (yield* Ref.get(b.bearers)).length;
        expect(
          yield* client.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: { runtimeMode: "approval-required", interactionMode: "plan" },
            success: Result,
          }),
        ).toEqual({ modes: "approval-required/plan" });
        // One tool POST; no second initialize or initialized notification.
        expect((yield* Ref.get(b.bearers)).length - before).toBe(1);
        yield* Deferred.succeed(release, undefined);
        if (!cancelFirst) expect(yield* Fiber.join(held)).toEqual({ modes: "auto/default" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells a peer without a tool, such as an older version, from a failed call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "probe" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "hold" })),
        refuse: McpToolAccess.reads(() => Effect.die("unused")),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const request = (tool: string) => ({
        environmentId: box.environmentId,
        tool,
        arguments: {},
        limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
        success: Result,
      });
      expect(yield* client.callIfAvailable(request("t3_from_a_newer_version"))).toEqual(
        Option.none(),
      );
      expect(yield* client.callIfAvailable(request("probe"))).toEqual(
        Option.some({ modes: "probe" }),
      );
      // The link still counts as answering.
      expect(
        (yield* links.list).find((link) => link.environmentId === box.environmentId)?.lastError,
      ).toBeNull();
      const missing = yield* Effect.flip(client.call(request("t3_from_a_newer_version")));
      expect(missing.code).toBe("invalid_request");
      yield* links.unlink(box.environmentId);
      const unlinked = yield* Effect.flip(
        client.callIfAvailable(request("orchestrator_capabilities")),
      );
      expect(unlinked.code).toBe("capability_denied");
      expect((yield* Effect.flip(client.call(request("probe")))).code).toBe("invalid_request");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// The link keeps the message, so Settings → Linked environments shows which machine to update.
it.effect.each([
  {
    name: "an older peer",
    serverVersion: "0.0.1",
    message: `Box runs T3.CodeShip 0.0.1, older than ${packageJson.version} here, so this version cannot read its answer. Update T3.CodeShip on Box.`,
  },
  {
    name: "a newer peer",
    serverVersion: "999.0.0",
    message: `Box runs T3.CodeShip 999.0.0, newer than ${packageJson.version} here, so this version cannot read its answer. Update T3.CodeShip here.`,
  },
])(
  "an answer this version cannot read from $name names the side to update",
  ({ serverVersion, message }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handlers = McpToolAccess.toLayer(toolkit, {
          probe: McpToolAccess.reads(() => Effect.succeed({ modes: "probe" })),
          hold: McpToolAccess.reads(() => Effect.succeed({ modes: "hold" })),
          refuse: McpToolAccess.reads(() => Effect.die("unused")),
        });
        const box = { ...descriptorOf("environment-box", "Box"), serverVersion };
        const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
        const context = yield* Layer.build(
          layerLinkingEnvironment(descriptorOf("environment-a", "A")),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const client = Context.get(context, PeerMcpClient.PeerMcpClient);
        yield* linkTo(links, b);
        const failure = yield* Effect.flip(
          client.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
            success: Schema.Struct({ modes: Schema.Number }),
          }),
        );
        const listed = Effect.map(links.list, (all) => {
          const link = all.find((each) => each.environmentId === box.environmentId);
          return { lastError: link?.lastError, versionWarning: link?.versionWarning };
        });
        expect(failure).toMatchObject({ code: "version_mismatch", message });
        expect(yield* listed).toEqual({ lastError: message, versionWarning: message });
        // An answer it can read clears the last error, not the warning about that version.
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
          success: Result,
        });
        expect(yield* listed).toEqual({ lastError: null, versionWarning: message });
        expect(
          yield* client.recordResultSchemaFailure(box.environmentId, "probe", "$.modes"),
        ).toMatchObject({
          failure: { code: "version_mismatch", message },
          peerVersionMatches: false,
        });
        expect(yield* listed).toEqual({ lastError: message, versionWarning: message });
        // Once it is seen on another version, by a call or by the list, an outage does not bring the warning back.
        const goesQuiet = Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
        yield* Ref.set(b.descriptor, { ...box, serverVersion: "0.0.3" });
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
          success: Result,
        });
        yield* goesQuiet;
        expect((yield* listed).versionWarning).toBeUndefined();
        yield* Ref.set(b.descriptor, { ...box, serverVersion: "0.0.3" });
        yield* Effect.flip(
          client.call({
            environmentId: box.environmentId,
            tool: "probe",
            arguments: {},
            limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
            success: Schema.Struct({ modes: Schema.Number }),
          }),
        );
        yield* Ref.set(b.descriptor, { ...box, serverVersion: "0.0.4" });
        expect((yield* listed).versionWarning).toBeUndefined();
        yield* goesQuiet;
        expect((yield* listed).versionWarning).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses arguments the peer's version does not take, listing its tools once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // As an older version has it: no `providerAccounts`, and a workspace without `startFromOrigin`.
      const older = Toolkit.make(
        Tool.make("configure", {
          description: "Returns the arguments it decoded.",
          parameters: Schema.Struct({
            snooze: Schema.optionalKey(Schema.Boolean),
            workspace: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
          }),
          success: Result,
          failure: OrchestratorMcpFailure,
          dependencies: [
            McpInvocationContext.McpInvocationContext,
            ThreadManagement.ThreadManagementService,
          ],
        }),
      );
      const handlers = McpToolAccess.toLayer(older, {
        configure: McpToolAccess.reads((input) => Effect.succeed({ modes: JSON.stringify(input) })),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(older, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const configure = (
        args: Record<string, unknown>,
        ignorableArguments: ReadonlyArray<string> = [],
      ) =>
        client.call({
          environmentId: box.environmentId,
          tool: "configure",
          arguments: args,
          ignorableArguments,
          limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
          success: Result,
        });
      expect(yield* configure({ snooze: true, workspace: { type: "root" } })).toEqual({
        modes: '{"snooze":true,"workspace":{"type":"root"}}',
      });
      // Its tools are listed once: a later call is the one tool request.
      const before = (yield* Ref.get(b.bearers)).length;
      yield* configure({ snooze: false });
      expect((yield* Ref.get(b.bearers)).length - before).toBe(1);
      const refused = yield* Effect.flip(
        configure({
          snooze: true,
          providerAccounts: { claude: { autoCompactWindow: "200000" } },
          workspace: { type: "worktree", startFromOrigin: false },
        }),
      );
      expect(refused).toMatchObject({
        code: "invalid_request",
        message:
          "Box runs T3.CodeShip 0.0.0-test, whose configure does not take providerAccounts, workspace.startFromOrigin. Update T3.CodeShip on Box to use them, or leave them out.",
      });
      expect(yield* configure({ snooze: true, includePrompt: true }, ["includePrompt"])).toEqual({
        modes: '{"snooze":true}',
      });
      // Only a whole top-level argument can be left out, so a nested one still refuses.
      const nestedIgnorable = yield* Effect.flip(
        configure({ workspace: { type: "root", startFromOrigin: true } }, [
          "workspace.startFromOrigin",
        ]),
      );
      expect(nestedIgnorable).toMatchObject({
        code: "invalid_request",
        message:
          "Box runs T3.CodeShip 0.0.0-test, whose configure does not take workspace.startFromOrigin. Update T3.CodeShip on Box to use it, or leave it out.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses an answer larger than the call takes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const large = "x".repeat(10_000);
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: large })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "hold" })),
        refuse: McpToolAccess.reads(() => Effect.die("unused")),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      const request = (maxResultBytes: number) => ({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
        success: Result,
        maxResultBytes,
      });
      expect(yield* client.callIfAvailable(request(20_000))).toEqual(Option.some({ modes: large }));
      // Over the result's limit, though the whole answer still fits the read.
      const overResult = yield* Effect.flip(client.callIfAvailable(request(9_000)));
      // So far over that the answer is not read whole.
      const overAnswer = yield* Effect.flip(client.callIfAvailable(request(1_000)));
      for (const [error, maxResultBytes] of [
        [overResult, 9_000],
        [overAnswer, 1_000],
      ] as const) {
        expect(error.message).toBe(
          `The linked environment's answer is larger than the ${maxResultBytes} bytes this call takes.`,
        );
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A tools/call answer held after its start; `signal` is its request's, to see it aborted. */
interface StalledCall {
  readonly received: Deferred.Deferred<void>;
  signal: AbortSignal | undefined;
}

/**
 * A peer whose `probe` takes `properties`. It keeps sessions in memory, as the real one does, so
 * `restart` forgets them.
 */
const fakePeerClient = Effect.fn("fakePeerClient")(function* (properties: Record<string, unknown>) {
  let schema: unknown = { type: "object", properties };
  let live = new Set<string>();
  let started = 0;
  let listError: string | undefined;
  let dropCall = false;
  let callStatus: number | undefined;
  let heldList:
    | { readonly received: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
    | undefined;
  let stalledCall: StalledCall | undefined;
  const requests: Array<string> = [];
  const ran: Array<unknown> = [];
  const http = HttpClient.make((request, _url, signal) =>
    Effect.gen(function* () {
      const body = JSON.parse(
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
      ) as { readonly method: string; readonly params?: { readonly arguments?: unknown } };
      const sessionId = request.headers["mcp-session-id"];
      requests.push(`${request.method === "DELETE" ? "DELETE" : body.method} ${sessionId ?? "-"}`);
      const answer = (status: number, json?: unknown, headers: Record<string, string> = {}) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(json === undefined ? "" : JSON.stringify(json), { status, headers }),
        );
      if (body.method === "initialize") {
        started += 1;
        live.add(`session-${started}`);
        return answer(200, undefined, { "mcp-session-id": `session-${started}` });
      }
      if (sessionId === undefined || !live.has(sessionId)) return answer(404);
      if (request.method === "DELETE") {
        live.delete(sessionId);
        return answer(200);
      }
      if (body.method === "notifications/initialized") return answer(202);
      if (body.method === "tools/list") {
        if (listError !== undefined) {
          return answer(200, {
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32603, message: listError },
          });
        }
        const tools = [{ name: "probe", inputSchema: schema }];
        const held = heldList;
        heldList = undefined;
        if (held !== undefined) {
          yield* Deferred.succeed(held.received, undefined);
          yield* Deferred.await(held.release);
        }
        return answer(200, { jsonrpc: "2.0", id: 1, result: { tools } });
      }
      ran.push(body.params?.arguments);
      if (callStatus !== undefined) {
        const status = callStatus;
        callStatus = undefined;
        return answer(status);
      }
      if (dropCall) {
        dropCall = false;
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new TypeError("fetch failed"),
          }),
        });
      }
      const stall = stalledCall;
      stalledCall = undefined;
      if (stall !== undefined) {
        stall.signal = signal;
        yield* Deferred.succeed(stall.received, undefined);
        // The status and the start of the answer arrive, then nothing more.
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            new ReadableStream({
              start: (controller) =>
                controller.enqueue(new TextEncoder().encode('{"result":{"content":[')),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return answer(200, {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: '{"modes":"ran"}' }] },
      });
    }),
  );
  const box = descriptorOf("environment-box", "Box");
  const context = yield* Layer.build(
    PeerMcpClient.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, http),
          Layer.mock(PeerLinks.PeerLinks)({
            resolve: () =>
              Effect.succeed({
                link: {
                  environmentId: box.environmentId,
                  label: box.label,
                  urls: ["https://peer.example"],
                  access: "auto",
                  linkedAt: DateTime.makeUnsafe(0),
                  expiresAt: DateTime.makeUnsafe(1),
                  lastReachedAt: null,
                  lastError: null,
                },
                url: "https://peer.example",
                token: "fixture",
                serverVersion: "0.0.0-test",
                capabilities: box.capabilities,
              }),
            recordOutcome: () => Effect.void,
            recordUnreadable: () => Effect.void,
          }),
        ),
      ),
    ),
  );
  const client = Context.get(context, PeerMcpClient.PeerMcpClient);
  return {
    requests,
    ran,
    call: (args: Record<string, unknown>) =>
      client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: args,
        limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
        success: Result,
      }),
    restart: (next: Record<string, unknown>) => {
      schema = { type: "object", properties: next };
      live = new Set();
    },
    failList: (message: string) => {
      listError = message;
    },
    /** The next call runs there, and its answer never arrives. */
    dropNextCall: () => {
      dropCall = true;
    },
    /** The next call runs there, and what answers it is only this HTTP status. */
    answerNextCallWith: (status: number) => {
      callStatus = status;
    },
    /** Holds the next tools/list answer, as listed when it arrived, until `release`. */
    holdNextList: Effect.gen(function* () {
      const held = {
        received: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      heldList = held;
      return held;
    }),
    /** Stalls the next tools/call answer after its status and part of its body. */
    stallNextCall: Effect.gen(function* () {
      const stall: StalledCall = { received: yield* Deferred.make<void>(), signal: undefined };
      stalledCall = stall;
      return stall;
    }),
  };
});

it.effect("times out a peer that stops partway through its answer and aborts the request", () =>
  Effect.gen(function* () {
    const peer = yield* fakePeerClient({});
    const stall = yield* peer.stallNextCall;
    const call = yield* peer.call({}).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(stall.received);
    yield* TestClock.adjust(74_999);
    expect(call.pollUnsafe()).toBeUndefined();

    const failure = yield* Fiber.join(call).pipe(Effect.timeoutOption(2), Effect.forkChild);
    yield* TestClock.adjust(2);
    expect(yield* Fiber.join(failure)).toMatchObject(
      Option.some({
        code: "no_answer",
        message: "The linked environment stopped answering.",
      }),
    );
    expect(stall.signal?.aborted).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect(
  "ends a peer session on each machine even when their original IDs match and one restarts",
  () =>
    Effect.gen(function* () {
      const closed: string[] = [];
      let restarted = false;
      const http = HttpClient.make((request, url) =>
        Effect.sync(() => {
          const session = request.headers["mcp-session-id"];
          const respond = (response: Response) => HttpClientResponse.fromWeb(request, response);
          if (request.method === "DELETE") {
            closed.push(`${url.hostname} ${session}`);
            return respond(new Response(null, { status: 204 }));
          }
          if (!session)
            return respond(
              new Response("", { headers: { "mcp-session-id": restarted ? "new" : "same" } }),
            );
          if (restarted && session === "same") return respond(new Response("", { status: 404 }));
          return respond(new Response(probeResult));
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const probe = yield* probeThrough(http);
          yield* probe();
          yield* probe(EnvironmentId.make("other"));
          restarted = true;
          yield* probe();
        }),
      );
      expect(closed.sort()).toEqual(["other.example same", "peer.example new"]);
    }),
);

it.effect("closes a session even when the handshake response stalls after its headers", () =>
  Effect.gen(function* () {
    const closed: string[] = [];
    const reading = yield* Deferred.make<void>();
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.method === "DELETE") {
          closed.push(request.headers["mcp-session-id"] ?? "missing");
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        }
        yield* Deferred.succeed(reading, undefined);
        return HttpClientResponse.fromWeb(
          request,
          new Response(new ReadableStream<Uint8Array>(), {
            headers: { "mcp-session-id": "partial" },
          }),
        );
      }),
    );
    const task = yield* Effect.scoped(
      Effect.gen(function* () {
        const probe = yield* probeThrough(http);
        return yield* Effect.flip(probe());
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(reading);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(task)).toMatchObject({ code: "no_answer", executed: "no" });
    expect(closed).toEqual(["partial"]);
  }),
);

it.effect("bounds peer session cleanup after a failed handshake without changing the refusal", () =>
  Effect.gen(function* () {
    const closing = yield* Deferred.make<string>();
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const id = request.headers["mcp-session-id"];
        if (request.method === "DELETE") {
          yield* Deferred.succeed(closing, id ?? "missing");
          return yield* Effect.never;
        }
        return HttpClientResponse.fromWeb(
          request,
          id === undefined
            ? new Response("", { headers: { "mcp-session-id": "unfinished" } })
            : new Response("", { status: 503 }),
        );
      }),
    );
    const task = yield* Effect.scoped(
      Effect.gen(function* () {
        const probe = yield* probeThrough(http);
        return yield* Effect.flip(probe());
      }),
    ).pipe(Effect.forkChild);
    expect(yield* Deferred.await(closing)).toBe("unfinished");
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(task)).toMatchObject({ code: "no_answer", executed: "no" });
  }),
);

it.effect("reuses a peer session until the client closes it once on scope exit", () =>
  Effect.gen(function* () {
    const requests = yield* Effect.scoped(
      Effect.gen(function* () {
        const peer = yield* fakePeerClient({ value: {} });
        yield* peer.call({ value: 1 });
        yield* peer.call({ value: 2 });
        expect(peer.requests.filter((method) => method.startsWith("DELETE"))).toEqual([]);
        return peer.requests;
      }),
    );
    expect(requests).toEqual([
      "initialize -",
      "notifications/initialized session-1",
      "tools/list session-1",
      "tools/call session-1",
      "tools/call session-1",
      "DELETE session-1",
    ]);
  }),
);

it.effect("renews a session the peer lost once, checks the call again in it, and reuses it", () =>
  Effect.gen(function* () {
    const peer = yield* fakePeerClient({ newSetting: { type: "boolean" } });
    expect(yield* peer.call({ newSetting: true })).toEqual({ modes: "ran" });
    expect(yield* peer.call({})).toEqual({ modes: "ran" });
    peer.restart({});
    expect(yield* Effect.flip(peer.call({ newSetting: true }))).toMatchObject({
      code: "invalid_request",
      message:
        "Box runs T3.CodeShip 0.0.0-test, whose probe does not take newSetting. Update T3.CodeShip on Box to use it, or leave it out.",
    });
    expect(yield* peer.call({})).toEqual({ modes: "ran" });
    expect(peer.ran).toEqual([{ newSetting: true }, {}, {}]);
    expect(peer.requests).toEqual([
      "initialize -",
      "notifications/initialized session-1",
      "tools/list session-1",
      "tools/call session-1",
      "tools/call session-1",
      "tools/call session-1",
      "initialize -",
      "notifications/initialized session-2",
      "tools/list session-2",
      "tools/call session-2",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("a call whose answer never arrives fails as no answer, not as a refusal", () =>
  Effect.gen(function* () {
    const peer = yield* fakePeerClient({});
    peer.dropNextCall();
    expect(yield* Effect.flip(peer.call({}))).toMatchObject({
      code: "no_answer",
      message: "The linked environment stopped answering.",
    });
    expect(peer.ran).toEqual([{}]);
  }).pipe(Effect.scoped),
);

it.effect(
  "a call a gateway answers with a server error fails as no answer, since it may have run",
  () =>
    Effect.gen(function* () {
      const peer = yield* fakePeerClient({});
      peer.answerNextCallWith(502);
      expect(yield* Effect.flip(peer.call({}))).toMatchObject({
        code: "no_answer",
        message:
          "The linked environment's address answered HTTP 502, so whether it acted is unknown.",
      });
      expect(peer.ran).toEqual([{}]);
      // A refusal by status alone is still the machine's answer.
      peer.answerNextCallWith(429);
      expect(yield* Effect.flip(peer.call({}))).toMatchObject({ code: "orchestration_error" });
    }).pipe(Effect.scoped),
);

it.effect("a call to a linked environment no address answers as fails as unreachable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "probe" })),
        hold: McpToolAccess.reads(() => Effect.never),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      // Its address now answers as another environment, so the link's token is not sent there.
      yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
      const failure = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
          success: Result,
        })
        .pipe(Effect.flip);
      expect(failure.code).toBe("unreachable");
      expect(failure.message).toContain("Box did not answer");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a peer whose tool list errors fails the call with its error, not as unreadable", () =>
  Effect.gen(function* () {
    const peer = yield* fakePeerClient({});
    peer.failList("Internal error");
    expect(yield* Effect.flip(peer.call({ newSetting: true }))).toMatchObject({
      code: "orchestration_error",
      message: "Internal error",
    });
  }).pipe(Effect.scoped),
);

it.effect("refuses only on a list from the session still in use", () =>
  Effect.gen(function* () {
    const peer = yield* fakePeerClient({});
    const held = yield* peer.holdNextList;
    const first = yield* peer.call({ newSetting: true }).pipe(Effect.forkChild);
    yield* Deferred.await(held.received);
    peer.restart({ newSetting: { type: "boolean" } });
    expect(yield* peer.call({ newSetting: true })).toEqual({ modes: "ran" });
    yield* Deferred.succeed(held.release, undefined);
    expect(yield* Fiber.join(first)).toEqual({ modes: "ran" });
    expect(peer.ran).toEqual([{ newSetting: true }, { newSetting: true }]);
    expect(peer.requests).toEqual([
      "initialize -",
      "notifications/initialized session-1",
      "tools/list session-1",
      "tools/list session-1",
      "initialize -",
      "notifications/initialized session-2",
      "tools/list session-2",
      "tools/call session-2",
      "tools/call session-2",
    ]);
  }),
);

it.effect("keeps the expiry the peer answers with, so a used link outlives its first 30 days", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      const linked = yield* linkTo(links, b);
      const day = 24 * 60 * 60 * 1000;
      const call = client.call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: Result,
      });
      const storedExpiry = links
        .get(box.environmentId)
        .pipe(
          Effect.map((link) => (Option.isSome(link) ? link.value.expiresAt.epochMilliseconds : 0)),
        );
      const expiryThere = b.linkedSessions.pipe(
        Effect.map((sessions) => sessions[0]?.expiresAt.epochMilliseconds),
      );
      const linkedAt = linked.linkedAt.epochMilliseconds;
      expect(yield* storedExpiry).toBe(linkedAt + 30 * day);

      yield* TestClock.adjust("20 days");
      yield* call;
      expect(yield* expiryThere).toBe(linkedAt + 50 * day);
      expect(yield* storedExpiry).toBe(linkedAt + 50 * day);

      yield* TestClock.adjust("20 days");
      expect(yield* call).toEqual({ modes: "" });
      expect(yield* storedExpiry).toBe(linkedAt + 70 * day);

      // Idle for the whole window, the link expires on both sides.
      yield* TestClock.adjust("30 days");
      expect((yield* call.pipe(Effect.flip)).code).toBe("capability_denied");
      expect((yield* links.list)[0]?.status).toBe("expired");
      expect(yield* b.linkedSessions).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
it.effect("renews a missing peer session once and reuses its replacement", () =>
  Effect.gen(function* () {
    const sessionHeaders: Array<string | undefined> = [];
    const statuses = [200, 202, 404, 200, 202, 200, 200, 200];
    const outcomes: Array<string | null> = [];
    const expiries: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const index = sessionHeaders.length;
        if (request.method === "DELETE") {
          expect(request.headers["mcp-session-id"]).toBe("renewed");
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        }
        sessionHeaders.push(request.headers["mcp-session-id"]);
        const status = statuses[index];
        if (status === undefined) throw new Error("Unexpected retry");
        return HttpClientResponse.fromWeb(
          request,
          new Response(
            index === 7
              ? "{}"
              : index >= 5
                ? JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    result: {
                      content: [{ type: "text", text: '{"modes":"approval-required/plan"}' }],
                    },
                  })
                : "",
            {
              status,
              headers:
                index === 0
                  ? {
                      "mcp-session-id": "old",
                      [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: "1970-01-02T00:00:00.000Z",
                    }
                  : index === 3
                    ? { "mcp-session-id": "renewed" }
                    : {},
            },
          ),
        );
      }),
    );
    const box = descriptorOf("environment-box", "Box");
    const context = yield* Layer.build(
      PeerMcpClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, http),
            Layer.mock(PeerLinks.PeerLinks)({
              resolve: () =>
                Effect.succeed({
                  link: {
                    environmentId: box.environmentId,
                    label: box.label,
                    urls: ["https://peer.example"],
                    access: "auto",
                    linkedAt: DateTime.makeUnsafe(0),
                    expiresAt: DateTime.makeUnsafe(1),
                    lastReachedAt: null,
                    lastError: null,
                  },
                  url: "https://peer.example",
                  token: "fixture",
                  serverVersion: "0.0.0-test",
                  capabilities: box.capabilities,
                }),
              recordOutcome: (_, outcome) => Effect.sync(() => outcomes.push(outcome.error)),
              recordExpiry: (_, expiresAt) =>
                Effect.sync(() => expiries.push(DateTime.formatIso(expiresAt))),
            }),
          ),
        ),
      ),
    );
    const client = Context.get(context, PeerMcpClient.PeerMcpClient);
    for (let call = 0; call < 2; call++) {
      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "plan" },
          success: Result,
        }),
      ).toEqual({ modes: "approval-required/plan" });
    }
    // An answer with neither a result nor an error is the link's problem, not the call's.
    const empty = yield* client
      .call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: { runtimeMode: "approval-required", interactionMode: "plan" },
        success: Result,
      })
      .pipe(Effect.flip);
    expect(outcomes).toEqual([null, null, empty.message]);
    // Only the handshake answered with an expiry, and it is kept.
    expect(expiries).toEqual(["1970-01-02T00:00:00.000Z"]);
    expect(sessionHeaders).toEqual([
      undefined,
      "old",
      "old",
      undefined,
      "renewed",
      "renewed",
      "renewed",
      "renewed",
    ]);
  }),
);

it.effect("bounds the session handshake, not a tool call that waits longer", () =>
  Effect.gen(function* () {
    const arrived = yield* Queue.unbounded<number>();
    const answer = yield* Deferred.make<void>();
    let requests = 0;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const index = requests++;
        yield* Queue.offer(arrived, index);
        // The first initialize, then the next initialized notification, never answer;
        // the third session's tool call answers late.
        if (index === 0 || index === 2) return yield* Effect.never;
        if (index === 5) yield* Deferred.await(answer);
        return HttpClientResponse.fromWeb(
          request,
          new Response(index === 5 ? probeResult : "", {
            status: index === 4 ? 202 : 200,
            headers: { "mcp-session-id": "session" },
          }),
        );
      }),
    );
    const probe = yield* probeThrough(http);

    for (const requestsBeforeStall of [1, 2]) {
      const stalled = yield* probe().pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.takeN(arrived, requestsBeforeStall);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Fiber.join(stalled)).toMatchObject({
        code: "no_answer",
        executed: "no",
        message: expect.stringContaining("MCP handshake"),
      });
    }

    const waiting = yield* Effect.forkScoped(probe());
    yield* Queue.takeN(arrived, 3);
    yield* TestClock.adjust(Duration.minutes(1));
    yield* Deferred.succeed(answer, undefined);
    expect(yield* Fiber.join(waiting)).toEqual({ modes: "approval-required/plan" });
  }),
);

it.effect("keeps a link healthy when the peer refuses a call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        hold: McpToolAccess.reads(() => Effect.succeed({ modes: "" })),
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
      });
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(box, McpHttpServer.toolkitRegistration(toolkit, handlers));
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);
      yield* links.recordOutcome(box.environmentId, { error: "earlier outage" });
      const refused = yield* client
        .call({
          environmentId: box.environmentId,
          tool: "refuse",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: Result,
        })
        .pipe(Effect.flip);
      // The agent hears the peer's own refusal; the link answered, so it is not failing.
      expect(refused).toMatchObject({
        code: refusal.code,
        message: refusal.message,
        gateFailure: refusal.gateFailure,
      });
      expect(PeerMcpClient.isPeerRefused(refused)).toBe(true);
      const link = yield* links.get(box.environmentId);
      expect(link._tag === "Some" ? link.value.lastError : "missing").toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "reads the response from an SSE stream with interleaved notifications on tools/list and tools/call",
  () =>
    Effect.gen(function* () {
      const notice = JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
      });
      const serverPing = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
      });
      const sse = (...events: ReadonlyArray<string>) => `${events.join("\r\n\r\n")}\r\n\r\n`;
      const unreadableCalls: Array<string> = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const body = JSON.parse(
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
          ) as { readonly id?: number; readonly method: string };
          if (body.method === "initialize") {
            return HttpClientResponse.fromWeb(
              request,
              new Response("", { status: 200, headers: { "mcp-session-id": "session-sse" } }),
            );
          }
          if (body.method === "notifications/initialized") {
            return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
          }
          if (body.method === "tools/list") {
            const listAnswer = JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  {
                    name: "probe",
                    inputSchema: { type: "object", properties: { check: { type: "boolean" } } },
                  },
                ],
              },
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                sse(
                  ": keep-alive",
                  `event: message\r\ndata: ${notice}`,
                  `event: message\r\ndata: ${listAnswer}`,
                  `event: message\r\ndata: ${notice}`,
                ),
                { status: 200, headers: { "content-type": "Text/Event-Stream; charset=utf-8" } },
              ),
            );
          }
          const callAnswer = JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: '{"modes":"sse-ok"}' }] },
          });
          const splitAt = callAnswer.indexOf(',"result":') + 1;
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              sse(
                ": keep-alive",
                `event: message\r\ndata: ${notice}`,
                `event: message\r\ndata: ${serverPing}`,
                `event: message\r\ndata: ${callAnswer.slice(0, splitAt)}\r\ndata: ${callAnswer.slice(splitAt)}`,
                `event: message\r\ndata: ${notice}`,
              ),
              { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
            ),
          );
        }),
      );
      const box = descriptorOf("environment-box", "Box");
      const context = yield* Layer.build(
        PeerMcpClient.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.mock(PeerLinks.PeerLinks)({
                resolve: () =>
                  Effect.succeed({
                    link: {
                      environmentId: box.environmentId,
                      label: box.label,
                      urls: ["https://peer.example"],
                      access: "auto",
                      linkedAt: DateTime.makeUnsafe(0),
                      expiresAt: DateTime.makeUnsafe(1),
                      lastReachedAt: null,
                      lastError: null,
                    },
                    url: "https://peer.example",
                    token: "fixture",
                    serverVersion: "0.0.0-test",
                    capabilities: box.capabilities,
                  }),
                recordOutcome: () => Effect.void,
                recordUnreadable: (_id, version) =>
                  Effect.sync(() => {
                    unreadableCalls.push(version);
                  }),
              }),
            ),
          ),
        ),
      );
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "probe",
          arguments: { check: true },
          limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
          success: Result,
        }),
      ).toEqual({ modes: "sse-ok" });
      expect(unreadableCalls).toEqual([]);
    }).pipe(Effect.scoped),
);

it.effect.each([
  {
    name: "only notifications without a matching response",
    code: "peer_envelope_error",
    body: 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
  },
  {
    name: "a response for another JSON-RPC id",
    code: "peer_envelope_error",
    body: 'event: message\ndata: {"jsonrpc":"2.0","id":99,"result":{"content":[{"type":"text","text":"{\\"modes\\":\\"wrong\\"}"}]}}\n\n',
  },
  {
    name: "malformed JSON in the SSE payload",
    code: "peer_framing_error",
    body: "event: message\ndata: {not-json}\n\n",
  },
  {
    name: "a response whose result shape does not match",
    code: "peer_envelope_error",
    body: 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"unexpected":true}}\n\n',
  },
])("reports $code when an SSE stream carries $name", ({ body, code }) =>
  Effect.gen(function* () {
    const unreadableVersions: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const parsed = JSON.parse(
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}",
        ) as { readonly method: string };
        if (parsed.method === "initialize") {
          return HttpClientResponse.fromWeb(
            request,
            new Response("", { status: 200, headers: { "mcp-session-id": "session-bad" } }),
          );
        }
        if (parsed.method === "notifications/initialized") {
          return HttpClientResponse.fromWeb(request, new Response("", { status: 202 }));
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(body, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        );
      }),
    );
    const box = descriptorOf("environment-box", "Box");
    const context = yield* Layer.build(
      PeerMcpClient.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, http),
            Layer.mock(PeerLinks.PeerLinks)({
              resolve: () =>
                Effect.succeed({
                  link: {
                    environmentId: box.environmentId,
                    label: box.label,
                    urls: ["https://peer.example"],
                    access: "auto",
                    linkedAt: DateTime.makeUnsafe(0),
                    expiresAt: DateTime.makeUnsafe(1),
                    lastReachedAt: null,
                    lastError: null,
                  },
                  url: "https://peer.example",
                  token: "fixture",
                  serverVersion: "0.0.0-test",
                  capabilities: box.capabilities,
                }),
              recordOutcome: () => Effect.void,
              recordUnreadable: (_id, version) =>
                Effect.sync(() => {
                  unreadableVersions.push(version);
                }),
            }),
          ),
        ),
      ),
    );
    const client = Context.get(context, PeerMcpClient.PeerMcpClient);
    const failure = yield* client
      .call({
        environmentId: box.environmentId,
        tool: "probe",
        arguments: {},
        limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
        success: Result,
      })
      .pipe(Effect.flip);
    expect(failure).toMatchObject({ code, executed: "unknown" });
    expect(unreadableVersions).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("reads the peer's answer when the server broadcasts tools/list_changed mid-call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const mcpServer = yield* Deferred.make<McpServer.McpServer["Service"]>();
      const handlers = McpToolAccess.toLayer(toolkit, {
        probe: McpToolAccess.reads(() => Effect.succeed({ modes: "probe" })),
        refuse: McpToolAccess.reads(() => Effect.fail(refusal)),
        hold: McpToolAccess.reads(() =>
          Deferred.await(mcpServer).pipe(
            Effect.flatMap((server) =>
              server.notifications["notifications/tools/list_changed"]({}),
            ),
            Effect.as({ modes: "survived-list-changed" }),
          ),
        ),
      });
      const captureServer = Layer.effectDiscard(
        Effect.flatMap(McpServer.McpServer, (server) => Deferred.succeed(mcpServer, server)),
      );
      const box = descriptorOf("environment-box", "Box");
      const b = yield* servePeer(
        box,
        Layer.mergeAll(McpHttpServer.toolkitRegistration(toolkit, handlers), captureServer),
      );
      const context = yield* Layer.build(
        layerLinkingEnvironment(descriptorOf("environment-a", "A")),
      );
      const links = Context.get(context, PeerLinks.PeerLinks);
      const client = Context.get(context, PeerMcpClient.PeerMcpClient);
      yield* linkTo(links, b);

      expect(
        yield* client.call({
          environmentId: box.environmentId,
          tool: "hold",
          arguments: {},
          limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
          success: Result,
        }),
      ).toEqual({ modes: "survived-list-changed" });
      const listed = (yield* links.list).find((link) => link.environmentId === box.environmentId);
      expect(listed?.lastError).toBeNull();
      expect(listed?.versionWarning).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
