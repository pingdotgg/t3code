import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type KeybindingRule,
  type ManagedPolicyUi,
  type ServerConfig,
} from "@t3tools/contracts";
import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  extractKeybindingOverrides,
} from "@t3tools/shared/keybindings";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  shouldSubscribeEnvironmentThemes,
  WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
} from "../connection/runtime";
import { configuredHostedAppUrl } from "../hostedPairing";
import { resolveShortcutCommand } from "../keybindings";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import {
  createProviderLastCheckedAtAtom,
  createShortcutKeybindingsAtom,
  globalEnvironmentIdAtom,
  latestProviderCheckedAt,
  primaryRelayTracingAllowedAtom,
  providerManualRefreshStampAtom,
  serverEnvironment,
  themeServerSettingsAtom,
} from "./server";
import { environmentSession } from "./session";

const PRIMARY = EnvironmentId.make("primary");
const A = EnvironmentId.make("a");
const B = EnvironmentId.make("b");

// The reporter's swap: Cmd+N opens a local thread instead of a regular one.
const SWAPPED: KeybindingRule[] = [{ key: "mod+n", command: "chat.newLocal" }];
const STALE: KeybindingRule[] = [{ key: "mod+n", command: "chat.newWithoutProject" }];

function config(
  rules: readonly KeybindingRule[],
  relayTracingAllowed?: boolean,
  ui?: ManagedPolicyUi,
) {
  return {
    keybindings: compileResolvedKeybindingsConfig(rules),
    providers: [],
    observability: { relayTracingAllowed },
    ...(ui ? { managedPolicy: { organization: "Example Corp", lockedSettings: [], ui } } : {}),
  } as unknown as ServerConfig;
}

function environment(phase: EnvironmentConnectionPhase, serverConfig: ServerConfig | null) {
  return { connection: { phase, error: null, traceId: null }, serverConfig };
}

type Environment = ReturnType<typeof environment>;

