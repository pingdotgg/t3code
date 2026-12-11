import { assert, it } from "@effect/vitest";
import {
  type McpServerConfig,
  type ResolvedMcpServer,
  ProjectId,
  McpServerName,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSignInNotices from "../mcp/McpSignInNotices.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSignIn from "./McpSignIn.ts";

const threadId = ThreadId.make("thread-a");
const providerThreadId = ProviderThreadId.make("provider-thread-a");
const providerSessionId = ProviderSessionId.make("provider-session-a");
const claude = ProviderInstanceId.make("claudeAgent");
const input = { threadId, providerThreadId, server: McpServerName.make("logs") };

const harness = (options: {
  readonly enabled: boolean;
  /** T3's discovery finds no OAuth sign-in for the server. */
  readonly t3CantSignIn?: boolean;
  /** T3 refused where the server sends its sign-in. */
  readonly untrusted?: boolean;
  /** Settings no longer have the server the route was recorded for. */
  readonly removed?: boolean;
  /** The thread's session already reaches the server through the gateway. */
  readonly routed?: boolean;
  /** The server was added after the session was prepared, so it has no route yet. */
  readonly unrouted?: boolean;
  /** The provider can't connect a server again in its live session. */
  readonly noReconnect?: boolean;
  readonly busy?: boolean;
  /** Another thread still works on the shared provider session. */
  readonly othersWorking?: boolean;
}) => {
  const calls = {
    t3Completed: [] as Array<string>,
    native: [] as Array<string>,
    released: 0,
    reconnected: [] as Array<string>,
  };
  const layer = McpSignIn.layer.pipe(
    Layer.provide(Layer.mock(McpSignInNotices.McpSignInNotices)({})),
    Layer.provide(
      Layer.mock(McpGateway.McpGateway)({
        routes: () => Effect.succeed(options.routed === true),
        signInTarget: (_thread, providerInstanceId, name) =>
          Effect.succeed(
            name === "logs" && providerInstanceId === claude && options.unrouted !== true
              ? {
                  name: McpServerName.make("logs"),
                  transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
                }
              : undefined,
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(McpClientOAuth.McpClientOAuth)({
        start: (server) =>
          options.t3CantSignIn || options.untrusted
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: options.untrusted
                    ? "logs sends its sign-in to a server it doesn't trust."
                    : "logs doesn't offer an OAuth sign-in.",
                  ...(options.untrusted ? { untrusted: true } : {}),
                }),
              )
            : Effect.succeed({ authorizationUrl: "https://logs.example/authorize" }),
        complete: (_server, callbackUrl) =>
          Effect.sync(() => void calls.t3Completed.push(callbackUrl)),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        mcpGatewayEnabled: options.enabled,
        mcpServers: options.removed
          ? {}
          : {
              logs: {
                enabled: true,
                transport: { type: "http", url: "https://logs.example/mcp", headers: [] },
              },
            },
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () =>
          Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
        getThreadRecords: () =>
          Effect.succeed({ runtimeRequests: [], providerThreads: [] } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () =>
          Effect.succeed({
            providerThreads: [
              { id: providerThreadId, providerSessionId, providerInstanceId: claude },
            ],
          } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeedSome({
            mcpSignIn: {
              start: () =>
                Effect.sync(() => {
                  calls.native.push("start");
                  return { authorizationUrl: "https://agent.example/authorize" };
                }),
              complete: () => Effect.sync(() => void calls.native.push("complete")),
              ...(options.noReconnect
                ? {}
                : {
                    reconnect: ({ server }: { server: string }) =>
                      Effect.sync(() => void calls.reconnected.push(server)),
                  }),
            },
          } as never),
        isLive: () => Effect.succeed(true),
        otherWorkingThreads: () =>
          Effect.succeed(options.othersWorking ? [ThreadId.make("thread-b")] : []),
        releaseUnlessBusy: (release) =>
          Effect.gen(function* () {
            if (options.busy === true || (yield* release.keepIf ?? Effect.succeed(false))) {
              return false;
            }
            calls.released += 1;
            return true;
          }),
      }),
    ),
  );
  return { calls, signIn: McpSignIn.McpSignIn.pipe(Effect.provide(layer)) };
};

const callbackUrl = "http://127.0.0.1:4000/callback?code=c";

it.effect("signs a gateway server in through T3, then reopens the idle agent through it", () =>
  Effect.gen(function* () {
    // Routed when the session started, or added after it and so not routed yet.
    for (const unrouted of [false, true]) {
      const { calls, signIn } = harness({ enabled: true, unrouted });
      const service = yield* signIn;
      const started = yield* service.start(input);
      assert.strictEqual(started.authorizationUrl, "https://logs.example/authorize");
      yield* service.complete({ ...input, callbackUrl });
      assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
      assert.deepStrictEqual(calls.native, []);
      assert.strictEqual(calls.released, 1);
    }
  }),
);

it.effect("keeps the agent's own sign-in when Labs is off or T3 can't sign the server in", () =>
  Effect.gen(function* () {
    for (const options of [{ enabled: false }, { enabled: true, t3CantSignIn: true }]) {
      const { calls, signIn } = harness(options);
      const service = yield* signIn;
      const started = yield* service.start(input);
      assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");
      yield* service.complete({ ...input, callbackUrl });
      assert.deepStrictEqual(calls.native, ["start", "complete"]);
      assert.deepStrictEqual(calls.t3Completed, []);
      assert.strictEqual(calls.released, 0);
    }
  }),
);

it.effect("finishes a sign-in only with the owner that started it", () =>
  Effect.gen(function* () {
    // Without a T3 start, a pasted address goes to the agent, never to T3's OAuth.
    const unstarted = harness({ enabled: true });
    yield* (yield* unstarted.signIn).complete({ ...input, callbackUrl });
    assert.deepStrictEqual(unstarted.calls.t3Completed, []);
    assert.deepStrictEqual(unstarted.calls.native, ["complete"]);
  }),
);

it.effect("never falls back to the agent when T3 refused to trust the sign-in server", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({ enabled: true, untrusted: true });
    const error = yield* Effect.flip((yield* signIn).start(input));
    assert.include(error.detail, "doesn't trust");
    assert.deepStrictEqual(calls.native, []);
  }),
);

it.effect("checks the server against current settings, and spares a session already routed", () =>
  Effect.gen(function* () {
    // Removed since the route was recorded: T3 no longer signs it in; the agent's own card does.
    const removed = harness({ enabled: true, removed: true });
    const started = yield* (yield* removed.signIn).start(input);
    assert.strictEqual(started.authorizationUrl, "https://agent.example/authorize");

    // A lost grant on a routed server: the same live session connects it again.
    const routed = harness({ enabled: true, routed: true });
    const service = yield* routed.signIn;
    yield* service.start(input);
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(routed.calls.t3Completed, [callbackUrl]);
    assert.deepStrictEqual(routed.calls.reconnected, ["logs"]);
    assert.strictEqual(routed.calls.released, 0);

    // A provider that can't reconnect in place reopens the session instead.
    const reopening = harness({ enabled: true, routed: true, noReconnect: true });
    const other = yield* reopening.signIn;
    yield* other.start(input);
    yield* other.complete({ ...input, callbackUrl });
    assert.strictEqual(reopening.calls.released, 1);
  }),
);

it.effect("keeps a provider session another thread still works on", () =>
  Effect.gen(function* () {
    const { calls, signIn } = harness({ enabled: true, othersWorking: true });
    const service = yield* signIn;
    yield* service.start(input);
    yield* service.complete({ ...input, callbackUrl });
    assert.deepStrictEqual(calls.t3Completed, [callbackUrl]);
    assert.strictEqual(calls.released, 0);
  }),
);

/** Settings → Tools: the environment's servers, with an OAuth double that remembers sign-ins. */
const toolsHarness = (
  enabled: boolean,
  options: {
    readonly signOutFails?: boolean;
    readonly extraServers?: Readonly<Record<string, McpServerConfig>>;
    readonly projectSettingsOverrides?: NonNullable<
      Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0]
    >["projectSettingsOverrides"];
  } = {},
) => {
  // `old` is switched off in settings but still holds T3's sign-in.
  // Grants by server name and configured client, as the real store matches them.
  const grantOf = (server: ResolvedMcpServer) =>
    `${server.name}\n${server.transport.type === "http" ? (server.transport.oauth?.clientId ?? "") : ""}`;
  const signedIn = new Set<string>(["old\n"]);
  const calls = { serverChanged: [] as Array<string>, notices: [] as Array<string> };
  const layer = McpSignIn.layer.pipe(
    Layer.provide(
      Layer.mock(McpSignInNotices.McpSignInNotices)({
        announce: (_thread, server, requested) =>
          Effect.sync(() => void calls.notices.push(`${server}${requested ? " (requested)" : ""}`)),
      }),
    ),
    Layer.provide(
      Layer.mock(McpGateway.McpGateway)({
        serverChanged: (name) => Effect.sync(() => void calls.serverChanged.push(name)),
        threadsOffering: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(
      Layer.mock(McpClientOAuth.McpClientOAuth)({
        // `old`'s token endpoint is down: its status can't be read, but the grant is kept.
        status: (server) =>
          Effect.succeed(
            server.name === "docs" || server.name === "old"
              ? undefined
              : signedIn.has(grantOf(server))
                ? ("signedIn" as const)
                : ("signedOut" as const),
          ),
        holdsToken: (server) => Effect.succeed(signedIn.has(grantOf(server))),
        start: () => Effect.succeed({ authorizationUrl: "https://logs.example/authorize" }),
        complete: (server) => Effect.sync(() => void signedIn.add(grantOf(server))),
        signOut: (server) =>
          options.signOutFails
            ? Effect.fail(
                new McpClientOAuth.McpClientOAuthError({
                  server: server.name,
                  detail: `Couldn't sign out of ${server.name}.`,
                }),
              )
            : Effect.sync(() => void signedIn.delete(grantOf(server))),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        mcpGatewayEnabled: enabled,
        ...(options.projectSettingsOverrides === undefined
          ? {}
          : { projectSettingsOverrides: options.projectSettingsOverrides }),
        mcpServers: {
          logs: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://logs.example/mcp",
              headers: [{ name: "X-Api-Key", value: "header-secret", sensitive: true }],
              oauth: {
                clientId: "client",
                clientSecret: { value: "client-secret", sensitive: true },
              },
            },
          },
          docs: {
            enabled: true,
            transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
          },
          old: {
            enabled: false,
            transport: { type: "http", url: "https://old.example/mcp", headers: [] },
          },
          plain: {
            enabled: true,
            transport: { type: "http", url: "http://plain.example/mcp", headers: [] },
          },
          ...options.extraServers,
          files: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "files-mcp",
              args: [],
              env: [{ name: "FILES_TOKEN", value: "env-secret", sensitive: true }],
            },
          },
        },
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () =>
          Effect.succeed({ projectId: null, toolOverrides: undefined } as never),
        getThreadRecords: () =>
          Effect.succeed({
            runs: [
              {
                id: "run-a",
                status: "running",
                providerThreadId,
                rootNodeId: null,
                providerInstanceId: claude,
              },
            ],
          } as never),
      }),
    ),
    Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
  );
  return { calls, signedIn, signIn: McpSignIn.McpSignIn.pipe(Effect.provide(layer)) };
};

