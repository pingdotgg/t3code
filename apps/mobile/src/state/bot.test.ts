import {
  DEFAULT_BOT_ICON,
  DEFAULT_BOT_NAME,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettings,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { Preferences } from "../persistence/mobile-preferences";

interface StubEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connectionState: string;
}

interface StubConfig {
  readonly environment: { readonly label: string };
  readonly settings: ServerSettings;
}

// state/bot only reads these atoms, so stub them with writable atoms. This keeps the unit test off
// the connection runtime (and React Native) behind the real modules.
vi.mock("./server", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return {
    environmentServerConfigsAtom: Atom.make(new Map<EnvironmentId, StubConfig>()),
    serverEnvironment: {
      botRouterOverview: () => Atom.make(AsyncResult.success(null)),
    },
  };
});
vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: { environmentsAtom: Atom.make<ReadonlyArray<StubEnvironment>>([]) },
  };
});
vi.mock("./preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success<Preferences>({})),
  };
});

import { reconcilePinnedBotTarget } from "../features/bot/bot.logic";
import { appAtomRegistry } from "./atom-registry";
import {
  activeBotEnabledAtom,
  activeBotIconAtom,
  activeBotNameAtom,
  activeBotPendingDecisionCount,
  activeBotTargetAtom,
  activeBotTargetsAtom,
  effectiveWorkspaceBotEnvironmentIdAtom,
  preferredBotEnvironmentIdAtom,
  setPreferredBotEnvironmentId,
  syncWorkspaceBotEnvironmentId,
  workspaceBotEnvironmentIdAtom,
} from "./bot";
import { mobilePreferencesAtom } from "./preferences";
import { environmentServerConfigsAtom } from "./server";
import { workspaceConnections } from "./workspace";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

// The mocked atoms carry broader real types than these tests need; narrow them to the writable
// shape so seeding state stays type-safe.
const environmentsAtom = workspaceConnections.environmentsAtom as unknown as Atom.Writable<
  ReadonlyArray<StubEnvironment>
>;
const serverConfigsAtom = environmentServerConfigsAtom as unknown as Atom.Writable<
  ReadonlyMap<EnvironmentId, StubConfig>
>;
const preferencesAtom = mobilePreferencesAtom as unknown as Atom.Writable<
  AsyncResult.AsyncResult<Preferences, never>
>;

// Control atom without keepAlive: proves the registry's 0ms idle sweep really runs
// under these fake timers, so the preferred atom's survival is not a false positive.
const collectedAtom = Atom.make<EnvironmentId | null>(null);

function configFor(
  label: string,
  settings: Partial<Pick<ServerSettings, "botEnabled" | "botName" | "botIcon">>,
): StubConfig {
  return {
    environment: { label },
    settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
  };
}

function setEnvironments(environments: ReadonlyArray<StubEnvironment>): void {
  appAtomRegistry.set(environmentsAtom, environments);
}

function setConfigs(configs: ReadonlyArray<readonly [EnvironmentId, StubConfig]>): void {
  appAtomRegistry.set(serverConfigsAtom, new Map(configs));
}

function setPersistedFilter(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(
    preferencesAtom,
    AsyncResult.success<Preferences>({
      threadListFilters: { environmentId, projectKey: null },
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.runAllTimers();
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  appAtomRegistry.set(workspaceBotEnvironmentIdAtom, undefined);
  appAtomRegistry.set(preferencesAtom, AsyncResult.success<Preferences>({}));
  appAtomRegistry.set(serverConfigsAtom, new Map());
  appAtomRegistry.set(environmentsAtom, []);
});

afterEach(() => {
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  appAtomRegistry.set(workspaceBotEnvironmentIdAtom, undefined);
  vi.runAllTimers();
  vi.useRealTimers();
});

it("keeps the preferred environment across the idle sweep with no subscriber", () => {
  setPreferredBotEnvironmentId(envB);
  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);

  // The registry removes unused nodes from a 0ms macro task; keepAlive must opt out.
  vi.runAllTimers();

  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);
});

it("keeps the preferred environment after a subscriber mounts and then unmounts", () => {
  setPreferredBotEnvironmentId(envB);
  // Mounting the Bot screen subscribes to the shared registry atom.
  const unmount = appAtomRegistry.mount(preferredBotEnvironmentIdAtom);
  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);

  // Leaving the Bot page unsubscribes; the idle sweep must not reset the selection.
  unmount();
  vi.runAllTimers();

  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBe(envB);
});

