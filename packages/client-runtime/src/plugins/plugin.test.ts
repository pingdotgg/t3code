import { describe, expect, it } from "@effect/vitest";
import {
  type AuthSessionState,
  AuthSettingsWriteScope,
  EnvironmentId,
  type PluginDescriptor,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import { PLUGIN_BRIDGE_CHANNEL, PLUGIN_BRIDGE_VERSION } from "@t3tools/shared/pluginBridge";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "../state/environmentServers.ts";
import { runAtomCommand } from "../state/runtime.ts";
import { createServerEnvironmentAtoms } from "../state/server.ts";
import { createEnvironmentSessionAtoms } from "../state/session.ts";
import {
  collectEnabledPluginEditors,
  collectEnabledPluginPanels,
  findPluginPanel,
  mergeServerExternalEditors,
  pluginAssetResource,
} from "./catalog.ts";
import { makePluginPanelHost } from "./host.ts";

const PLUGINS: ReadonlyArray<PluginDescriptor> = [
  {
    id: "rscode-tools",
    name: "RSCode Tools",
    version: "0.1.0",
    enabled: true,
    permissions: ["context:read", "notifications"],
    editors: [
      {
        pluginId: "rscode-tools",
        id: "rscode",
        label: "RSCode",
        commands: ["rscode"],
        launchStyle: "goto",
        remoteScheme: "rscode",
      },
    ],
    panels: [
      {
        pluginId: "rscode-tools",
        id: "inspector",
        title: "Inspector",
        location: "right-panel",
        entry: "ui/index.html",
      },
    ],
  },
  {
    id: "disabled-plugin",
    name: "Disabled",
    version: "0.1.0",
    enabled: false,
    permissions: [],
    editors: [
      {
        pluginId: "disabled-plugin",
        id: "disabled-ed",
        label: "Disabled Editor",
        commands: ["disabled-ed"],
        launchStyle: "direct-path",
      },
    ],
    panels: [
      {
        pluginId: "disabled-plugin",
        id: "hidden",
        title: "Hidden",
        location: "sidebar",
        entry: "ui/hidden.html",
      },
    ],
  },
];

describe("plugin catalog helpers", () => {
  it("filters enabled plugin panels and editors and builds asset resources", () => {
    expect(collectEnabledPluginPanels(PLUGINS)).toHaveLength(1);
    expect(collectEnabledPluginPanels(PLUGINS, "sidebar")).toEqual([]);
    expect(collectEnabledPluginPanels(PLUGINS, "right-panel")[0]?.id).toBe("inspector");
    expect(collectEnabledPluginEditors(PLUGINS).map((e) => e.id)).toEqual(["rscode"]);
    expect(findPluginPanel(PLUGINS, "disabled-plugin", "hidden")).toBeUndefined();
    expect(findPluginPanel(PLUGINS, "rscode-tools", "inspector")?.panel.entry).toBe(
      "ui/index.html",
    );

    const merged = mergeServerExternalEditors({
      pluginEditors: PLUGINS[0]?.editors,
    });
    expect(merged.some((editor) => editor.id === "vscode")).toBe(true);
    expect(merged.some((editor) => editor.id === "rscode")).toBe(true);

    expect(pluginAssetResource("rscode-tools", "ui/index.html")).toEqual({
      _tag: "plugin-asset",
      pluginId: "rscode-tools",
      path: "ui/index.html",
    });
  });
});

describe("plugin panel host bridge", () => {
  it("enforces granted permissions, filters context notifications, handles storage, and stops on dispose", async () => {
    const sent: Array<unknown> = [];
    const toasts: Array<string> = [];
    const host = makePluginPanelHost({
      pluginId: "rscode-tools",
      panelId: "inspector",
      grantedPermissions: ["notifications", "storage"],
      post: (msg) => sent.push(msg),
      getTheme: () => ({ theme: "dark" }),
      getContext: () => ({
        environmentId: "env-1",
        projectId: "proj-1",
        threadId: "thread-1",
        theme: "dark",
      }),
      showToast: ({ message }) => {
        toasts.push(message);
      },
    });

    await host.onMessage({
      channel: PLUGIN_BRIDGE_CHANNEL,
      version: PLUGIN_BRIDGE_VERSION,
      kind: "request",
      id: "1",
      method: "getContext",
    });
    expect(sent.at(-1)).toMatchObject({
      id: "1",
      ok: false,
      error: { code: "PERMISSION_DENIED", missingPermission: "context:read" },
    });

    await host.onMessage({
      channel: PLUGIN_BRIDGE_CHANNEL,
      version: PLUGIN_BRIDGE_VERSION,
      kind: "request",
      id: "2",
      method: "showToast",
      params: { message: "Saved" },
    });
    expect(toasts).toEqual(["Saved"]);
    expect(sent.at(-1)).toMatchObject({ id: "2", ok: true, result: { shown: true } });

    await host.onMessage({
      channel: PLUGIN_BRIDGE_CHANNEL,
      version: PLUGIN_BRIDGE_VERSION,
      kind: "request",
      id: "3",
      method: "storageSet",
      params: { key: "view", value: "compact" },
    });
    await host.onMessage({
      channel: PLUGIN_BRIDGE_CHANNEL,
      version: PLUGIN_BRIDGE_VERSION,
      kind: "request",
      id: "4",
      method: "storageGet",
      params: { key: "view" },
    });
    expect(sent.at(-1)).toMatchObject({ id: "4", ok: true, result: { value: "compact" } });

    // Without context:read, notifyContextChanged neither leaks context nor duplicates themeChanged.
    const countBeforeContext = sent.length;
    host.notifyContextChanged({
      environmentId: "env-1",
      projectCwd: "/secret/repo",
      theme: "light",
    });
    expect(sent).toHaveLength(countBeforeContext);

    const countBeforeDispose = sent.length;
    host.dispose();
    host.notifyThemeChanged({ theme: "dark" });
    expect(sent).toHaveLength(countBeforeDispose);
  });

  it("gates sendPrompt on client orchestration:operate permission", async () => {
    const sent: Array<unknown> = [];
    const host = makePluginPanelHost({
      pluginId: "rscode-tools",
      panelId: "inspector",
      grantedPermissions: ["threads:sendPrompt"],
      post: (msg) => sent.push(msg),
      getTheme: () => ({ theme: "dark" }),
      getContext: () => ({ environmentId: "env-1", theme: "dark" }),
      canOperateOrchestration: () => false,
      sendPrompt: () => {
        throw new Error("Should not execute");
      },
    });

    await host.onMessage({
      channel: PLUGIN_BRIDGE_CHANNEL,
      version: PLUGIN_BRIDGE_VERSION,
      kind: "request",
      id: "p-1",
      method: "sendPrompt",
      params: { text: "hello" },
    });
    expect(sent.at(-1)).toMatchObject({
      id: "p-1",
      ok: false,
      error: { code: "PERMISSION_DENIED" },
    });
  });
});

describe("server plugin atoms & toggle command", () => {
  it.effect("exposes merged plugin/editor/panel atoms and guards setPluginEnabled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment-plugins");
        const target = new PrimaryConnectionTarget({
          environmentId,
          label: "Plugins Env",
          httpBaseUrl: "https://plugins.example.test",
          wsBaseUrl: "wss://plugins.example.test",
        });
        const prepared: PreparedConnection = {
          environmentId,
          label: target.label,
          httpBaseUrl: "https://plugins.example.test",
          socketUrl: "wss://plugins.example.test/ws",
          httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
          target,
        };
        const calls: Array<{ pluginId: string; enabled: boolean }> = [];
        let allowSettingsWrite = false;
        const client = {
          [WS_METHODS.serverSetPluginEnabled]: (input: { pluginId: string; enabled: boolean }) => {
            calls.push(input);
            return Effect.succeed(input);
          },
          [WS_METHODS.subscribeServerConfig]: () => Stream.never,
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connected",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(
            Option.some({
              client,
              initialConfig: Effect.never,
              subscribeServerConfig: () => Stream.never,
              ready: Effect.void,
              probe: Effect.void,
              inboundFrames: Effect.succeed(0),
              awaitingReply: Effect.succeed(false),
              closed: Effect.never,
            } as RpcSession),
          ),
          prepared: yield* SubscriptionRef.make(Option.some(prepared)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        type Environments = EnvironmentRegistry.EnvironmentRegistry["Service"];
        const run: Environments["run"] = (_envId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const runStream: Environments["runStream"] = (_envId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environments = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          runStream,
          followStream: runStream,
          stateChanges: () => Stream.never,
          retryNow: () => Effect.void,
        } as unknown as Environments);
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
            Layer.succeed(EnvironmentServers.EnvironmentServers, {
              subscription: { runtimePlugins: true },
              projection: () => Stream.never,
              config: () => Stream.never,
              lifecycle: () => Stream.never,
              workspaceSnapshots: () => Stream.never,
              skillMentions: () => Stream.never,
            } as unknown as EnvironmentServers.EnvironmentServers["Service"]),
            Layer.succeed(Persistence.EnvironmentCacheStore, {
              loadServerConfig: () => Effect.succeedNone,
            } as unknown as Persistence.EnvironmentCacheStore["Service"]),
            RpcHttp.layerRemoteHttpClient(async () =>
              Response.json({
                authenticated: true,
                auth: {
                  policy: "remote-reachable",
                  bootstrapMethods: [],
                  sessionMethods: [],
                  sessionCookieName: "t3_session",
                },
                scopes: allowSettingsWrite ? [AuthSettingsWriteScope] : ["orchestration:read"],
              } satisfies AuthSessionState),
            ),
            Layer.succeed(Clock.Clock, yield* Clock.Clock),
          ),
        );
        const configAtom = Atom.make<ServerConfig | null>({
          availableEditors: ["zed", "rscode"],
          providers: [],
          plugins: PLUGINS,
          pluginEditors: PLUGINS[0]?.editors,
          pluginDiagnostics: [],
          settings: {},
          environment: { environmentId, capabilities: { runtimePlugins: true } },
        } as unknown as ServerConfig).pipe(Atom.keepAlive);

        const atoms = createServerEnvironmentAtoms(runtime, {
          initialConfigValueAtom: () => configAtom,
        });
        const registry = yield* Effect.acquireRelease(
          Effect.sync(() =>
            AtomRegistry.make({
              scheduleTask: (task) => {
                let cancelled = false;
                queueMicrotask(() => {
                  if (!cancelled) task();
                });
                return () => {
                  cancelled = true;
                };
              },
            }),
          ),
          (reg) => Effect.sync(() => reg.dispose()),
        );

        expect(registry.get(atoms.pluginsValueAtom(environmentId))).toHaveLength(2);
        expect(registry.get(atoms.pluginPanelsAtom(environmentId)).map((p) => p.id)).toEqual([
          "inspector",
        ]);
        expect(
          registry.get(atoms.externalEditorsAtom(environmentId)).some((e) => e.id === "rscode"),
        ).toBe(true);

        const denied = yield* Effect.promise(() =>
          runAtomCommand(registry, atoms.setPluginEnabled, {
            environmentId,
            input: { pluginId: "rscode-tools", enabled: false },
          }),
        );
        expect(denied._tag).toBe("Failure");
        expect(calls).toEqual([]);

        allowSettingsWrite = true;
        registry.refresh(createEnvironmentSessionAtoms(runtime).sessionStateAtom(environmentId));
        yield* Effect.yieldNow;

        const allowed = yield* Effect.promise(() =>
          runAtomCommand(registry, atoms.setPluginEnabled, {
            environmentId,
            input: { pluginId: "rscode-tools", enabled: false },
          }),
        );
        expect(allowed._tag).toBe("Success");
        if (allowed._tag === "Success") {
          expect(allowed.value).toEqual({ pluginId: "rscode-tools", enabled: false });
        }
        expect(calls).toEqual([{ pluginId: "rscode-tools", enabled: false }]);
      }),
    ),
  );
});