it.effect("lists the environment's servers for the gateway without a secret", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true).signIn;
    const listed = yield* service.gatewayServers({});
    assert.deepStrictEqual(listed, {
      enabled: true,
      servers: [
        { name: "docs", summary: "https://docs.example/mcp", signIn: "no-sign-in" },
        { name: "files", summary: "files-mcp", unavailable: "runs-locally", signIn: "no-sign-in" },
        { name: "logs", summary: "https://logs.example/mcp", signIn: "signed-out" },
        {
          name: "old",
          summary: "https://old.example/mcp",
          unavailable: "turned-off",
          signIn: "signed-in",
        },
        {
          name: "plain",
          summary: "http://plain.example/mcp",
          unavailable: "insecure-address",
          signIn: "no-sign-in",
        },
      ],
    });
    for (const secret of ["header-secret", "client-secret", "env-secret", "X-Api-Key"]) {
      assert.notInclude(JSON.stringify(listed), secret);
    }
  }),
);

it.effect("signs a server in and out from Settings, and only while T3 can serve it", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness(true);
    const service = yield* signIn;
    const logs = { server: McpServerName.make("logs") };
    yield* service.gatewaySignInStart(logs);
    yield* service.gatewaySignInComplete({ ...logs, callbackUrl });
    const signedIn = (yield* service.gatewayServers({})).servers.find((s) => s.name === "logs");
    assert.strictEqual(signedIn?.signIn, "signed-in");

    // Signing out ends open relays, so routed agents ask for a sign-in again.
    yield* service.gatewaySignOut(logs);
    const signedOut = (yield* service.gatewayServers({})).servers.find((s) => s.name === "logs");
    assert.strictEqual(signedOut?.signIn, "signed-out");
    // Only that server's relays end.
    assert.deepStrictEqual(calls.serverChanged, ["logs"]);

    // Nothing to sign in for a command server, plain HTTP off this machine, or with Labs off.
    for (const name of ["files", "plain"]) {
      const error = yield* Effect.flip(
        service.gatewaySignInStart({ server: McpServerName.make(name) }),
      );
      assert.include(error.detail, "can't sign");
    }
    const off = yield* toolsHarness(false).signIn;
    assert.include((yield* Effect.flip(off.gatewaySignInStart(logs))).detail, "Turn on Labs");
    assert.strictEqual(
      (yield* off.gatewayServers({})).servers.find((s) => s.name === "logs")?.unavailable,
      "labs-off",
    );
  }),
);