it("keeps the workspace environment across the idle sweep with no subscriber", () => {
  syncWorkspaceBotEnvironmentId(envB);
  expect(appAtomRegistry.get(workspaceBotEnvironmentIdAtom)).toBe(envB);

  vi.runAllTimers();

  expect(appAtomRegistry.get(workspaceBotEnvironmentIdAtom)).toBe(envB);
});

it("resets an atom without keepAlive, proving the idle sweep is active", () => {
  appAtomRegistry.set(collectedAtom, envA);
  expect(appAtomRegistry.get(collectedAtom)).toBe(envA);

  vi.runAllTimers();

  expect(appAtomRegistry.get(collectedAtom)).toBeNull();
});

it("adopts the persisted Home environment filter on cold start", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  setPersistedFilter(envB);

  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("七喜");
  expect(appAtomRegistry.get(activeBotIconAtom)).toBe("cat");
});

it("releases the Bot screen's fallback once the persisted filter finishes loading", () => {
  appAtomRegistry.set(preferencesAtom, AsyncResult.initial<Preferences, never>());
  expect(appAtomRegistry.get(effectiveWorkspaceBotEnvironmentIdAtom)).toBeUndefined();

  setPersistedFilter(envB);
  expect(appAtomRegistry.get(effectiveWorkspaceBotEnvironmentIdAtom)).toBe(envB);

  // A live Home filter keeps winning over the persisted one, including "all environments".
  syncWorkspaceBotEnvironmentId(envA);
  expect(appAtomRegistry.get(effectiveWorkspaceBotEnvironmentIdAtom)).toBe(envA);
  syncWorkspaceBotEnvironmentId(null);
  expect(appAtomRegistry.get(effectiveWorkspaceBotEnvironmentIdAtom)).toBeNull();
});

it("moves the cold-start Bot target to the persisted environment after preferences load", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  appAtomRegistry.set(preferencesAtom, AsyncResult.initial<Preferences, never>());
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);

  setPersistedFilter(envB);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);
});

it("falls back to another Bot environment when the filter is cleared, ignoring a stale preference", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  // The persisted filter still names envB while the asynchronous save of "all environments" has
  // not landed yet.
  setPersistedFilter(envB);

  syncWorkspaceBotEnvironmentId(null);

  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("哈基米");
  expect(appAtomRegistry.get(activeBotIconAtom)).toBe("paw");
});

it("does not flash the stale Bot environment when the filter selects one with Bot disabled", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
    { environmentId: envC, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
    [envC, configFor("无 Bot", { botEnabled: false })],
  ]);
  setPersistedFilter(envB);

  syncWorkspaceBotEnvironmentId(envC);

  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("哈基米");
});

it("lets an explicit Bot override win, then degrades to the workspace environment", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  setPersistedFilter(envA);

  syncWorkspaceBotEnvironmentId(envB);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);

  setPreferredBotEnvironmentId(envA);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);

  // Transient reconnects keep the selected Bot instead of bouncing to another host.
  setEnvironments([
    { environmentId: envA, connectionState: "reconnecting" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("哈基米");

  // envA drops offline: the override no longer qualifies and the workspace environment takes over.
  setEnvironments([
    { environmentId: envA, connectionState: "offline" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe("七喜");

  // envA returns but has Bot disabled: the stale override still must not point the tab at it.
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: false })],
    [envB, configFor("七喜", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);

  // Switching the Home filter clears the manual override.
  syncWorkspaceBotEnvironmentId(envB);
  expect(appAtomRegistry.get(preferredBotEnvironmentIdAtom)).toBeNull();
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);
});

it("lists only connected environments with Bot enabled", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connected" },
    { environmentId: envC, connectionState: "connecting" },
  ]);
  setConfigs([
    [envA, configFor("哈基米", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("七喜", { botEnabled: false })],
    [envC, configFor("未连接", { botEnabled: true, botName: "未连接" })],
  ]);

  expect(appAtomRegistry.get(activeBotTargetsAtom).map((target) => target.environmentId)).toEqual([
    envA,
  ]);
});

it("reports the default bot name, icon and disabled state when no Bot is configured", () => {
  setEnvironments([
    { environmentId: envA, connectionState: "connected" },
    { environmentId: envB, connectionState: "connecting" },
  ]);
  setConfigs([
    [envA, configFor("无 Bot", { botEnabled: false })],
    [envB, configFor("未连接", { botEnabled: false })],
  ]);

  expect(appAtomRegistry.get(activeBotTargetsAtom)).toEqual([]);
  expect(appAtomRegistry.get(activeBotTargetAtom)).toBeNull();
  expect(appAtomRegistry.get(activeBotEnabledAtom)).toBe(false);
  expect(appAtomRegistry.get(activeBotNameAtom)).toBe(DEFAULT_BOT_NAME);
  expect(appAtomRegistry.get(activeBotIconAtom)).toBe(DEFAULT_BOT_ICON);
});