function makeHarness(input: {
  primaryEnvironmentId?: EnvironmentId | null;
  primaryConfig?: ServerConfig | null;
  environments?: ReadonlyArray<readonly [EnvironmentId, Environment]>;
}) {
  const primaryEnvironmentIdAtom = Atom.make(input.primaryEnvironmentId ?? null);
  const primaryConfigAtom = Atom.make(input.primaryConfig ?? null);
  const environmentsAtom = Atom.make<ReadonlyMap<EnvironmentId, Environment>>(
    new Map(input.environments ?? []),
  );
  const keybindingsAtom = createShortcutKeybindingsAtom({
    primaryEnvironmentIdAtom,
    primaryConfigAtom,
    environmentsAtom,
  });
  const registry = AtomRegistry.make();
  registries.push(registry);
  // Keep the atom mounted, like the shortcut handlers do.
  registry.subscribe(keybindingsAtom, () => {});
  return {
    registry,
    primaryEnvironmentIdAtom,
    primaryConfigAtom,
    environmentsAtom,
    keybindings: () => registry.get(keybindingsAtom),
    cmdN: () =>
      resolveShortcutCommand(
        { key: "n", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        registry.get(keybindingsAtom),
        { platform: "MacIntel" },
      ),
  };
}

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

describe("createShortcutKeybindingsAtom", () => {
  it("updates shortcuts from the first connected, configured environment without a primary", () => {
    const harness = makeHarness({});
    const aConfig = config(STALE);
    const bConfig = config(SWAPPED);
    const edited = config([{ key: "mod+n", command: "sidebar.toggle" }]);
    expect(harness.cmdN()).toBe("chat.new");

    // One mounted consumer follows config loading, edits, disconnects and reconnects.
    for (const [a, b, command] of [
      [environment("offline", aConfig), environment("connected", bConfig), "chat.newLocal"],
      [environment("connected", null), environment("connected", bConfig), "chat.newLocal"],
      [
        environment("connected", aConfig),
        environment("connected", bConfig),
        "chat.newWithoutProject",
      ],
      [environment("connected", edited), environment("connected", bConfig), "sidebar.toggle"],
      [environment("offline", edited), environment("connected", bConfig), "chat.newLocal"],
      [environment("offline", edited), environment("offline", bConfig), "chat.new"],
      [environment("reconnecting", edited), environment("offline", bConfig), "chat.new"],
      [
        environment("connected", aConfig),
        environment("offline", bConfig),
        "chat.newWithoutProject",
      ],
    ] as const) {
      harness.registry.set(
        harness.environmentsAtom,
        new Map([
          [A, a],
          [B, b],
        ]),
      );
      expect(harness.cmdN()).toBe(command);
    }
  });

  it("uses the primary config or defaults until the primary is removed", () => {
    const harness = makeHarness({
      environments: [[B, environment("connected", config(SWAPPED))]],
    });
    expect(harness.cmdN()).toBe("chat.newLocal");

    harness.registry.set(harness.primaryEnvironmentIdAtom, PRIMARY);
    expect(harness.cmdN()).toBe("chat.new");

    harness.registry.set(harness.primaryConfigAtom, config(STALE));
    expect(harness.cmdN()).toBe("chat.newWithoutProject");

    harness.registry.set(harness.primaryConfigAtom, null);
    expect(harness.cmdN()).toBe("chat.new");

    harness.registry.set(harness.primaryEnvironmentIdAtom, null);
    expect(harness.cmdN()).toBe("chat.newLocal");
  });

  it("drops shortcuts for surfaces the managed policy hides", () => {
    const terminalOnCmdN: KeybindingRule[] = [{ key: "mod+n", command: "terminal.toggle" }];
    const harness = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: config(terminalOnCmdN),
    });
    expect(harness.cmdN()).toBe("terminal.toggle");

    harness.registry.set(
      harness.primaryConfigAtom,
      config(terminalOnCmdN, undefined, { hidden: ["dev"] }),
    );
    expect(harness.cmdN()).toBe("chat.new");

    harness.registry.set(
      harness.primaryConfigAtom,
      config(terminalOnCmdN, undefined, { hidden: ["git"] }),
    );
    expect(harness.cmdN()).toBe("terminal.toggle");
  });

  it("produces identical shortcuts for overrides-only defaults, custom bindings, and unbinds", () => {
    const emptyOverrides = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: config([]),
    });
    expect(emptyOverrides.keybindings()).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
    expect(emptyOverrides.cmdN()).toBe("chat.new");

    const unbindCmdN: KeybindingRule[] = [
      { key: "mod+n", command: "chat.new", when: "false" },
      { key: "mod+shift+o", command: "chat.new" },
    ];
    const resolvedFull = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "chat.new"),
      ...unbindCmdN,
    ]);
    const overrides = extractKeybindingOverrides(resolvedFull);
    expect(overrides).toHaveLength(2);
    const withUnbind = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: {
        ...config([]),
        keybindings: overrides,
      },
    });
    expect(withUnbind.cmdN()).toBeNull();
    expect(
      resolveShortcutCommand(
        { key: "o", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false },
        withUnbind.keybindings(),
        { platform: "MacIntel" },
      ),
    ).toBe("chat.new");

    // Re-declaring default `thread.steerQueuedMessage` rules after `composer.sendAlternate` preserves
    // both `Mod+Shift+Enter` and `Ctrl+Enter` steer precedence under `composerRequiresModifier`.
    const reorderedSteerFull = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "thread.steerQueuedMessage"),
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command === "thread.steerQueuedMessage"),
    ]);
    const extractedSteer = extractKeybindingOverrides(reorderedSteerFull);
    expect(extractedSteer).toBe(reorderedSteerFull);
    const withReorderedSteer = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: {
        ...config([]),
        keybindings: extractedSteer,
      },
    });
    for (const composerRequiresModifier of [false, true]) {
      for (const platform of ["MacIntel", "Win32"] as const) {
        const modifier = {
          metaKey: platform === "MacIntel",
          ctrlKey: platform !== "MacIntel",
        };
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: true, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: true, composerRequiresModifier },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: true, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: false, composerRequiresModifier },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: {
                composerFocus: true,
                editableFocus: true,
                composerEmpty: true,
                turnRunning: true,
                composerRequiresModifier,
              },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: {
                composerFocus: true,
                editableFocus: true,
                composerEmpty: false,
                turnRunning: true,
                composerRequiresModifier,
              },
            },
          ),
        ).toBe(
          platform === "MacIntel"
            ? "thread.steerQueuedMessage"
            : composerRequiresModifier
              ? null
              : "composer.sendAlternate",
        );
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: composerRequiresModifier, altKey: false },
            emptyOverrides.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: false, composerRequiresModifier },
            },
          ),
        ).toBe("composer.sendAndNextThread");
      }
    }
  });
});

