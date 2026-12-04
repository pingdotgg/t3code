import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import {
  applyServerProviderCheckStamps,
  applyServerProviderDeltas,
  applyUsageLimitSourceCheckStamps,
  OtlpEndpointCheckInput,
  resolveEnvironmentMachineKind,
  ServerConfigProviderStatusDeltasPayload,
  ServerConfigStreamEvent,
  ServerObservability,
  ServerProvider,
  serverProviderCheckStamps,
  serverProviderDeltas,
  ServerProviders,
  usageLimitSourceCheckStamps,
} from "./server.ts";
import { ProviderDriverKind } from "./providerInstance.ts";
import { type UsageLimitSourceSnapshot, UsageLimitSourceSnapshots } from "./providerUsageLimits.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { ServerSettings } from "./settings.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeServerProviders = Schema.decodeUnknownSync(ServerProviders);
const decodeUsageLimitSourceSnapshots = Schema.decodeSync(UsageLimitSourceSnapshots);

const baseProviderSnapshot = {
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
};

describe("ServerProvider", () => {
  it("preserves installed-version presence through the provider wire codec", () => {
    const encode = Schema.encodeSync(ServerProvider);
    for (const installation of [{}, { installedVersion: null }, { installedVersion: "1.2.3" }]) {
      const decoded = decodeServerProvider({ ...baseProviderSnapshot, ...installation });
      const wire = JSON.parse(JSON.stringify(encode(decoded)));
      expect(wire).toMatchObject({ version: "1.0.0", ...installation });
      expect(Object.hasOwn(wire, "installedVersion")).toBe(
        Object.hasOwn(installation, "installedVersion"),
      );
      expect(decodeServerProvider(wire)).toEqual(decoded);
    }
  });
});