it.effect("lists a project's own servers and signs one in and out from Settings", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-a");
    const service = yield* toolsHarness(true, {
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            // Its own server under a name the environment also uses, and a switch on another.
            logs: {
              enabled: true,
              transport: { type: "http", url: "https://project.example/mcp", headers: [] },
            },
            docs: { enabled: false },
          },
        },
      },
    }).signIn;
    assert.deepStrictEqual(yield* service.gatewayServers({ projectId }), {
      enabled: true,
      servers: [{ name: "logs", summary: "https://project.example/mcp", signIn: "signed-out" }],
      projectId,
    });

    const own = { server: McpServerName.make("logs"), projectId };
    const signIn = (scope: { readonly projectId?: ProjectId }) =>
      service
        .gatewayServers(scope)
        .pipe(Effect.map(({ servers }) => servers.find((s) => s.name === "logs")?.signIn));
    yield* service.gatewaySignInStart(own);
    yield* service.gatewaySignInComplete({ ...own, callbackUrl });
    assert.strictEqual(yield* signIn({ projectId }), "signed-in");
    // The environment's server of that name is another server, with its own sign-in.
    assert.strictEqual(yield* signIn({}), "signed-out");
    yield* service.gatewaySignOut(own);
    assert.strictEqual(yield* signIn({ projectId }), "signed-out");

    // A switch on the environment's server is not a server of the project's to sign in.
    const inherited = { server: McpServerName.make("docs"), projectId };
    assert.include(
      (yield* Effect.flip(service.gatewaySignInStart(inherited))).detail,
      "this project's servers",
    );
  }),
);

