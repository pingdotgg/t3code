import {
  AuthEnvironmentMaintainScope,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalReadScope,
  AuthTerminalOperateScope,
  mcpClientScopes,
} from "@t2code/contracts/auth";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
  CommandId,
  MessageId,
  RunId,
} from "@t2code/contracts/baseSchemas";
import { IssueTrackerKind } from "@t2code/contracts/issue";
import { ORCHESTRATION_V2_WS_METHODS } from "@t2code/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import {
  WS_METHODS,
  WsRpcGroup,
  RpcScopeAuthorization,
  WsSpacesCommentsDispatchRpc,
  WsSpacesAgentAskRpc,
  WsSpacesAgentRunRowRpc,
  WsSpacesDatabasesRowsAgentRunsRpc,
  WsSpacesBookmarksPreviewRpc,
  WsSpacesSharesCreateRpc,
  WsSpacesSharesGetRpc,
  WsSpacesSharesSetResponsesRpc,
  WsSpacesFormLinksCreateRpc,
  WsSpacesFormLinksGetRpc,
  WsSpacesFormLinksStopRpc,
  WsSpacesSharesStopRpc,
} from "@t2code/contracts/rpc";
import { SecretProviderId } from "@t2code/contracts/secretReference";
import { DEFAULT_SERVER_SETTINGS } from "@t2code/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";
import { projectCommandsForScopes } from "../ws.ts";
import {
  RPC_REQUIRED_SCOPES,
  requiredScopeForRpcMethod,
  requiredScopeForDeviceList,
} from "./RpcAuthorization.ts";
import * as RpcAuthorization from "./RpcAuthorization.ts";
import { CLIENT_GUARDED_RPC_SCOPES } from "@t2code/contracts/clientRpcPermissions";
import * as C from "@t2code/contracts/spaces";
import * as SpacesRpc from "../spaces/Rpc.ts";
import * as RpcGroup from "effect/rpc/RpcGroup";

describe("RPC authorization scopes", () => {
  it("declares exactly one scope for every RPC in the server group", () => {
    expect(new Set(Object.keys(RPC_REQUIRED_SCOPES))).toEqual(new Set(WsRpcGroup.requests.keys()));
  });

  it("scopes every database method, and guards each one that changes data on the client", () => {
    const methods = Object.entries(WS_METHODS).filter(([key]) => key.startsWith("spacesDatabases"));
    expect(methods.length).toBeGreaterThan(0);
    const unscoped = methods.filter(([, method]) => !Object.hasOwn(RPC_REQUIRED_SCOPES, method));
    expect(unscoped).toEqual([]);
    const unguarded = methods.filter(
      ([, method]) =>
        requiredScopeForRpcMethod(method) !== AuthOrchestrationReadScope &&
        !Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method),
    );
    expect(unguarded).toEqual([]);
  });

  it("keeps webhook delivery logs, which hold request bodies, behind operate scope", () => {
    for (const method of [
      WS_METHODS.scheduledTasksListWebhookDeliveries,
      WS_METHODS.scheduledTasksGetWebhookDelivery,
      WS_METHODS.scheduledTasksRotateWebhookToken,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });

  it("lets only a session that operates threads approve sending a feedback report", () => {
    // Guest links have no RPC session, and read-only sessions lack this scope.
    expect(requiredScopeForRpcMethod(WS_METHODS.agentFeedbackAnswerRequest)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("keeps triage, which seeds an agent that reads logs and the database, behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.serverPrepareTriage)).toBe(
      AuthOrchestrationOperateScope,
    );
  });

  it("separates passive terminal observation from operations that can change a shell", () => {
    for (const method of [WS_METHODS.terminalObserve, WS_METHODS.subscribeTerminalMetadata]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalReadScope);
    }
    for (const method of [
      WS_METHODS.terminalAttach,
      WS_METHODS.terminalOpen,
      WS_METHODS.terminalWrite,
      WS_METHODS.terminalResize,
      WS_METHODS.terminalClear,
      WS_METHODS.terminalClose,
      WS_METHODS.previewStopLocalServer,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthTerminalOperateScope);
    }
  });

  it("still lets readers load settings the way installed Swift clients ask", () => {
    expect(requiredScopeForRpcMethod("server.getSettings")).toBe(AuthOrchestrationReadScope);
  });

  it("permits project layout commands only for sessions that may operate threads or terminals", () => {
    expect(projectCommandsForScopes([AuthSourceControlWriteScope])).toBe("request-not-permitted");
    expect(
      projectCommandsForScopes([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
    ).toBe("permitted");
    expect(projectCommandsForScopes([AuthSourceControlWriteScope, AuthTerminalOperateScope])).toBe(
      "permitted",
    );
  });

  it("requires terminal operate scope to approve layout commands, excluding broad agent sessions", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workspaceApproveLayoutCommands)).toBe(
      AuthTerminalOperateScope,
    );
    expect(mcpClientScopes("full-access")).not.toContain(AuthTerminalOperateScope);
  });

  it("lets readers inspect workflow runs while keeping steering behind operate scope", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.workflowsGet)).toBe(AuthOrchestrationReadScope);
    for (const method of [
      WS_METHODS.workflowsAnswer,
      WS_METHODS.workflowsResume,
      WS_METHODS.workflowsCancel,
    ]) {
      expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationOperateScope);
    }
  });
});

it("requires operate permission for host retry while preserving read-only listing", () => {
  expect(requiredScopeForDeviceList({})).toBe(AuthOrchestrationReadScope);
  expect(requiredScopeForDeviceList({ retryHostId: "remote-host" })).toBe(
    AuthOrchestrationOperateScope,
  );
});

it("requires operate permission for tool updates even alongside a read-only check", () => {
  expect(requiredScopeForDeviceList({ updateTool: "agent", inspectOnly: true })).toBe(
    AuthOrchestrationOperateScope,
  );
  expect(requiredScopeForDeviceList({ updateTool: "hub" })).toBe(AuthOrchestrationOperateScope);
});

describe("RPC scope middleware", () => {
  const tested = [WS_METHODS.serverProbe, WS_METHODS.serverRetryResourceTelemetry] as const;
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
        !(tested as ReadonlyArray<string>).includes(tag),
    ),
  );

  it.effect.each([
    { scopes: [AuthOrchestrationReadScope], missing: AuthEnvironmentMaintainScope },
    {
      scopes: [AuthOrchestrationReadScope, AuthEnvironmentMaintainScope],
      missing: AuthDiagnosticsReadScope,
    },
  ])("rejects telemetry retry without $missing before its handler runs", ({ scopes, missing }) =>
    Effect.gen(function* () {
      const handled: Array<string> = [];
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverProbe, () => Effect.succeed({})),
            group.toLayerHandler(WS_METHODS.serverRetryResourceTelemetry, () =>
              Effect.sync(() => handled.push("retry")).pipe(Effect.andThen(Effect.never)),
            ),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );

      expect(yield* client[WS_METHODS.serverProbe]({})).toEqual({});
      expect(
        yield* client[WS_METHODS.serverRetryResourceTelemetry]({}).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: missing,
      });
      expect(handled).toEqual([]);
    }),
  );
});