it("keeps the configured Bot target while its environment is disconnected", () => {
  for (const connectionState of ["disconnected", "offline", "error", "connecting"]) {
    setEnvironments([{ environmentId: envA, connectionState }]);
    setConfigs([
      [envA, configFor("Gmac", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    ]);

    expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId, connectionState).toBe(envA);
    expect(appAtomRegistry.get(activeBotEnabledAtom), connectionState).toBe(true);
    expect(appAtomRegistry.get(activeBotNameAtom), connectionState).toBe("哈基米");
  }
});

it("keeps a disconnected preferred target over another configured host only after live targets", () => {
  setConfigs([
    [envA, configFor("Gmac", { botEnabled: true, botName: "哈基米", botIcon: "paw" })],
    [envB, configFor("Gmac Air", { botEnabled: true, botName: "七喜", botIcon: "cat" })],
  ]);
  setPreferredBotEnvironmentId(envA);

  // Another host connecting wins over the offline override, matching the live-first priority.
  setEnvironments([
    { environmentId: envA, connectionState: "offline" },
    { environmentId: envB, connectionState: "reconnecting" },
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envB);

  // With every host offline the preferred one stays selected instead of dropping the Bot tab.
  setEnvironments([
    { environmentId: envA, connectionState: "offline" },
    { environmentId: envB, connectionState: "error" },
  ]);
  expect(appAtomRegistry.get(activeBotTargetAtom)?.environmentId).toBe(envA);
  expect(appAtomRegistry.get(activeBotEnabledAtom)).toBe(true);
});

it("keeps an open Bot screen pinned across disconnects and other hosts reconnecting", () => {
  const qixi = {
    environmentId: envB,
    label: "Gmac Air",
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "七喜" },
  };
  const hajimi = {
    environmentId: envA,
    label: "Gmac",
    settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: true, botName: "哈基米" },
  };

  // Gmac Air drops offline while Gmac is online: stay on 七喜.
  expect(
    reconcilePinnedBotTarget({
      pinned: qixi,
      pinnedEnvironment: { present: true, connectionState: "offline", config: undefined },
      activeTarget: hajimi,
      explicitTarget: null,
      selectionChanged: false,
    }),
  ).toBe(qixi);

  // Explicit user switch moves to 哈基米.
  expect(
    reconcilePinnedBotTarget({
      pinned: qixi,
      pinnedEnvironment: {
        present: true,
        connectionState: "connected",
        config: { environment: { label: "Gmac Air" }, settings: qixi.settings },
      },
      activeTarget: hajimi,
      explicitTarget: hajimi,
      selectionChanged: true,
    }),
  ).toBe(hajimi);

  // Removing the environment or disabling Bot while connected releases the pin.
  expect(
    reconcilePinnedBotTarget({
      pinned: qixi,
      pinnedEnvironment: { present: false, connectionState: null, config: undefined },
      activeTarget: hajimi,
      explicitTarget: null,
      selectionChanged: false,
    }),
  ).toBe(hajimi);
  expect(
    reconcilePinnedBotTarget({
      pinned: qixi,
      pinnedEnvironment: {
        present: true,
        connectionState: "connected",
        config: {
          environment: { label: "Gmac Air" },
          settings: { ...DEFAULT_SERVER_SETTINGS, botEnabled: false },
        },
      },
      activeTarget: hajimi,
      explicitTarget: null,
      selectionChanged: false,
    }),
  ).toBe(hajimi);
});

it("activeBotPendingDecisionCount counts only unresolved decision blockers, not updates", () => {
  expect(activeBotPendingDecisionCount(null)).toBe(0);
  expect(
    activeBotPendingDecisionCount({
      inboxItems: [
        {
          id: "approval:1",
          kind: "approval",
          resolvedAt: null,
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "mention:1",
          kind: "mention",
          resolvedAt: null,
          createdAt: "2026-01-01T00:00:00Z",
        },
        {
          id: "approval:2",
          kind: "approval",
          resolvedAt: "2026-01-02T00:00:00Z",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    } as never),
  ).toBe(1);
});