it.effect("removes a project's own server with its sign-in, unless another server uses it", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project-a");
    const http = (url: string) => ({
      enabled: true,
      transport: { type: "http" as const, url, headers: [] },
    });
    const shared = http("https://shared.example/mcp");
    const { calls, signedIn, signIn } = toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: {
            shared,
            tracker: http("https://tracker.example/mcp"),
            docs: { enabled: false },
          },
        },
      },
    });
    const service = yield* signIn;
    // A switch for the environment's server isn't the project's own: removing it would turn it on.
    const switched = { server: McpServerName.make("docs"), projectId };
    const refused = yield* Effect.flip(service.removeProjectServer(switched));
    assert.include(refused.message, "isn't one of this project's servers");
    for (const name of ["shared", "tracker"]) {
      const own = { server: McpServerName.make(name), projectId };
      yield* service.gatewaySignInStart(own);
      yield* service.gatewaySignInComplete({ ...own, callbackUrl });
      yield* service.removeProjectServer(own);
    }
    assert.deepStrictEqual((yield* service.gatewayServers({ projectId })).servers, []);
    // The environment's server at the same address still uses the first sign-in.
    assert.isTrue(signedIn.has("shared\n"));
    assert.isFalse(signedIn.has("tracker\n"));
    assert.deepStrictEqual(calls.serverChanged, ["shared", "tracker"]);
  }),
);

it.effect("signs a switched-off server out, and says when signing out fails", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true).signIn;
    const old = { server: McpServerName.make("old") };
    assert.include((yield* Effect.flip(service.gatewaySignInStart(old))).detail, "can't sign");
    yield* service.gatewaySignOut(old);
    const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "old");
    assert.notStrictEqual(listed?.signIn, "signed-in");

    const failing = yield* toolsHarness(true, { signOutFails: true }).signIn;
    const error = yield* Effect.flip(failing.gatewaySignOut(old));
    assert.include(error.detail, "Couldn't sign out");
  }),
);

it.effect("asks an agent's thread to sign in to a server it adds, and forgets one it removes", () =>
  Effect.gen(function* () {
    const { calls, signIn } = toolsHarness(true);
    const service = yield* signIn;
    const name = McpServerName.make("added");
    const added = {
      enabled: true,
      transport: { type: "http" as const, url: "https://added.example/mcp", headers: [] },
    };
    yield* service.saveServer({ threadId, name, config: added });
    // `docs` takes no sign-in, so saving it again asks its thread nothing.
    yield* service.saveServer({
      threadId,
      name: McpServerName.make("docs"),
      config: {
        enabled: true,
        transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
      },
    });
    assert.deepStrictEqual(calls.notices, ["added (requested)"]);

    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId, name, config: null });
    assert.deepStrictEqual(calls.serverChanged, ["added"]);
    // Added back, it starts signed out: no grant outlives its server.
    yield* service.saveServer({ threadId: undefined, name, config: added });
    const readded = (yield* service.gatewayServers({})).servers.find((s) => s.name === "added");
    assert.strictEqual(readded?.signIn, "signed-out");
  }),
);