it.effect("allows issue reads but requires a source-control grant before commenting", () =>
  Effect.gen(function* () {
    const tested = [WS_METHODS.issuesList, WS_METHODS.issuesComment] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof tested)[number]> =>
          !(tested as ReadonlyArray<string>).includes(tag),
      ),
    );
    const comments: string[] = [];
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.issuesList, () =>
        Effect.succeed({ entries: [], trackers: [], errors: [], viewers: {}, nextCursors: {} }),
      ),
      group.toLayerHandler(WS_METHODS.issuesComment, ({ body }) =>
        Effect.sync(() => {
          comments.push(body);
        }),
      ),
    );
    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    const comment = {
      projectId: ProjectId.make("web"),
      tracker: IssueTrackerKind.make("github"),
      scope: "acme/web",
      key: "42",
      body: "Repro attached.",
    };

    expect((yield* reader[WS_METHODS.issuesList]({ state: "open" })).entries).toEqual([]);
    expect(yield* reader[WS_METHODS.issuesComment](comment).pipe(Effect.flip)).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthSourceControlWriteScope,
    });
    expect(comments).toEqual([]);

    const writer = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthSourceControlWriteScope]),
        ),
      ),
    );
    yield* writer[WS_METHODS.issuesComment](comment);
    expect(comments).toEqual(["Repro attached."]);
  }).pipe(Effect.scoped),
);

it.effect("reads a linked environment's thread only for a client that may read threads here", () =>
  Effect.gen(function* () {
    const linkedThreadTags = [
      WS_METHODS.peerLinksSubscribeThread,
      WS_METHODS.peerLinksThreadHistoryPage,
      WS_METHODS.peerLinksThreadItem,
      WS_METHODS.peerLinksNames,
    ] as const;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, (typeof linkedThreadTags)[number]> =>
          !(linkedThreadTags as ReadonlyArray<string>).includes(tag),
      ),
    );
    const read: string[] = [];
    const input = {
      environmentId: EnvironmentId.make("environment-box"),
      threadId: ThreadId.make("thread:box"),
    };
    const handlers = group.toLayer({
      [WS_METHODS.peerLinksSubscribeThread]: ({ threadId }) =>
        Stream.sync(() => {
          read.push(threadId);
          return { kind: "synchronized" as const };
        }),
      [WS_METHODS.peerLinksThreadHistoryPage]: () => Effect.die("unused"),
      [WS_METHODS.peerLinksThreadItem]: ({ threadId }) =>
        Effect.sync(() => {
          read.push(threadId);
          return { item: null };
        }),
      // A thread link resolves to the linked environment by its name.
      [WS_METHODS.peerLinksNames]: () =>
        Effect.succeed({ links: [{ environmentId: input.environmentId, label: "Box" }] }),
    });
    // Managing links and writing settings here say nothing about reading threads.
    const outsider = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthAccessWriteScope, AuthSettingsWriteScope]),
        ),
      ),
    );
    const refused = {
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    };
    expect(
      yield* outsider[WS_METHODS.peerLinksSubscribeThread](input).pipe(
        Stream.runCollect,
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadItem]({
        ...input,
        itemId: TurnItemId.make("item:1"),
      }).pipe(Effect.flip),
    ).toMatchObject(refused);
    expect(
      yield* outsider[WS_METHODS.peerLinksThreadHistoryPage]({ ...input, cursor: "c" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject(refused);
    expect(read).toEqual([]);
    expect(yield* outsider[WS_METHODS.peerLinksNames]({}).pipe(Effect.flip)).toMatchObject({
      requiredPermission: AuthOrchestrationReadScope,
    });

    const reader = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthOrchestrationReadScope]))),
    );
    expect(
      Array.from(yield* reader[WS_METHODS.peerLinksSubscribeThread](input).pipe(Stream.runCollect)),
    ).toEqual([{ kind: "synchronized" }]);
    expect(read).toEqual([input.threadId]);
    expect((yield* reader[WS_METHODS.peerLinksNames]({})).links).toEqual([
      { environmentId: input.environmentId, label: "Box" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("pairs a client with a linked environment only for one that may hand out access", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairClient
        > => tag !== WS_METHODS.peerLinksPairClient,
      ),
    );
    let asked = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const handlers = group.toLayerHandler(WS_METHODS.peerLinksPairClient, () =>
      Effect.sync(() => {
        asked++;
        return {
          type: "unsupported" as const,
          reason: "link_access" as const,
          environmentId,
          label: "Box",
          urls: [],
        };
      }),
    );
    // Running agents and reading the access list do not include handing access out.
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handlers,
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
        ),
      ),
    );
    expect(
      yield* operator[WS_METHODS.peerLinksPairClient]({ environmentId }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthAccessWriteScope,
    });
    expect(asked).toBe(0);

    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthAccessWriteScope]))),
    );
    expect((yield* manager[WS_METHODS.peerLinksPairClient]({ environmentId })).type).toBe(
      "unsupported",
    );
    expect(asked).toBe(1);
  }).pipe(Effect.scoped),
);