describe("provider status deltas", () => {
  it("send a provider's lists only when they change and rebuild the full list", () => {
    const codex = decodeServerProvider({
      ...baseProviderSnapshot,
      models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
      slashCommands: [{ name: "compact" }],
      skills: [{ name: "review", path: "/skills/review", enabled: true }],
    });
    const claude = decodeServerProvider({ ...baseProviderSnapshot, instanceId: "claudeAgent" });
    const previous = [codex];
    const next = [
      claude,
      { ...codex, checkedAt: "2026-04-10T00:05:00.000Z", skills: [], message: "Checked" },
    ];

    const deltas = serverProviderDeltas(previous, next);
    // Unchanged lists stay home; a provider the reader never saw travels whole.
    expect(deltas[0]).toEqual(claude);
    expect(deltas[1]).not.toHaveProperty("models");
    expect(deltas[1]).not.toHaveProperty("slashCommands");
    expect(deltas[1]).toMatchObject({ skills: [], message: "Checked" });

    const codec = Schema.toCodecJson(ServerConfigProviderStatusDeltasPayload);
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(codec)({ providers: deltas })));
    const received = Schema.decodeUnknownSync(codec)(wire).providers;
    // A decoding default would turn the absent slash commands into an empty list.
    expect(received[1]).not.toHaveProperty("slashCommands");
    expect(applyServerProviderDeltas(previous, received)).toEqual(next);
    // Without the provider the delta builds on, its lists are unknown.
    expect(applyServerProviderDeltas([], received)).toEqual([claude]);
  });

  it("extracts, round-trips, and reapplies provider and usage-limit check stamps", () => {
    const codex = decodeServerProvider({
      ...baseProviderSnapshot,
      models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
      usageLimits: {
        checkedAt: "2026-04-10T00:00:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 20 }],
      },
      versionAdvisory: {
        status: "current",
        currentVersion: "1.0.0",
        latestVersion: "1.0.0",
        updateCommand: null,
        canUpdate: false,
        checkedAt: "2026-04-10T00:00:00.000Z",
        message: null,
      },
    });
    const claude = decodeServerProvider({ ...baseProviderSnapshot, instanceId: "claudeAgent" });
    const nextProviders = [
      {
        ...codex,
        checkedAt: "2026-04-10T00:05:00.000Z",
        usageLimits: { ...codex.usageLimits!, checkedAt: "2026-04-10T00:05:00.000Z" },
      },
      claude,
    ];
    const providerStamps = serverProviderCheckStamps([codex, claude], nextProviders);
    expect(providerStamps).toEqual([
      {
        instanceId: "codex",
        checkedAt: "2026-04-10T00:05:00.000Z",
        usageLimitsCheckedAt: "2026-04-10T00:05:00.000Z",
      },
    ]);

    const sources = decodeUsageLimitSourceSnapshots([
      {
        id: "hub",
        kind: "cliproxy",
        label: "Hub",
        checkedAt: "2026-04-10T00:00:00.000Z",
        accounts: [
          {
            id: "acc-1",
            driver: "codex",
            models: ["gpt-5"],
            usageLimits: {
              checkedAt: "2026-04-10T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 35 }],
            },
          },
          {
            id: "acc-2",
            driver: "codex",
            usageLimits: {
              checkedAt: "2026-04-10T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50 }],
            },
          },
        ],
      },
    ]);
    const nextSources = [
      {
        ...sources[0]!,
        checkedAt: "2026-04-10T00:05:00.000Z",
        accounts: [
          {
            ...sources[0]!.accounts[0]!,
            usageLimits: {
              ...sources[0]!.accounts[0]!.usageLimits,
              checkedAt: "2026-04-10T00:05:00.000Z",
            },
          },
          // A refused read retains its prior checkedAt and must stay omitted from the delta.
          sources[0]!.accounts[1]!,
        ],
      },
    ];
    const sourceStamps = usageLimitSourceCheckStamps(sources, nextSources);
    expect(sourceStamps).toEqual([
      {
        id: "hub",
        checkedAt: "2026-04-10T00:05:00.000Z",
        accounts: [{ index: 0, id: "acc-1", checkedAt: "2026-04-10T00:05:00.000Z" }],
      },
    ]);

    const codec = Schema.toCodecJson(ServerConfigStreamEvent);
    const event = {
      version: 1 as const,
      type: "checkStampsUpdated" as const,
      payload: { providers: providerStamps, usageLimitSources: sourceStamps },
    };
    const roundTripped = Schema.decodeSync(codec)(Schema.encodeSync(codec)(event));
    expect(roundTripped).toEqual(event);

    const rebuiltProviders = applyServerProviderCheckStamps([codex, claude], providerStamps);
    expect(rebuiltProviders).toEqual(nextProviders);
    expect(rebuiltProviders[0]?.models).toBe(codex.models);
    expect(rebuiltProviders[1]).toBe(claude);

    const rebuiltSources = applyUsageLimitSourceCheckStamps(sources, sourceStamps);
    expect(rebuiltSources).toEqual(nextSources);
    expect(rebuiltSources[0]?.accounts[0]?.models).toBe(sources[0]?.accounts[0]?.models);
    expect(rebuiltSources[0]?.accounts[1]).toBe(sources[0]?.accounts[1]);
  });

  it("matches usage-limit account check stamps by unique id even when wire decode drops an empty-id account", () => {
    const codec = Schema.toCodecJson(ServerConfigStreamEvent);
    const serverInitialSources: ReadonlyArray<UsageLimitSourceSnapshot> = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy",
        label: "Hub",
        checkedAt: "2026-04-10T00:00:00.000Z",
        accounts: [
          {
            id: "",
            driver: ProviderDriverKind.make("codex"),
            usageLimits: {
              checkedAt: "2026-04-10T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 10 }],
            },
          },
          {
            id: "acc-2",
            driver: ProviderDriverKind.make("codex"),
            models: ["gpt-5"],
            usageLimits: {
              checkedAt: "2026-04-10T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50 }],
            },
          },
        ],
      },
    ];
    const serverNextSources: ReadonlyArray<UsageLimitSourceSnapshot> = [
      {
        ...serverInitialSources[0]!,
        checkedAt: "2026-04-10T00:05:00.000Z",
        accounts: serverInitialSources[0]!.accounts.map((account) => ({
          ...account,
          usageLimits: { ...account.usageLimits, checkedAt: "2026-04-10T00:05:00.000Z" },
        })),
      },
    ];

    const decodedInitial = Schema.decodeUnknownSync(codec)({
      version: 1,
      type: "usageLimitSourcesUpdated",
      payload: { sources: serverInitialSources },
    });
    expect(decodedInitial.type).toBe("usageLimitSourcesUpdated");
    if (decodedInitial.type !== "usageLimitSourcesUpdated") return;
    // Empty-id account 0 is dropped on decode, shifting acc-2 from index 1 to index 0.
    expect(decodedInitial.payload.sources[0]?.accounts.map((account) => account.id)).toEqual([
      "acc-2",
    ]);

    const sourceStamps = usageLimitSourceCheckStamps(serverInitialSources, serverNextSources);
    const decodedStampsEvent = Schema.decodeUnknownSync(codec)(
      JSON.parse(
        JSON.stringify(
          Schema.encodeSync(codec)({
            version: 1,
            type: "checkStampsUpdated",
            payload: { usageLimitSources: sourceStamps },
          }),
        ),
      ),
    );
    expect(decodedStampsEvent.type).toBe("checkStampsUpdated");
    if (decodedStampsEvent.type !== "checkStampsUpdated") return;
    expect(decodedStampsEvent.payload.usageLimitSources).toEqual([
      {
        id: "hub",
        checkedAt: "2026-04-10T00:05:00.000Z",
        accounts: [{ index: 1, id: "acc-2", checkedAt: "2026-04-10T00:05:00.000Z" }],
      },
    ]);

    const rebuilt = applyUsageLimitSourceCheckStamps(
      decodedInitial.payload.sources,
      decodedStampsEvent.payload.usageLimitSources!,
    );
    expect(rebuilt[0]?.checkedAt).toBe("2026-04-10T00:05:00.000Z");
    expect(rebuilt[0]?.accounts).toHaveLength(1);
    expect(rebuilt[0]?.accounts[0]?.id).toBe("acc-2");
    expect(rebuilt[0]?.accounts[0]?.usageLimits.checkedAt).toBe("2026-04-10T00:05:00.000Z");
    expect(rebuilt[0]?.accounts[0]?.models).toBe(
      decodedInitial.payload.sources[0]?.accounts[0]?.models,
    );

    // Stamps matching 0 or >1 held accounts are skipped while unique ids still update.
    const duplicateHeld = decodeUsageLimitSourceSnapshots([
      {
        id: "hub",
        kind: "cliproxy",
        label: "Hub",
        checkedAt: "2026-04-10T00:00:00.000Z",
        accounts: [
          {
            id: "dup",
            driver: "codex",
            usageLimits: { checkedAt: "2026-04-10T00:00:00.000Z", windows: [] },
          },
          {
            id: "dup",
            driver: "claudeAgent",
            usageLimits: { checkedAt: "2026-04-10T00:00:00.000Z", windows: [] },
          },
          {
            id: "unique",
            driver: "codex",
            usageLimits: { checkedAt: "2026-04-10T00:00:00.000Z", windows: [] },
          },
        ],
      },
    ]);
    const afterAmbiguous = applyUsageLimitSourceCheckStamps(duplicateHeld, [
      {
        id: UsageLimitSourceId.make("hub"),
        accounts: [
          { index: 0, id: "dup", checkedAt: "2026-04-10T00:05:00.000Z" },
          { index: 5, id: "missing", checkedAt: "2026-04-10T00:05:00.000Z" },
          { index: 9, id: "unique", checkedAt: "2026-04-10T00:05:00.000Z" },
        ],
      },
    ]);
    expect(afterAmbiguous[0]?.accounts[0]).toBe(duplicateHeld[0]?.accounts[0]);
    expect(afterAmbiguous[0]?.accounts[1]).toBe(duplicateHeld[0]?.accounts[1]);
    expect(afterAmbiguous[0]?.accounts[2]?.usageLimits.checkedAt).toBe("2026-04-10T00:05:00.000Z");
  });
});