it.effect("lists a server's saved address, never one its variables expanded", () =>
  Effect.gen(function* () {
    const service = yield* toolsHarness(true, {
      extraServers: {
        keyed: {
          enabled: true,
          transport: {
            type: "http",
            url: "https://keyed.example/mcp?key=${T3_TEST_MCP_KEY}",
            headers: [],
          },
        },
      },
    }).signIn;
    const listed = yield* service
      .gatewayServers({})
      .pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_MCP_KEY: "key-secret" }));
    const keyed = listed.servers.find((server) => server.name === "keyed");
    assert.strictEqual(keyed?.summary, "https://keyed.example/mcp?key=${T3_TEST_MCP_KEY}");
    assert.notInclude(JSON.stringify(listed), "key-secret");
  }),
);

it.effect("keeps a sign-in a project's own server at the same address still uses", () =>
  Effect.gen(function* () {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: { mcpServers: { shared } },
      },
    }).signIn;
    const name = McpServerName.make("shared");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: null });
    // Added back, the environment's server finds the project's grant still there.
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "shared");
    assert.strictEqual(listed?.signIn, "signed-in");
  }),
);

it.effect(
  "keeps a sign-in a project's server shares through a variable naming the same address",
  () =>
    Effect.gen(function* () {
      const url = "https://shared.example/mcp";
      const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
      const service = yield* toolsHarness(true, {
        extraServers: { shared },
        projectSettingsOverrides: {
          [ProjectId.make("project-a")]: {
            mcpServers: {
              shared: {
                enabled: true,
                transport: { type: "http", url: "${T3_TEST_SHARED_URL}", headers: [] },
              },
            },
          },
        },
      }).signIn;
      const name = McpServerName.make("shared");
      yield* Effect.gen(function* () {
        yield* service.gatewaySignInStart({ server: name });
        yield* service.gatewaySignInComplete({ server: name, callbackUrl });
        yield* service.saveServer({ threadId: undefined, name, config: null });
        yield* service.saveServer({ threadId: undefined, name, config: shared });
        const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "shared");
        assert.strictEqual(listed?.signIn, "signed-in");
      }).pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_SHARED_URL: url }));
    }),
);

it.effect("keeps the sign-in when a server's address is saved as the variable naming it", () =>
  Effect.gen(function* () {
    const url = "https://named.example/mcp";
    const literal = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, { extraServers: { named: literal } }).signIn;
    const name = McpServerName.make("named");
    yield* Effect.gen(function* () {
      yield* service.gatewaySignInStart({ server: name });
      yield* service.gatewaySignInComplete({ server: name, callbackUrl });
      yield* service.saveServer({
        threadId: undefined,
        name,
        config: {
          enabled: true,
          transport: { type: "http", url: "${T3_TEST_NAMED_URL}", headers: [] },
        },
      });
      const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "named");
      assert.strictEqual(listed?.signIn, "signed-in");
    }).pipe(Effect.provideService(HostProcess.Environment, { T3_TEST_NAMED_URL: url }));
  }),
);

it.effect("signs out a grant a project's server at the same address can't use", () =>
  Effect.gen(function* () {
    const url = "https://shared.example/mcp";
    const shared = { enabled: true, transport: { type: "http" as const, url, headers: [] } };
    const service = yield* toolsHarness(true, {
      extraServers: { shared },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: {
          mcpServers: {
            // Its own registered client: the environment's automatic grant isn't its to use.
            shared: {
              enabled: true,
              transport: { ...shared.transport, oauth: { clientId: "project-client" } },
            },
          },
        },
      },
    }).signIn;
    const name = McpServerName.make("shared");
    yield* service.gatewaySignInStart({ server: name });
    yield* service.gatewaySignInComplete({ server: name, callbackUrl });
    yield* service.saveServer({ threadId: undefined, name, config: null });
    yield* service.saveServer({ threadId: undefined, name, config: shared });
    const listed = (yield* service.gatewayServers({})).servers.find((s) => s.name === "shared");
    assert.strictEqual(listed?.signIn, "signed-out");
  }),
);