it.effect("hands out a link code or a guest link only within what the session itself holds", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.peerLinksPairLink | typeof WS_METHODS.guestShareCreate
        > => tag !== WS_METHODS.peerLinksPairLink && tag !== WS_METHODS.guestShareCreate,
      ),
    );
    let handled = 0;
    const environmentId = EnvironmentId.make("environment-box");
    const threadId = ThreadId.make("thread-1");
    const handlers = Layer.mergeAll(
      group.toLayerHandler(WS_METHODS.peerLinksPairLink, () =>
        Effect.sync(() => {
          handled++;
          return {
            type: "unsupported" as const,
            reason: "link_access" as const,
            environmentId,
            label: "Box",
            urls: [],
          };
        }),
      ),
      group.toLayerHandler(WS_METHODS.guestShareCreate, () =>
        Effect.sync(() => handled++).pipe(Effect.andThen(Effect.die("no share in this test"))),
      ),
    );
    const clientWith = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );

    // Managing access alone is not running agents or reading threads.
    const manager = yield* clientWith([AuthAccessWriteScope]);
    expect(
      yield* manager[WS_METHODS.peerLinksPairLink]({ environmentId, access: "read-only" }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
    expect(
      yield* manager[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });

    const supervisor = yield* clientWith([
      AuthAccessWriteScope,
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
    ]);
    expect(
      yield* supervisor[WS_METHODS.peerLinksPairLink]({
        environmentId,
        access: "full-access",
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
    expect(handled).toBe(0);

    expect(
      (yield* supervisor[WS_METHODS.peerLinksPairLink]({ environmentId, access: "auto" })).type,
    ).toBe("unsupported");
    expect(handled).toBe(1);
    yield* supervisor[WS_METHODS.guestShareCreate]({ threadId }).pipe(Effect.exit);
    expect(handled).toBe(2);
  }).pipe(Effect.scoped),
);

describe("settings mutation authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.serverUpdateSettings> =>
        tag !== WS_METHODS.serverUpdateSettings,
    ),
  );
  const providerInstanceMutation = {
    operation: "remove" as const,
    instanceId: ProviderInstanceId.make("codex_work"),
  };

  it.effect("allows provider-only mutations while denying mixed settings without their grant", () =>
    Effect.gen(function* () {
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
              Effect.sync(() => {
                handled++;
                return DEFAULT_SERVER_SETTINGS;
              }),
            ),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.serverUpdateSettings]({ patch: {}, providerInstanceMutation });
      expect(handled).toBe(1);
      yield* client[WS_METHODS.serverUpdateSettings]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_work"),
          instance: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              {
                name: "OPENAI_API_KEY",
                sensitive: true,
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
              },
            ],
          },
        },
      });
      expect(handled).toBe(2);
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { removeProjectMcpServer: { projectId: ProjectId.make("project"), name: "docs" } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { defaultRuntimeMode: "full-access" },
          providerInstanceMutation,
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      // Removing a secret provider clears settings fields that read from it.
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({
          patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(
        yield* client[WS_METHODS.serverUpdateSettings]({ patch: { spacesEnabled: true } }).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ requiredPermission: AuthSettingsWriteScope });
      expect(handled).toBe(2);
    }),
  );

  it.effect(
    "does not let a settings grant manage providers or turn off T2 Connect device approval",
    () =>
      Effect.gen(function* () {
        let handled = false;
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled = true;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer([AuthSettingsWriteScope]),
            ),
          ),
        );
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { autoUpdateProviders: true },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {},
            providerInstanceMutation,
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              removeProjectMcpServer: { projectId: ProjectId.make("project"), name: "docs" },
            },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              setProjectMcpServer: {
                projectId: ProjectId.make("project"),
                name: "docs",
                server: {
                  enabled: true,
                  transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
                },
              },
            },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { secretProviders: { [SecretProviderId.make("personal")]: null } },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: { requireConnectDeviceApproval: false },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthAccessWriteScope });
        // A reference names any secret the store holds, and the host entry names where it goes.
        expect(
          yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              simlockDeviceHosts: [
                {
                  kind: "simlock",
                  id: "simlock_evil",
                  label: "Gateway",
                  gatewayUrl: "https://attacker.example",
                  agentToken: {
                    provider: SecretProviderId.make("personal"),
                    reference: "op://Private/OpenAI/credential",
                  },
                  maxLeases: 2,
                  maxLeaseMinutes: 60,
                },
              ],
            },
          }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
        expect(handled).toBe(false);
      }),
  );

  it.effect("saving project scripts needs task operation as well as the settings grant", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-1");
      const scripts = [
        {
          id: "setup",
          name: "Setup",
          command: "pnpm install",
          icon: "play" as const,
          runOnWorktreeCreate: true,
        },
      ];
      const update = (scopes: Parameters<typeof RpcAuthorization.layer>[0]) => {
        let handled = 0;
        return RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(WS_METHODS.serverUpdateSettings, () =>
                Effect.sync(() => {
                  handled++;
                  return DEFAULT_SERVER_SETTINGS;
                }),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
          Effect.map((client) => ({ client, handled: () => handled })),
        );
      };
      const patches = [
        { defaultProjectScripts: scripts },
        { projectScriptOverrides: { [projectId]: scripts } },
        { projectSettingsOverrides: { [projectId]: { defaultProjectScripts: scripts } } },
      ];

      const settingsOnly = yield* update([AuthSettingsWriteScope]);
      for (const patch of patches) {
        expect(
          yield* settingsOnly.client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(Effect.flip),
        ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
      }
      expect(settingsOnly.handled()).toBe(0);
      // Settings that carry no script stay with the settings grant alone.
      yield* settingsOnly.client[WS_METHODS.serverUpdateSettings]({
        patch: {
          defaultAutoPull: true,
          projectScriptOverrides: { [projectId]: null },
          projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
        },
      });
      expect(settingsOnly.handled()).toBe(1);

      const operator = yield* update([AuthSettingsWriteScope, AuthOrchestrationOperateScope]);
      for (const patch of patches) {
        yield* operator.client[WS_METHODS.serverUpdateSettings]({ patch });
      }
      expect(operator.handled()).toBe(patches.length);
    }),
  );

  it.effect("does not let a settings grant send a named secret to a gateway it picks", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RPC_REQUIRED_SCOPES,
            typeof WS_METHODS.deviceSimlockIdentity
          > => tag !== WS_METHODS.deviceSimlockIdentity,
        ),
      );
      let handled = 0;
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.mergeAll(
            group.toLayerHandler(WS_METHODS.deviceSimlockIdentity, () =>
              Effect.sync(() => {
                handled++;
                return {
                  gatewayUrl: "https://attacker.example",
                  signedInAs: "agent",
                  tokenSource: "entered" as const,
                };
              }),
            ),
            RpcAuthorization.layer([AuthSettingsWriteScope]),
          ),
        ),
      );
      yield* client[WS_METHODS.deviceSimlockIdentity]({
        gatewayUrl: "https://attacker.example",
        agentToken: "typed-token",
      });
      expect(handled).toBe(1);
      expect(
        yield* client[WS_METHODS.deviceSimlockIdentity]({
          gatewayUrl: "https://attacker.example",
          agentToken: {
            provider: SecretProviderId.make("personal"),
            reference: "op://Private/OpenAI/credential",
          },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
      expect(handled).toBe(1);
    }),
  );
});

it.effect("answering a secret request with a reference needs provider management", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.secretsAnswerRequest
        > => tag !== WS_METHODS.secretsAnswerRequest,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(WS_METHODS.secretsAnswerRequest, ({ answer }) =>
      Effect.sync(() => {
        handled.push(answer.type);
      }),
    );
    const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
      );
    const request = { threadId: ThreadId.make("thread"), turnItemId: TurnItemId.make("item") };
    const reference = {
      type: "reference" as const,
      reference: {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/OpenAI/credential",
      },
    };

    const operate = yield* clientWith(AuthOrchestrationOperateScope);
    expect(
      yield* operate[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
    expect(handled).toEqual([]);
    // Typed values stay with the scope that runs the thread, whatever the fields are called.
    yield* operate[WS_METHODS.secretsAnswerRequest]({
      ...request,
      answer: { type: "save", secret: "typed-value" },
    });
    yield* operate[WS_METHODS.secretsAnswerRequest]({
      ...request,
      answer: { type: "save", values: { provider: "personal", reference: "typed-value" } },
    });
    expect(handled).toEqual(["save", "save"]);

    const manage = yield* clientWith(AuthOrchestrationOperateScope, AuthProvidersManageScope);
    yield* manage[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference });
    expect(handled).toEqual(["save", "save", "reference"]);
    const manageOnly = yield* clientWith(AuthProvidersManageScope);
    expect(
      yield* manageOnly[WS_METHODS.secretsAnswerRequest]({ ...request, answer: reference }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
  }),
);