it("clears relay tracing permission when the primary session ends", () => {
  const allowed = config([], true);
  const sessionConfig = Atom.make<ServerConfig | null>(allowed);
  using _session = vi
    .spyOn(environmentSession, "initialConfigValueAtom")
    .mockReturnValue(sessionConfig);
  // The previous session's config stream can retain its last live value across disconnect.
  const lastProjection = serverEnvironment.configProjection({ environmentId: PRIMARY, input: {} });
  const registry = AtomRegistry.make({
    initialValues: [
      [primaryEnvironmentIdAtom, PRIMARY],
      [
        lastProjection,
        AsyncResult.success({
          config: allowed,
          latestEvent: { type: "snapshot", config: allowed },
          source: "live",
        }),
      ],
    ],
  });
  registries.push(registry);
  const answers: Array<boolean | null> = [];
  registry.subscribe(primaryRelayTracingAllowedAtom, (answer) => answers.push(answer), {
    immediate: true,
  });

  registry.set(sessionConfig, null);
  registry.set(sessionConfig, config([], false));

  expect(answers).toEqual([true, null, false]);
});

// The hosted app has no local environment, so the company's default theme comes from the global one.
it("takes theme settings from a managed global environment when there is no local one", () => {
  const published = [{ id: "brand", name: "Brand", appearance: "dark" as const }];
  const hosted = {
    ...config([]),
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultTheme: "brand" },
    environmentThemes: published,
  } as unknown as ServerConfig;
  const themeSettings = (environmentConfig: ServerConfig) => {
    const registry = AtomRegistry.make({
      initialValues: [
        [globalEnvironmentIdAtom, A],
        [serverEnvironment.configValueAtom(A), environmentConfig],
      ],
    });
    registries.push(registry);
    return registry.get(themeServerSettingsAtom).defaultTheme;
  };
  // Without a policy the hosted app keeps upstream's own theme.
  expect(themeSettings(hosted)).toBe(DEFAULT_SERVER_SETTINGS.defaultTheme);
  const managed = { ...hosted, managedPolicy: { organization: "Acme", lockedSettings: [] } };
  expect(themeSettings(managed)).toBe("brand");
});

// Before sign-in the hosted Plana app has no environment, so it shows the policy a new organization starts with.
it("shows the starting policy in a Plana build until an environment's own policy arrives", async () => {
  vi.resetModules();
  vi.doMock("../plana/policyApiUrl", () => ({
    resolvePolicyApiUrl: () => "https://policy.example.com",
  }));
  const plana = await import("./server");
  const { primaryEnvironmentIdAtom: planaPrimaryAtom, localEnvironmentIdAtom: planaLocalAtom } =
    await import("./primaryEnvironment");
  vi.doUnmock("../plana/policyApiUrl");

  const signedOut = AtomRegistry.make();
  registries.push(signedOut);
  expect(signedOut.get(plana.globalUiPolicyAtom)).toMatchObject({
    appName: "Plana",
    logoUrl: "https://planasolutions.ai/favicon.svg",
  });
  expect(signedOut.get(plana.globalManagedPolicyAtom)?.clientSettings?.language?.value).toBe("sv");
  expect(signedOut.get(plana.themeServerSettingsAtom).defaultTheme).toBe("plana");
  expect(signedOut.get(plana.themeServerEnvironmentThemesAtom)?.map((theme) => theme.id)).toEqual([
    "plana",
  ]);

  const orgPolicy = {
    ...config([], undefined, { appName: "Acme" }),
    settings: DEFAULT_SERVER_SETTINGS,
  } as ServerConfig;
  const signedIn = AtomRegistry.make({
    initialValues: [
      [planaPrimaryAtom, PRIMARY],
      [plana.primaryServerConfigAtom, orgPolicy],
      [plana.globalEnvironmentIdAtom, PRIMARY],
      [plana.serverEnvironment.configValueAtom(PRIMARY), orgPolicy],
    ],
  });
  registries.push(signedIn);
  expect(signedIn.get(plana.globalUiPolicyAtom)).toEqual({ appName: "Acme" });
  expect(signedIn.get(plana.themeServerSettingsAtom).defaultTheme).toBe("");

  // An unmanaged server makes the hosted Plana build plain T3 Code, starting look included.
  const unmanaged = config([]);
  const plain = AtomRegistry.make({
    initialValues: [
      [planaPrimaryAtom, PRIMARY],
      [planaLocalAtom, null],
      [plana.primaryServerConfigAtom, unmanaged],
      [plana.globalEnvironmentIdAtom, PRIMARY],
      [plana.serverEnvironment.configValueAtom(PRIMARY), unmanaged],
    ],
  });
  registries.push(plain);
  expect(plain.get(plana.globalUiPolicyAtom)).toBeUndefined();
  expect(plain.get(plana.themeServerSettingsAtom)).toEqual(DEFAULT_SERVER_SETTINGS);
  expect(plain.get(plana.themeServerEnvironmentThemesAtom)).toBeNull();
});