describe("server config forward compatibility", () => {
  it("drops providers this build cannot decode instead of failing the whole array", () => {
    const decodedBase = decodeServerProvider(baseProviderSnapshot);

    const parsed = decodeServerProviders([
      baseProviderSnapshot,
      { ...baseProviderSnapshot, instanceId: "future", status: "some-future-status" },
    ]);

    expect(parsed).toEqual([decodedBase]);
  });

  it("drops usage windows this build cannot decode instead of failing the provider", () => {
    const parsed = decodeServerProvider({
      ...baseProviderSnapshot,
      usageLimits: {
        checkedAt: "2026-04-10T00:00:00.000Z",
        windows: [
          { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
          { id: "future", kind: "some-future-kind", label: "Future", usedPercent: 1 },
          { id: "bad", kind: "weekly", label: "Weekly", usedPercent: 120 },
        ],
      },
    });

    expect(parsed.usageLimits?.windows).toEqual([
      { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
    ]);
  });

  it("round-trips discoveryUpdated events and drops unknown future discovery entries", () => {
    const codec = Schema.toCodecJson(ServerConfigStreamEvent);
    const decoded = Schema.decodeSync(codec)({
      version: 1,
      type: "discoveryUpdated",
      payload: {
        availableEditors: ["zed", "future-editor", "file-manager"],
        shellRevealInFileManager: true,
        shellRevealInFileManagerKind: "finder",
        remoteOpenTargets: [
          { kind: "mdns", host: "box.local" },
          { kind: "future-kind", host: "ignored" },
        ],
        directEndpoints: [
          { kind: "tailnet", httpBaseUrl: "https://box.ts.net/" },
          { kind: "future-kind", httpBaseUrl: "https://ignored/" },
        ],
      },
    });

    expect(decoded).toEqual({
      version: 1,
      type: "discoveryUpdated",
      payload: {
        availableEditors: ["zed", "file-manager"],
        shellRevealInFileManager: true,
        shellRevealInFileManagerKind: "finder",
        remoteOpenTargets: [{ kind: "mdns", host: "box.local" }],
        directEndpoints: [{ kind: "tailnet", httpBaseUrl: "https://box.ts.net/" }],
      },
    });
    expect(Schema.decodeSync(codec)(Schema.encodeSync(codec)(decoded))).toEqual(decoded);
  });
});

describe("ServerObservability", () => {
  const decodeServerObservability = Schema.decodeUnknownSync(ServerObservability);

  it("rejects an unknown endpoint source", () => {
    expect(() =>
      decodeServerObservability({
        logsDirectoryPath: "/tmp/t3/logs",
        localTracingEnabled: true,
        otlpTracesUrl: "https://collector.example.com/v1/traces",
        otlpTracesSource: "cli",
        otlpTracesEnabled: true,
        otlpMetricsEnabled: false,
      }),
    ).toThrow();
  });
});

describe("resolveEnvironmentMachineKind", () => {
  const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
  const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
  const descriptor = (platform: Record<string, unknown>) =>
    decodeDescriptor({
      environmentId: "env-1",
      label: "Box",
      platform: { os: "linux", arch: "x64", ...platform },
      serverVersion: "1.0.0",
      capabilities: {},
    });

  it("prefers the user's pick over what the server detected", () => {
    expect(
      resolveEnvironmentMachineKind({
        environment: descriptor({ machine: "mac-mini" }),
        settings: decodeSettings({ environmentIcon: "laptop" }),
      }),
    ).toBe("laptop");
  });

  it("drops a machine kind this build does not know instead of failing the descriptor", () => {
    const parsed = descriptor({ machine: "toaster" });

    expect(parsed.platform.machine).toBeUndefined();
    expect(
      resolveEnvironmentMachineKind({ environment: parsed, settings: decodeSettings({}) }),
    ).toBe("server");
  });
});

describe("OtlpEndpointCheckInput", () => {
  const decode = Schema.decodeUnknownSync(OtlpEndpointCheckInput);

  it("accepts HTTP receivers only", () => {
    expect(decode({ signal: "traces", url: "https://collector.example.com/v1/traces" }).url).toBe(
      "https://collector.example.com/v1/traces",
    );
    for (const url of ["data:text/plain,ok", "file:///etc/hosts", "collector:4318/v1/traces"]) {
      expect(() => decode({ signal: "traces", url })).toThrow();
    }
  });
});