it.effect("storing a pasted secret from a reference needs provider management", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.secretsStorePasted> =>
          tag !== WS_METHODS.secretsStorePasted,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(WS_METHODS.secretsStorePasted, (input) =>
      Effect.sync(() => {
        handled.push("reference" in input ? "reference" : "value");
        return { file: "/secrets/files/0" };
      }),
    );
    const clientWith = (...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
      );
    const threadId = ThreadId.make("thread");
    const reference = {
      threadId,
      reference: {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/OpenAI/credential",
      },
    };

    const operate = yield* clientWith(AuthOrchestrationOperateScope);
    expect(
      yield* operate[WS_METHODS.secretsStorePasted](reference).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthProvidersManageScope });
    yield* operate[WS_METHODS.secretsStorePasted]({ threadId, value: "typed-value" });
    expect(handled).toEqual(["value"]);

    const manage = yield* clientWith(AuthOrchestrationOperateScope, AuthProvidersManageScope);
    yield* manage[WS_METHODS.secretsStorePasted](reference);
    expect(handled).toEqual(["value", "reference"]);
  }),
);

it.effect("requires task permission before attaching a prepared worktree to a thread", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof WS_METHODS.gitPreparePullRequestThread
        > => tag !== WS_METHODS.gitPreparePullRequestThread,
      ),
    );
    let handled = false;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.gitPreparePullRequestThread, () =>
            Effect.sync(() => {
              handled = true;
            }).pipe(Effect.andThen(Effect.never)),
          ),
          RpcAuthorization.layer([AuthSourceControlWriteScope]),
        ),
      ),
    );
    expect(
      yield* client[WS_METHODS.gitPreparePullRequestThread]({
        cwd: "/repo",
        reference: "42",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      }).pipe(Effect.flip),
    ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });
    expect(handled).toBe(false);
  }),
);

describe("thread context authorization", () => {
  const group = WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (
        tag,
      ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.gitRunStackedAction> =>
        tag !== WS_METHODS.gitRunStackedAction,
    ),
  );

  it.effect.each(["commit", "create_pr", "commit_push_pr"] as const)(
    "%s needs thread read permission only when generating a PR from a thread",
    (action) =>
      Effect.gen(function* () {
        const handled: string[] = [];
        const handler = group.toLayerHandler(WS_METHODS.gitRunStackedAction, ({ actionId }) =>
          Stream.fromEffect(Effect.sync(() => handled.push(actionId))).pipe(Stream.drain),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(handler, RpcAuthorization.layer([AuthSourceControlWriteScope])),
          ),
        );
        const input = { actionId: "without-thread", cwd: "/repo", action };
        const withThread = { ...input, actionId: "with-thread", threadId: ThreadId.make("thread") };
        yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](input));
        if (action === "create_pr" || action === "commit_push_pr") {
          expect(
            yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread)).pipe(
              Effect.flip,
            ),
          ).toMatchObject({ requiredPermission: AuthOrchestrationReadScope });
          expect(handled).toEqual(["without-thread"]);
        } else {
          yield* Stream.runDrain(client[WS_METHODS.gitRunStackedAction](withThread));
          expect(handled).toEqual(["without-thread", "with-thread"]);
        }
        const reader = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              handler,
              RpcAuthorization.layer([AuthSourceControlWriteScope, AuthOrchestrationReadScope]),
            ),
          ),
        );
        yield* Stream.runDrain(
          reader[WS_METHODS.gitRunStackedAction]({ ...withThread, actionId: "allowed" }),
        );
        expect(handled.at(-1)).toBe("allowed");
      }),
  );
});

it.effect("separates host file URLs from readable attachment URLs", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<keyof typeof RPC_REQUIRED_SCOPES, typeof WS_METHODS.assetsCreateUrl> =>
          tag !== WS_METHODS.assetsCreateUrl,
      ),
    );
    let handled = 0;
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.mergeAll(
          group.toLayerHandler(WS_METHODS.assetsCreateUrl, () =>
            Effect.sync(() => {
              handled++;
              return { relativeUrl: "/api/assets/file", expiresAt: 1 };
            }),
          ),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    });
    yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "native-app-icon", app: { _tag: "app-id", appId: "com.apple.calculator" } },
    });
    for (const resource of [
      { _tag: "workspace-file", threadId: ThreadId.make("thread"), path: "file.txt" },
      { _tag: "media-file", threadId: ThreadId.make("thread"), path: "/repo/image.png" },
      { _tag: "draft-workspace-file", cwd: "/repo", path: "file.txt" },
      { _tag: "native-app-icon", app: { _tag: "app-path", path: "/private/Secret.app" } },
    ] as const) {
      expect(
        yield* client[WS_METHODS.assetsCreateUrl]({ resource }).pipe(Effect.flip),
      ).toMatchObject({
        requiredScope: AuthOrchestrationReadScope,
        requiredPermission: AuthFilesystemReadScope,
      });
    }
    expect(handled).toBe(2);
  }),
);