describe("web server config subscription options", () => {
  it("enables on-demand provider catalogs, digests, and status deltas for web and desktop", () => {
    expect(WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS).toMatchObject({
      usageLimitSources: true,
      hostPressure: true,
      usageLimitsCommand: true,
      providerCatalogsOnDemand: true,
      providerCatalogDigests: true,
      providerStatusDeltas: true,
    });
  });

  it("subscribes to environmentThemes only for the primary target unless there is no local environment", () => {
    const primaryTarget = new PrimaryConnectionTarget({
      environmentId: PRIMARY,
      label: "Local",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });
    const bearerTarget = new BearerConnectionTarget({
      environmentId: A,
      label: "Remote LAN",
      connectionId: "bearer:remote",
    });
    const relayTarget = new RelayConnectionTarget({
      environmentId: B,
      label: "Remote Relay",
    });

    expect(shouldSubscribeEnvironmentThemes(primaryTarget)).toBe(true);
    expect(shouldSubscribeEnvironmentThemes(bearerTarget)).toBe(false);
    expect(shouldSubscribeEnvironmentThemes(relayTarget)).toBe(false);

    vi.stubGlobal("window", {
      desktopBridge: { getLocalEnvironmentEnabled: () => false },
    });
    try {
      expect(shouldSubscribeEnvironmentThemes(primaryTarget)).toBe(true);
      expect(shouldSubscribeEnvironmentThemes(bearerTarget)).toBe(true);
      expect(shouldSubscribeEnvironmentThemes(relayTarget)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }

    // The hosted app has no local environment, so any one may lock the theme.
    vi.stubGlobal("window", { location: { href: `${configuredHostedAppUrl()}/` } });
    try {
      expect(shouldSubscribeEnvironmentThemes(bearerTarget)).toBe(true);
      expect(shouldSubscribeEnvironmentThemes(relayTarget)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("provider last checked timestamp", () => {
  it("reflects manual refresh when server checkedAt stays unchanged and yields to newer server updates", () => {
    const registry = AtomRegistry.make();
    const providersAtom = Atom.make<ReadonlyArray<{ readonly checkedAt: string }> | null>([
      { checkedAt: "2026-10-25T00:00:00.000Z" },
      { checkedAt: "2026-10-25T01:00:00.000Z" },
    ]);
    const manualStampAtom = providerManualRefreshStampAtom(A);
    const lastCheckedAtAtom = createProviderLastCheckedAtAtom(providersAtom, manualStampAtom);

    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T01:00:00.000Z");

    const beforeRefresh = latestProviderCheckedAt(registry.get(providersAtom) ?? []);
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:00:00.000Z",
      serverCheckedAt: beforeRefresh,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:00:00.000Z");

    // Survives Settings unmount/remount while serverCheckedAt is unchanged.
    const unmount = registry.subscribe(lastCheckedAtAtom, () => {});
    unmount();
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:00:00.000Z");

    // A later manual refresh while serverCheckedAt is still unchanged advances the label again.
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:20:00.000Z",
      serverCheckedAt: beforeRefresh,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:20:00.000Z");

    // Once a real provider change pushes a new server checkedAt, prefer the authoritative server stamp.
    registry.set(providersAtom, [
      { checkedAt: "2026-10-25T00:00:00.000Z" },
      { checkedAt: "2026-10-25T04:25:00.000Z" },
    ]);
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:25:00.000Z");

    // A manual stamp recorded on completion after a concurrent push uses the latest serverCheckedAt
    // without stepping backwards if the server clock is ahead of the client clock.
    const latestOnSuccess = latestProviderCheckedAt(registry.get(providersAtom) ?? []);
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:24:00.000Z",
      serverCheckedAt: latestOnSuccess,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:25:00.000Z");

    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:30:00.000Z",
      serverCheckedAt: latestOnSuccess,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:30:00.000Z");

    registry.set(providersAtom, []);
    expect(registry.get(lastCheckedAtAtom)).toBeNull();
  });
});