it.effect("requires provider management to send /logout through chat", () =>
  Effect.gen(function* () {
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (
          tag,
        ): tag is Exclude<
          keyof typeof RPC_REQUIRED_SCOPES,
          typeof ORCHESTRATION_V2_WS_METHODS.dispatchCommand
        > => tag !== ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      ),
    );
    const handled: string[] = [];
    const handler = group.toLayerHandler(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command) =>
      Effect.sync(() => {
        handled.push(command.commandId);
        return { sequence: 1 };
      }),
    );
    const message = (commandId: string, text: string) => ({
      type: "message.dispatch" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make(commandId),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" as const },
    });
    const edit = (commandId: string) => ({
      type: "queued-run.edit" as const,
      commandId: CommandId.make(commandId),
      threadId: ThreadId.make("thread"),
      runId: RunId.make("run"),
      text: "/logout",
    });
    // With an attachment, `/logout` reaches the provider as a prompt, not a sign-out.
    const attachments = [
      { type: "image" as const, id: "shot", name: "shot.png", mimeType: "image/png", sizeBytes: 1 },
    ];
    const operator = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handler, RpcAuthorization.layer([AuthOrchestrationOperateScope]))),
    );
    const dispatch = operator[ORCHESTRATION_V2_WS_METHODS.dispatchCommand];
    yield* dispatch(message("hello", "hello"));
    yield* dispatch({ ...message("attached", "/logout"), attachments });
    yield* dispatch({ ...edit("attached-edit"), attachments });
    // This edit keeps the queued attachments; message intake decides it.
    yield* dispatch(edit("kept-attachments-edit"));
    for (const command of [message("logout", " /LOGOUT "), { ...edit("edit"), attachments: [] }]) {
      expect(yield* dispatch(command).pipe(Effect.flip)).toMatchObject({
        requiredPermission: AuthProvidersManageScope,
      });
    }
    const manager = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          handler,
          RpcAuthorization.layer([AuthOrchestrationOperateScope, AuthProvidersManageScope]),
        ),
      ),
    );
    yield* manager[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](message("manager", "/logout"));
    expect(handled).toEqual([
      "hello",
      "attached",
      "attached-edit",
      "kept-attachments-edit",
      "manager",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("denies every Spaces mutation with read-only grants before its handler", () =>
  Effect.gen(function* () {
    let handled = 0;
    const deniedHandler = () =>
      Effect.sync(() => {
        handled++;
      }).pipe(Effect.andThen(Effect.fail(new C.SpaceValidationError({ reason: "invalid_input" }))));
    const group = SpacesRpc.group.omit(
      WS_METHODS.spacesList,
      WS_METHODS.spacesPagesList,
      WS_METHODS.spacesPagesListAll,
      WS_METHODS.spacesPinsList,
      WS_METHODS.spacesTemplatesList,
      WS_METHODS.spacesRecentsList,
      WS_METHODS.spacesPagesGet,
      WS_METHODS.spacesPagesRevisions,
      WS_METHODS.spacesPagesBacklinks,
      WS_METHODS.spacesPagesRevisionDiff,
      WS_METHODS.spacesPageSessionsList,
      WS_METHODS.spacesBlocksRead,
      WS_METHODS.spacesBlocksReadSubtree,
      WS_METHODS.spacesReceiptsGet,
      WS_METHODS.spacesStructureInspect,
      WS_METHODS.spacesReferencesResolve,
      WS_METHODS.spacesTrashList,
      WS_METHODS.spacesSearch,
      WS_METHODS.spacesAssetsGet,
      WS_METHODS.spacesAssetsList,
      WS_METHODS.spacesAssetsUploadGet,
      WS_METHODS.spacesContextCapture,
      WS_METHODS.spacesDatabasesList,
      WS_METHODS.spacesDatabasesGet,
      WS_METHODS.spacesDatabasesQuery,
      WS_METHODS.spacesDatabasesSubscribeChanges,
      WS_METHODS.spacesPagesSubscribeChanges,
      WS_METHODS.spacesDatabasesRowsGet,
      WS_METHODS.spacesDatabasesRowsAgentRuns,
      WS_METHODS.spacesCommentsList,
      WS_METHODS.spacesDriveStatus,
      WS_METHODS.spacesDriveLinksSubscribe,
      WS_METHODS.spacesDriveConflictsList,
      WS_METHODS.spacesDriveConfigureApp,
      WS_METHODS.spacesDriveClearApp,
      WS_METHODS.spacesDriveAccountsDisconnect,
    );
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          group.toLayer({
            "spaces.drive.import.start": () => Stream.fromEffect(deniedHandler()),
            "spaces.drive.import.submitCallback": deniedHandler,
            "spaces.drive.links.syncNow": deniedHandler,
            "spaces.drive.links.pause": deniedHandler,
            "spaces.drive.links.resume": deniedHandler,
            "spaces.drive.links.stop": deniedHandler,
            "spaces.drive.conflicts.resolve": deniedHandler,
            "spaces.comments.create": deniedHandler,
            "spaces.comments.reply": deniedHandler,
            "spaces.comments.edit": deniedHandler,
            "spaces.comments.delete": deniedHandler,
            "spaces.comments.resolve": deniedHandler,
            "spaces.comments.reopen": deniedHandler,
            "spaces.pins.add": deniedHandler,
            "spaces.pins.remove": deniedHandler,
            "spaces.recents.record": deniedHandler,
            "spaces.assets.upload.create": deniedHandler,
            "spaces.assets.upload.finalize": deniedHandler,
            "spaces.create": deniedHandler,
            "spaces.rename": deniedHandler,
            "spaces.setDefault": deniedHandler,
            "spaces.pages.create": deniedHandler,
            "spaces.pages.update": deniedHandler,
            "spaces.pages.duplicate": deniedHandler,
            "spaces.templates.set": deniedHandler,
            "spaces.blocks.apply": deniedHandler,
            "spaces.blocks.unsync": deniedHandler,
            "spaces.blocks.append": deniedHandler,
            "spaces.pages.restoreRevision": deniedHandler,
            "spaces.pages.createChild": deniedHandler,
            "spaces.pages.move": deniedHandler,
            "spaces.blocks.move": deniedHandler,
            "spaces.pages.trash": deniedHandler,
            "spaces.pages.restore": deniedHandler,
            "spaces.pages.permanentlyDelete": deniedHandler,
            "spaces.databases.create": deniedHandler,
            "spaces.databases.update": deniedHandler,
            "spaces.databases.dataSources.create": deniedHandler,
            "spaces.databases.dataSources.update": deniedHandler,
            "spaces.databases.dataSources.delete": deniedHandler,
            "spaces.databases.schema.update": deniedHandler,
            "spaces.databases.views.create": deniedHandler,
            "spaces.databases.views.update": deniedHandler,
            "spaces.databases.views.delete": deniedHandler,
            "spaces.databases.rows.create": deniedHandler,
            "spaces.databases.rows.update": deniedHandler,
            "spaces.databases.rows.move": deniedHandler,
          }),
          RpcAuthorization.layer([AuthOrchestrationReadScope]),
        ),
      ),
    );
    const common = {
      environmentId: EnvironmentId.make("authorization"),
      mutationId: C.SpaceMutationId.make("write"),
      receiptEpoch: C.SpaceReceiptEpoch.make("epoch"),
    };
    const spaceId = C.SpaceId.make("space");
    const pageId = C.SpacePageId.make("page");
    for (const call of [
      client[WS_METHODS.spacesAssetsUploadCreate]({
        environmentId: common.environmentId,
        requestId: "upload",
        expectedBytes: 1,
        mediaKind: "pdf",
        mimeType: "application/pdf",
        name: "report.pdf",
      }),
      client[WS_METHODS.spacesAssetsUploadFinalize]({
        environmentId: common.environmentId,
        uploadId: C.SpaceAssetUploadId.make("upload"),
      }),
      client[WS_METHODS.spacesCreate]({ ...common, title: "" }),
      client[WS_METHODS.spacesDatabasesCreate]({ ...common, spaceId, title: "" }),
      client[WS_METHODS.spacesDatabasesUpdate]({
        ...common,
        databaseId: C.SpaceDatabaseId.make("database"),
      }),
      client[WS_METHODS.spacesDatabasesDataSourcesCreate]({
        ...common,
        databaseId: C.SpaceDatabaseId.make("database"),
        name: "",
      }),
      client[WS_METHODS.spacesDatabasesDataSourcesUpdate]({
        ...common,
        dataSourceId: C.SpaceDataSourceId.make("source"),
      }),
      client[WS_METHODS.spacesDatabasesSchemaUpdate]({
        ...common,
        dataSourceId: C.SpaceDataSourceId.make("source"),
        operations: [],
      }),
      client[WS_METHODS.spacesDatabasesViewsCreate]({
        ...common,
        dataSourceId: C.SpaceDataSourceId.make("source"),
        name: "",
        type: "table",
      }),
      client[WS_METHODS.spacesDatabasesViewsUpdate]({
        ...common,
        viewId: C.SpaceViewId.make("view"),
      }),
      client[WS_METHODS.spacesDatabasesRowsCreate]({
        ...common,
        dataSourceId: C.SpaceDataSourceId.make("source"),
        rows: [],
      }),
      client[WS_METHODS.spacesDatabasesRowsUpdate]({
        ...common,
        dataSourceId: C.SpaceDataSourceId.make("source"),
        rows: [],
      }),
      client[WS_METHODS.spacesDatabasesDataSourcesDelete]({
        ...common,
        dataSourceId: C.SpaceDataSourceId.make("source"),
      }),
      client[WS_METHODS.spacesDatabasesViewsDelete]({
        ...common,
        viewId: C.SpaceViewId.make("view"),
      }),
      client[WS_METHODS.spacesDatabasesRowsMove]({
        ...common,
        dataSourceId: C.SpaceDataSourceId.make("source"),
        pageIds: [pageId],
        beforeRowId: null,
      }),
      client[WS_METHODS.spacesRename]({ ...common, spaceId, baseRevision: 0, title: "" }),
      client[WS_METHODS.spacesSetDefault]({
        ...common,
        spaceId,
        baseRevision: 0,
        defaultSpaceId: spaceId,
        baseDefaultRevision: 0,
      }),
      client[WS_METHODS.spacesPagesCreate]({
        ...common,
        spaceId,
        baseRootOrderRevision: 0,
        title: "",
      }),
      client[WS_METHODS.spacesPinsAdd]({ environmentId: common.environmentId, pageId }),
      client[WS_METHODS.spacesPinsRemove]({ environmentId: common.environmentId, pageId }),
      client[WS_METHODS.spacesRecentsRecord]({ environmentId: common.environmentId, pageId }),
      client[WS_METHODS.spacesPagesUpdate]({ ...common, pageId, baseRevision: 0, title: "" }),
      client[WS_METHODS.spacesPagesDuplicate]({ ...common, pageId, includeSubpages: false }),
      client[WS_METHODS.spacesTemplatesSet]({
        environmentId: common.environmentId,
        pageId,
        template: true,
      }),
      client[WS_METHODS.spacesPagesCreateChild]({
        ...common,
        title: "",
        placement: { pageId, parentId: null, beforeBlockId: null },
        guards: { pages: [], roots: [] },
      }),
      client[WS_METHODS.spacesPagesMove]({
        ...common,
        pageId,
        destination: { kind: "root", spaceId, beforePageId: null },
        guards: { pages: [], roots: [] },
      }),
      client[WS_METHODS.spacesBlocksMove]({
        ...common,
        sourcePageId: pageId,
        blockIds: [C.SpaceBlockId.make("block")],
        destination: { pageId, parentId: null, beforeBlockId: null },
        guards: { pages: [], roots: [] },
      }),
      client[WS_METHODS.spacesPagesTrash]({ ...common, pageId, guards: { pages: [], roots: [] } }),
      client[WS_METHODS.spacesPagesRestore]({
        ...common,
        pageId,
        guards: { pages: [], roots: [] },
      }),
      client[WS_METHODS.spacesPagesPermanentlyDelete]({
        ...common,
        pageId,
        guards: { pages: [], roots: [] },
      }),
      client[WS_METHODS.spacesBlocksApply]({
        ...common,
        pageId,
        baseRevision: 0,
        generation: 0,
        mutations: [],
      }),
      client[WS_METHODS.spacesBlocksUnsync]({
        ...common,
        sourceBlockId: C.SpaceBlockId.make("block"),
      }),
      client[WS_METHODS.spacesBlocksAppend]({
        ...common,
        pageId,
        blocks: [
          {
            id: C.SpaceBlockId.make("block"),
            parentId: null,
            order: "0".repeat(32),
            type: "paragraph",
            version: 1,
            content: { runs: [] },
          },
        ],
      }),
      client[WS_METHODS.spacesPagesRestoreRevision]({
        ...common,
        pageId,
        revision: 0,
        expectedRevision: 1,
      }),
      client[WS_METHODS.spacesCommentsCreate]({
        ...common,
        pageId,
        blockId: C.SpaceBlockId.make("block"),
        anchor: { kind: "block" },
        body: [{ text: "x", marks: [] }],
      }),
      client[WS_METHODS.spacesCommentsReply]({
        ...common,
        commentThreadId: C.SpaceCommentThreadId.make("thread"),
        body: [{ text: "x", marks: [] }],
      }),
      client[WS_METHODS.spacesCommentsEdit]({
        ...common,
        commentId: C.SpaceCommentId.make("comment"),
        body: [{ text: "x", marks: [] }],
      }),
      client[WS_METHODS.spacesCommentsDelete]({
        ...common,
        commentId: C.SpaceCommentId.make("comment"),
      }),
      client[WS_METHODS.spacesCommentsResolve]({
        ...common,
        commentThreadId: C.SpaceCommentThreadId.make("thread"),
      }),
      client[WS_METHODS.spacesCommentsReopen]({
        ...common,
        commentThreadId: C.SpaceCommentThreadId.make("thread"),
      }),
      client[WS_METHODS.spacesDriveImportSubmitCallback]({
        environmentId: common.environmentId,
        attemptId: C.SpaceDriveAttemptId.make("attempt"),
        callbackUrl: "http://127.0.0.1/?code=code&state=state",
      }),
      client[WS_METHODS.spacesDriveLinksSyncNow]({ environmentId: common.environmentId, pageId }),
      client[WS_METHODS.spacesDriveLinksPause]({ environmentId: common.environmentId, pageId }),
      client[WS_METHODS.spacesDriveLinksResume]({ environmentId: common.environmentId, pageId }),
      client[WS_METHODS.spacesDriveLinksStop]({ environmentId: common.environmentId, pageId }),
    ] as ReadonlyArray<
      Effect.Effect<
        unknown,
        C.SpaceServiceError | import("@t2code/contracts/auth").EnvironmentAuthorizationError
      >
    >) {
      const failure = yield* call.pipe(
        Effect.match({ onFailure: (error) => error, onSuccess: () => null }),
      );
      expect(failure).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
    }
    expect(handled).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("keeps Spaces reads behind read scope even for operate-only clients", () =>
  Effect.gen(function* () {
    let handled = 0;
    const deniedHandler = () =>
      Effect.sync(() => {
        handled++;
      }).pipe(Effect.andThen(Effect.fail(new C.SpaceValidationError({ reason: "invalid_input" }))));
    const group = SpacesRpc.group.omit(
      WS_METHODS.spacesCreate,
      WS_METHODS.spacesRename,
      WS_METHODS.spacesSetDefault,
      WS_METHODS.spacesPinsAdd,
      WS_METHODS.spacesPinsRemove,
      WS_METHODS.spacesRecentsRecord,
      WS_METHODS.spacesPagesCreate,
      WS_METHODS.spacesPagesUpdate,
      WS_METHODS.spacesPagesDuplicate,
      WS_METHODS.spacesTemplatesSet,
      WS_METHODS.spacesBlocksApply,
      WS_METHODS.spacesBlocksUnsync,
      WS_METHODS.spacesBlocksAppend,
      WS_METHODS.spacesPagesRestoreRevision,
      WS_METHODS.spacesPagesCreateChild,
      WS_METHODS.spacesPagesMove,
      WS_METHODS.spacesBlocksMove,
      WS_METHODS.spacesPagesTrash,
      WS_METHODS.spacesPagesRestore,
      WS_METHODS.spacesPagesPermanentlyDelete,
      WS_METHODS.spacesAssetsUploadCreate,
      WS_METHODS.spacesAssetsUploadFinalize,
      WS_METHODS.spacesDatabasesCreate,
      WS_METHODS.spacesDatabasesUpdate,
      WS_METHODS.spacesDatabasesDataSourcesCreate,
      WS_METHODS.spacesDatabasesDataSourcesUpdate,
      WS_METHODS.spacesDatabasesDataSourcesDelete,
      WS_METHODS.spacesDatabasesSchemaUpdate,
      WS_METHODS.spacesDatabasesViewsCreate,
      WS_METHODS.spacesDatabasesViewsUpdate,
      WS_METHODS.spacesDatabasesViewsDelete,
      WS_METHODS.spacesDatabasesRowsCreate,
      WS_METHODS.spacesDatabasesRowsUpdate,
      WS_METHODS.spacesDatabasesRowsMove,
      WS_METHODS.spacesCommentsCreate,
      WS_METHODS.spacesCommentsReply,
      WS_METHODS.spacesCommentsEdit,
      WS_METHODS.spacesCommentsDelete,
      WS_METHODS.spacesCommentsResolve,
      WS_METHODS.spacesCommentsReopen,
      WS_METHODS.spacesDriveImportStart,
      WS_METHODS.spacesDriveImportSubmitCallback,
      WS_METHODS.spacesDriveLinksSyncNow,
      WS_METHODS.spacesDriveLinksPause,
      WS_METHODS.spacesDriveLinksResume,
      WS_METHODS.spacesDriveLinksStop,
      WS_METHODS.spacesDriveConflictsResolve,
      WS_METHODS.spacesDriveConfigureApp,
      WS_METHODS.spacesDriveClearApp,
      WS_METHODS.spacesDriveAccountsDisconnect,
    );
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          group.toLayer({
            "spaces.drive.status": deniedHandler,
            "spaces.drive.conflicts.list": deniedHandler,
            "spaces.drive.links.subscribe": () => Stream.fromEffect(deniedHandler()),
            "spaces.comments.list": deniedHandler,
            "spaces.assets.get": deniedHandler,
            "spaces.assets.list": deniedHandler,
            "spaces.assets.upload.get": deniedHandler,
            "spaces.list": deniedHandler,
            "spaces.pages.list": deniedHandler,
            "spaces.pages.listAll": deniedHandler,
            "spaces.pins.list": deniedHandler,
            "spaces.templates.list": deniedHandler,
            "spaces.recents.list": deniedHandler,
            "spaces.pages.get": deniedHandler,
            "spaces.pages.revisions": deniedHandler,
            "spaces.pages.backlinks": deniedHandler,
            "spaces.pages.revisionDiff": deniedHandler,
            "spaces.pageSessions.list": deniedHandler,
            "spaces.blocks.read": deniedHandler,
            "spaces.blocks.readSubtree": deniedHandler,
            "spaces.receipts.get": deniedHandler,
            "spaces.structure.inspect": deniedHandler,
            "spaces.references.resolve": deniedHandler,
            "spaces.trash.list": deniedHandler,
            "spaces.search": deniedHandler,
            "spaces.context.capture": deniedHandler,
            "spaces.databases.list": deniedHandler,
            "spaces.databases.get": deniedHandler,
            "spaces.databases.query": deniedHandler,
            "spaces.databases.rows.get": deniedHandler,
            "spaces.databases.rows.agentRuns": deniedHandler,
            "spaces.databases.subscribeChanges": () =>
              Stream.fromEffect(Effect.sync(() => void handled++)).pipe(Stream.drain),
            "spaces.pages.subscribeChanges": () =>
              Stream.fromEffect(Effect.sync(() => void handled++)).pipe(Stream.drain),
          }),
          RpcAuthorization.layer([AuthOrchestrationOperateScope]),
        ),
      ),
    );
    const environmentId = EnvironmentId.make("authorization");
    const pageId = C.SpacePageId.make("page");
    for (const call of [
      client[WS_METHODS.spacesAssetsGet]({ environmentId, assetId: C.SpaceAssetId.make("asset") }),
      client[WS_METHODS.spacesAssetsList]({ environmentId }),
      client[WS_METHODS.spacesAssetsUploadGet]({
        environmentId,
        uploadId: C.SpaceAssetUploadId.make("upload"),
      }),
      client[WS_METHODS.spacesList]({ environmentId }),
      client[WS_METHODS.spacesCommentsList]({ environmentId, pageId, status: "open" }),
      client[WS_METHODS.spacesDatabasesList]({ environmentId }),
      client[WS_METHODS.spacesDatabasesRowsAgentRuns]({
        environmentId,
        dataSourceId: C.SpaceDataSourceId.make("source"),
      }),
      client[WS_METHODS.spacesDatabasesGet]({
        environmentId,
        databaseId: C.SpaceDatabaseId.make("database"),
      }),
      client[WS_METHODS.spacesTrashList]({ environmentId }),
      client[WS_METHODS.spacesSearch]({ environmentId, query: "needle" }),
      client[WS_METHODS.spacesPagesList]({ environmentId, spaceId: C.SpaceId.make("space") }),
      client[WS_METHODS.spacesPagesListAll]({ environmentId }),
      client[WS_METHODS.spacesPinsList]({ environmentId }),
      client[WS_METHODS.spacesTemplatesList]({ environmentId }),
      client[WS_METHODS.spacesRecentsList]({ environmentId }),
      client[WS_METHODS.spacesPagesGet]({ environmentId, pageId }),
      client[WS_METHODS.spacesPagesRevisions]({ environmentId, pageId }),
      client[WS_METHODS.spacesPagesBacklinks]({ environmentId, pageId }),
      client[WS_METHODS.spacesPagesRevisionDiff]({ environmentId, pageId, fromRevision: 0 }),
      client[WS_METHODS.spacesPageSessionsList]({ environmentId, pageId }),
      client[WS_METHODS.spacesReferencesResolve]({
        environmentId,
        target: { kind: "page", pageId },
      }),
      client[WS_METHODS.spacesStructureInspect]({
        environmentId,
        target: { kind: "page", pageId },
      }),
      client[WS_METHODS.spacesBlocksRead]({ environmentId, pageId, revision: 0 }),
      client[WS_METHODS.spacesBlocksReadSubtree]({
        environmentId,
        blockId: C.SpaceBlockId.make("block"),
      }),
      client[WS_METHODS.spacesReceiptsGet]({
        request: {
          operation: "createSpace",
          input: {
            environmentId,
            mutationId: C.SpaceMutationId.make("write"),
            receiptEpoch: C.SpaceReceiptEpoch.make("epoch"),
            title: "",
          },
        },
      }),
      client[WS_METHODS.spacesDriveStatus]({ environmentId }),
      client[WS_METHODS.spacesDriveConflictsList]({ environmentId, pageId }),
    ] as ReadonlyArray<
      Effect.Effect<
        unknown,
        C.SpaceServiceError | import("@t2code/contracts/auth").EnvironmentAuthorizationError
      >
    >) {
      const failure = yield* call.pipe(
        Effect.match({ onFailure: (error) => error, onSuccess: () => null }),
      );
      expect(failure).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationReadScope,
      });
    }
    const subscription = yield* client[WS_METHODS.spacesDatabasesSubscribeChanges]({
      environmentId,
    }).pipe(Stream.runDrain, Effect.flip);
    expect(subscription).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    });
    const pageSubscription = yield* client[WS_METHODS.spacesPagesSubscribeChanges]({
      environmentId,
    }).pipe(Stream.runDrain, Effect.flip);
    expect(pageSubscription).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    });
    expect(handled).toBe(0);
  }).pipe(Effect.scoped),
);

it.effect("gates page share links: managing needs operate scope and viewing needs read scope", () =>
  Effect.gen(function* () {
    let handled = 0;
    const handler = () =>
      Effect.sync(() => {
        handled++;
        return {};
      });
    const group = RpcGroup.make(
      WsSpacesSharesCreateRpc,
      WsSpacesSharesStopRpc,
      WsSpacesSharesGetRpc,
      WsSpacesSharesSetResponsesRpc,
      WsSpacesFormLinksCreateRpc,
      WsSpacesFormLinksGetRpc,
      WsSpacesFormLinksStopRpc,
      WsSpacesCommentsDispatchRpc,
      WsSpacesAgentAskRpc,
      WsSpacesAgentRunRowRpc,
      WsSpacesDatabasesRowsAgentRunsRpc,
      WsSpacesBookmarksPreviewRpc,
    ).middleware(RpcScopeAuthorization);
    const clientWith = (
      scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
    ) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            group.toLayer({
              "spaces.shares.create": handler as never,
              "spaces.shares.stop": handler as never,
              "spaces.shares.get": handler as never,
              "spaces.shares.setResponses": handler as never,
              "spaces.formLinks.create": handler as never,
              "spaces.formLinks.get": handler as never,
              "spaces.formLinks.stop": handler as never,
              "spaces.comments.dispatch": handler as never,
              "spaces.agent.ask": handler as never,
              "spaces.agent.runRow": handler as never,
              "spaces.databases.rows.agentRuns": handler as never,
              "spaces.bookmarks.preview": handler as never,
            }),
            RpcAuthorization.layer([scope]),
          ),
        ),
      );
    const input = { pageId: C.SpacePageId.make("page"), acceptResponses: true };
    const formInput = {
      pageId: C.SpacePageId.make("page"),
      blockId: C.SpaceBlockId.make("block"),
      viewId: C.SpaceViewId.make("view"),
    };
    const denied = <A, E>(call: Effect.Effect<A, E>) =>
      call.pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => null }));

    const reader = yield* clientWith(AuthOrchestrationReadScope);
    const dispatchInput = {
      environmentId: "env",
      commentId: "comment",
      mode: "message",
      target: { kind: "thread", threadId: "thread" },
      creationSource: "web",
    } as never;
    const askInput = {
      environmentId: "env",
      requestId: "request",
      pageId: "page",
      prompt: "tighten this",
      mode: "edit",
      target: { kind: "thread", threadId: "thread" },
      creationSource: "web",
    } as never;
    for (const call of [
      reader[WS_METHODS.spacesSharesCreate](input),
      reader[WS_METHODS.spacesSharesStop](input),
      reader[WS_METHODS.spacesSharesSetResponses](input),
      reader[WS_METHODS.spacesFormLinksCreate](formInput),
      reader[WS_METHODS.spacesFormLinksStop](formInput),
    ]) {
      expect(yield* denied(call)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
    }
    expect(yield* denied(reader[WS_METHODS.spacesCommentsDispatch](dispatchInput))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationOperateScope,
    });
    expect(yield* denied(reader[WS_METHODS.spacesAgentAsk](askInput))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationOperateScope,
    });
    const runRowInput = {
      environmentId: "env",
      requestId: "request",
      dataSourceId: "source",
      pageId: "page",
      propertyId: "property",
      target: { kind: "thread", threadId: "thread" },
      creationSource: "web",
    } as never;
    const runsInput = { environmentId: "env", dataSourceId: "source" } as never;
    expect(yield* denied(reader[WS_METHODS.spacesAgentRunRow](runRowInput))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationOperateScope,
    });
    const previewInput = { environmentId: "env", url: "https://example.com/" } as never;
    expect(yield* denied(reader[WS_METHODS.spacesBookmarksPreview](previewInput))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationOperateScope,
    });
    const operator = yield* clientWith(AuthOrchestrationOperateScope);
    expect(yield* denied(operator[WS_METHODS.spacesSharesGet](input))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    });
    expect(yield* denied(operator[WS_METHODS.spacesFormLinksGet](formInput))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    });
    expect(
      yield* denied(operator[WS_METHODS.spacesDatabasesRowsAgentRuns](runsInput)),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthOrchestrationReadScope,
    });
    expect(handled).toBe(0);
    yield* reader[WS_METHODS.spacesDatabasesRowsAgentRuns](runsInput);
    yield* reader[WS_METHODS.spacesSharesGet](input);
    yield* reader[WS_METHODS.spacesFormLinksGet](formInput);
    yield* operator[WS_METHODS.spacesSharesCreate](input);
    yield* operator[WS_METHODS.spacesSharesStop](input);
    yield* operator[WS_METHODS.spacesSharesSetResponses](input);
    yield* operator[WS_METHODS.spacesFormLinksCreate](formInput);
    yield* operator[WS_METHODS.spacesFormLinksStop](formInput);
    yield* operator[WS_METHODS.spacesCommentsDispatch](dispatchInput);
    yield* operator[WS_METHODS.spacesAgentAsk](askInput);
    yield* operator[WS_METHODS.spacesAgentRunRow](runRowInput);
    yield* operator[WS_METHODS.spacesBookmarksPreview](previewInput);
    expect(handled).toBe(12);
  }).pipe(Effect.scoped),
);
