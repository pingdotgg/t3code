import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ProjectId } from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import type { ProviderOptionDescriptor } from "./model.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  applyServerProviderCheckStamps,
  applyServerProviderDeltas,
  applyServerProviderUsageLimitsDeltas,
  applyUsageLimitSourceCheckStamps,
  applyUsageLimitSourceDeltas,
  compactProviderModelCapabilities,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  expandSnapshotUnchangedConfig,
  resolveEnvironmentMachineKind,
  type ServerConfig,
  ServerConfigProviderStatusDeltasPayload,
  ServerConfigStreamEvent,
  ServerProvider,
  serverConfigSnapshotDigest,
  serverConfigSnapshotUnchangedEvent,
  serverProviderCheckStamps,
  serverProviderDeltas,
  serverProviderUsageLimitsDeltas,
  ServerProviders,
  usageLimitSourceCheckStamps,
  usageLimitSourceDeltas,
} from "./server.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerSettings,
  ServerSettingsUpdateResult,
  applyServerSettingsWirePatch,
  decodeSparseServerSettings,
  diffServerSettingsWire,
  encodeSparseServerSettings,
} from "./settings.ts";
import { type UsageLimitSourceSnapshot, UsageLimitSourceSnapshots } from "./providerUsageLimits.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeServerProviders = Schema.decodeUnknownSync(ServerProviders);
const decodeUsageLimitSourceSnapshots = Schema.decodeSync(UsageLimitSourceSnapshots);
const serverConfigStreamEventJson = Schema.toCodecJson(ServerConfigStreamEvent);
const decodeServerConfigStreamEvent = Schema.decodeUnknownSync(serverConfigStreamEventJson);
const serverSettingsJson = Schema.toCodecJson(ServerSettings);
const encodeServerSettingsJson = Schema.encodeSync(serverSettingsJson);
const serverSettingsUpdateResultJson = Schema.toCodecJson(ServerSettingsUpdateResult);
const encodeServerSettingsUpdateResult = Schema.encodeSync(serverSettingsUpdateResultJson);
const decodeServerSettingsUpdateResult = Schema.decodeUnknownSync(serverSettingsUpdateResultJson);
const textEncoder = new TextEncoder();
const utf8Bytes = (value: string) => textEncoder.encode(value).byteLength;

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

  it("round-trips provider usage-limit deltas, preserves references, and falls back on non-limit changes or missing baselines", () => {
    const codex = decodeServerProvider({
      ...baseProviderSnapshot,
      models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }],
      slashCommands: [{ name: "compact" }],
      skills: [{ name: "review", path: "/skills/review", enabled: true }],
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
    const claude = decodeServerProvider({
      ...baseProviderSnapshot,
      instanceId: "claudeAgent",
      driver: "claudeAgent",
    });
    const previous = [codex, claude];

    expect(serverProviderUsageLimitsDeltas(previous, previous)).toEqual([]);
    expect(applyServerProviderUsageLimitsDeltas(previous, [])).toBe(previous);

    const updatedNext = [
      {
        ...codex,
        checkedAt: "2026-04-10T00:05:00.000Z",
        usageLimits: {
          checkedAt: "2026-04-10T00:05:00.000Z",
          windows: [{ id: "session", kind: "session" as const, label: "Session", usedPercent: 45 }],
        },
      },
      claude,
    ];
    const deltas = serverProviderUsageLimitsDeltas(previous, updatedNext);
    expect(deltas).toEqual([
      {
        instanceId: "codex",
        checkedAt: "2026-04-10T00:05:00.000Z",
        usageLimits: updatedNext[0]!.usageLimits,
      },
    ]);

    const encodeEvent = Schema.encodeSync(serverConfigStreamEventJson);
    const wireEvent = decodeServerConfigStreamEvent(
      JSON.parse(
        JSON.stringify(
          encodeEvent({
            version: 1,
            type: "usageLimitsUpdated",
            payload: { providers: deltas! },
          }),
        ),
      ),
    );
    expect(wireEvent.type).toBe("usageLimitsUpdated");
    if (wireEvent.type !== "usageLimitsUpdated") return;

    const rebuilt = applyServerProviderUsageLimitsDeltas(previous, wireEvent.payload.providers!);
    expect(rebuilt).toEqual(updatedNext);
    expect(rebuilt?.[0]?.models).toBe(codex.models);
    expect(rebuilt?.[0]?.slashCommands).toBe(codex.slashCommands);
    expect(rebuilt?.[0]?.skills).toBe(codex.skills);
    expect(rebuilt?.[1]).toBe(claude);

    const { usageLimits: _cleared, ...codexWithoutLimits } = codex;
    const clearedAndAddedNext: ReadonlyArray<ServerProvider> = [
      { ...codexWithoutLimits, checkedAt: "2026-04-10T00:10:00.000Z" },
      {
        ...claude,
        checkedAt: "2026-04-10T00:10:00.000Z",
        usageLimits: {
          checkedAt: "2026-04-10T00:10:00.000Z",
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 10 }],
        },
      },
    ];
    const clearDeltas = serverProviderUsageLimitsDeltas(previous, clearedAndAddedNext);
    expect(clearDeltas).toEqual([
      { instanceId: "codex", checkedAt: "2026-04-10T00:10:00.000Z", usageLimits: null },
      {
        instanceId: "claudeAgent",
        checkedAt: "2026-04-10T00:10:00.000Z",
        usageLimits: clearedAndAddedNext[1]!.usageLimits,
      },
    ]);
    const clearedRebuilt = applyServerProviderUsageLimitsDeltas(previous, clearDeltas!);
    expect(clearedRebuilt).toEqual(clearedAndAddedNext);
    expect(clearedRebuilt?.[0]).not.toHaveProperty("usageLimits");

    // Non-limit changes, membership changes, or reorders must fall back to full provider updates.
    expect(
      serverProviderUsageLimitsDeltas(previous, [{ ...codex, message: "Degraded" }, claude]),
    ).toBeNull();
    expect(
      serverProviderUsageLimitsDeltas(previous, [
        {
          ...codex,
          versionAdvisory: { ...codex.versionAdvisory!, checkedAt: "2026-04-10T01:00:00.000Z" },
        },
        claude,
      ]),
    ).toBeNull();
    expect(serverProviderUsageLimitsDeltas(previous, [codex])).toBeNull();
    expect(serverProviderUsageLimitsDeltas(previous, [claude, codex])).toBeNull();

    // Missing baseline must return null so the client triggers a full-snapshot fallback.
    expect(applyServerProviderUsageLimitsDeltas([], deltas!)).toBeNull();
    expect(applyServerProviderUsageLimitsDeltas([claude], deltas!)).toBeNull();
  });

  it("round-trips lastRefreshFailedAt through usage-limit deltas and clears it when recovered", () => {
    const codex = decodeServerProvider({
      ...baseProviderSnapshot,
      usageLimits: {
        checkedAt: "2026-04-10T00:00:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
      },
    });
    const failedNext: ReadonlyArray<ServerProvider> = [
      {
        ...codex,
        usageLimits: {
          ...codex.usageLimits!,
          lastRefreshFailedAt: "2026-04-10T01:05:00.000Z",
        },
      },
    ];
    const failedDeltas = serverProviderUsageLimitsDeltas([codex], failedNext);
    expect(failedDeltas).toHaveLength(1);
    const encodeEvent = Schema.encodeSync(serverConfigStreamEventJson);
    const decodedFailed = decodeServerConfigStreamEvent(
      JSON.parse(
        JSON.stringify(
          encodeEvent({
            version: 1,
            type: "usageLimitsUpdated",
            payload: { providers: failedDeltas! },
          }),
        ),
      ),
    );
    expect(decodedFailed.type).toBe("usageLimitsUpdated");
    if (decodedFailed.type !== "usageLimitsUpdated") return;
    const rebuiltFailed = applyServerProviderUsageLimitsDeltas(
      [codex],
      decodedFailed.payload.providers!,
    );
    expect(rebuiltFailed).toEqual(failedNext);
    expect(rebuiltFailed?.[0]?.usageLimits?.lastRefreshFailedAt).toBe("2026-04-10T01:05:00.000Z");

    const recoveredNext: ReadonlyArray<ServerProvider> = [
      {
        ...codex,
        usageLimits: {
          checkedAt: "2026-04-10T01:06:00.000Z",
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 0 }],
        },
      },
    ];
    const recoveredDeltas = serverProviderUsageLimitsDeltas(failedNext, recoveredNext);
    const rebuiltRecovered = applyServerProviderUsageLimitsDeltas(failedNext, recoveredDeltas!);
    expect(rebuiltRecovered).toEqual(recoveredNext);
    expect(rebuiltRecovered?.[0]?.usageLimits?.lastRefreshFailedAt).toBeUndefined();
  });

  it("round-trips usage-limit source deltas, omits unchanged models arrays, and handles model edits and fallbacks", () => {
    const sharedModels = Array.from({ length: 40 }, (_, index) => `model-identifier-${index}`);
    const claudeModels = Array.from({ length: 30 }, (_, index) => `claude-model-${index}`);
    const previous = decodeUsageLimitSourceSnapshots([
      {
        id: "hub-a",
        kind: "cliproxy",
        label: "Hub A",
        origin: "https://hub-a.example",
        endpoint: "https://hub-a.example/v1",
        checkedAt: "2026-04-10T00:00:00.000Z",
        unreadProviders: ["cursor"],
        accounts: [
          {
            id: "acc-1",
            driver: "codex",
            email: "one@example.com",
            models: sharedModels,
            usageLimits: {
              checkedAt: "2026-04-10T00:00:00.000Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 20 }],
            },
          },
          {
            id: "acc-2",
            driver: "codex",
            models: sharedModels,
            usageLimits: {
              checkedAt: "2026-04-10T00:00:00.000Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 50 }],
            },
          },
          {
            id: "acc-1",
            driver: "claudeAgent",
            models: claudeModels,
            usageLimits: {
              checkedAt: "2026-04-10T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 15 }],
            },
          },
          {
            id: "acc-no-models",
            driver: "codex",
            usageLimits: {
              checkedAt: "2026-04-10T00:00:00.000Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 5 }],
            },
          },
        ],
      },
      {
        id: "hub-b",
        kind: "http",
        label: "Hub B",
        checkedAt: "2026-04-10T00:00:00.000Z",
        accounts: [],
      },
    ]);

    expect(usageLimitSourceDeltas(previous, previous)).toEqual([]);
    expect(applyUsageLimitSourceDeltas(previous, [])).toBe(previous);

    const percentChangedNext: ReadonlyArray<UsageLimitSourceSnapshot> = [
      {
        ...previous[0]!,
        checkedAt: "2026-04-10T00:05:00.000Z",
        accounts: [
          {
            ...previous[0]!.accounts[0]!,
            usageLimits: {
              checkedAt: "2026-04-10T00:05:00.000Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 35 }],
            },
          },
          previous[0]!.accounts[1]!,
          previous[0]!.accounts[2]!,
          previous[0]!.accounts[3]!,
        ],
      },
      previous[1]!,
    ];

    const deltas = usageLimitSourceDeltas(previous, percentChangedNext);
    expect(deltas).not.toBeNull();
    expect(deltas).toHaveLength(1);
    expect(deltas?.[0]?.id).toBe("hub-a");
    for (const accountDelta of deltas?.[0]?.accounts ?? []) {
      expect(accountDelta).not.toHaveProperty("models");
    }

    const encodeEvent = Schema.encodeSync(serverConfigStreamEventJson);
    const fullWire = JSON.stringify(
      encodeEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: percentChangedNext },
      }),
    );
    const deltaWire = JSON.stringify(
      encodeEvent({
        version: 1,
        type: "usageLimitsUpdated",
        payload: { usageLimitSources: deltas! },
      }),
    );
    expect(utf8Bytes(deltaWire)).toBeLessThan(utf8Bytes(fullWire) * 0.45);

    const decodedEvent = decodeServerConfigStreamEvent(JSON.parse(deltaWire));
    expect(decodedEvent.type).toBe("usageLimitsUpdated");
    if (decodedEvent.type !== "usageLimitsUpdated") return;

    const rebuilt = applyUsageLimitSourceDeltas(previous, decodedEvent.payload.usageLimitSources!);
    expect(rebuilt).toEqual(percentChangedNext);
    expect(rebuilt?.[1]).toBe(previous[1]);
    expect(rebuilt?.[0]?.accounts[0]?.models).toBe(previous[0]?.accounts[0]?.models);
    expect(rebuilt?.[0]?.accounts[1]).toBe(previous[0]?.accounts[1]);
    expect(rebuilt?.[0]?.accounts[2]).toBe(previous[0]?.accounts[2]);
    expect(rebuilt?.[0]?.accounts[3]).toBe(previous[0]?.accounts[3]);
    expect(rebuilt?.[0]?.accounts[3]).not.toHaveProperty("models");

    // Model list edits, clears to undefined, and newly added accounts round-trip without losing models.
    const { models: _clearedModels, ...acc2WithoutModels } = previous[0]!.accounts[1]!;
    const modelsChangedNext: ReadonlyArray<UsageLimitSourceSnapshot> = [
      {
        ...previous[0]!,
        checkedAt: "2026-04-10T00:10:00.000Z",
        accounts: [
          { ...previous[0]!.accounts[0]!, models: [...sharedModels, "gpt-6"] },
          acc2WithoutModels,
          previous[0]!.accounts[2]!,
          {
            id: "acc-new-no-models",
            driver: ProviderDriverKind.make("codex"),
            usageLimits: { checkedAt: "2026-04-10T00:10:00.000Z", windows: [] },
          },
          {
            id: "acc-new-with-models",
            driver: ProviderDriverKind.make("codex"),
            models: ["gpt-6"],
            usageLimits: { checkedAt: "2026-04-10T00:10:00.000Z", windows: [] },
          },
        ],
      },
      previous[1]!,
    ];
    const modelDeltas = usageLimitSourceDeltas(previous, modelsChangedNext);
    expect(modelDeltas?.[0]?.accounts?.[0]?.models).toEqual([...sharedModels, "gpt-6"]);
    expect(modelDeltas?.[0]?.accounts?.[1]?.models).toBeNull();
    expect(modelDeltas?.[0]?.accounts?.[2]).not.toHaveProperty("models");
    expect(modelDeltas?.[0]?.accounts?.[3]?.models).toBeNull();
    expect(modelDeltas?.[0]?.accounts?.[4]?.models).toEqual(["gpt-6"]);

    const decodedModelEvent = decodeServerConfigStreamEvent(
      JSON.parse(
        JSON.stringify(
          encodeEvent({
            version: 1,
            type: "usageLimitsUpdated",
            payload: { usageLimitSources: modelDeltas! },
          }),
        ),
      ),
    );
    expect(decodedModelEvent.type).toBe("usageLimitsUpdated");
    if (decodedModelEvent.type !== "usageLimitsUpdated") return;
    const rebuiltModels = applyUsageLimitSourceDeltas(
      previous,
      decodedModelEvent.payload.usageLimitSources!,
    );
    expect(rebuiltModels).toEqual(modelsChangedNext);
    expect(rebuiltModels?.[0]?.accounts[1]).not.toHaveProperty("models");
    expect(rebuiltModels?.[0]?.accounts[2]).toBe(previous[0]?.accounts[2]);
    expect(rebuiltModels?.[0]?.accounts[3]).not.toHaveProperty("models");

    // Source metadata-only change omits `accounts` completely and keeps the held accounts array.
    const metadataOnlyNext: ReadonlyArray<UsageLimitSourceSnapshot> = [
      { ...previous[0]!, checkedAt: "2026-04-10T00:15:00.000Z", error: "Temporary timeout" },
      previous[1]!,
    ];
    const metadataDeltas = usageLimitSourceDeltas(previous, metadataOnlyNext);
    expect(metadataDeltas).toHaveLength(1);
    expect(metadataDeltas?.[0]).not.toHaveProperty("accounts");
    const rebuiltMetadata = applyUsageLimitSourceDeltas(previous, metadataDeltas!);
    expect(rebuiltMetadata).toEqual(metadataOnlyNext);
    expect(rebuiltMetadata?.[0]?.accounts).toBe(previous[0]?.accounts);

    // Clearing a transient source error works on the next metadata delta.
    const { error: _clearedError, ...recoveredSource } = metadataOnlyNext[0]!;
    const recoveredNext = [recoveredSource, previous[1]!];
    const recoveryDeltas = usageLimitSourceDeltas(metadataOnlyNext, recoveredNext);
    const rebuiltRecovered = applyUsageLimitSourceDeltas(metadataOnlyNext, recoveryDeltas!);
    expect(rebuiltRecovered).toEqual(recoveredNext);
    expect(rebuiltRecovered?.[0]).not.toHaveProperty("error");

    // Added, removed, or reordered sources return null so the caller sends the full list.
    expect(usageLimitSourceDeltas(previous, [previous[0]!])).toBeNull();
    expect(usageLimitSourceDeltas(previous, [previous[1]!, previous[0]!])).toBeNull();
    expect(
      usageLimitSourceDeltas(previous, [
        ...previous,
        { ...previous[1]!, id: UsageLimitSourceId.make("hub-c") },
      ]),
    ).toBeNull();

    // Missing source baseline or omitted models for an unknown (id, driver) returns null.
    expect(applyUsageLimitSourceDeltas([], deltas!)).toBeNull();
    expect(applyUsageLimitSourceDeltas([previous[1]!], deltas!)).toBeNull();
    expect(
      applyUsageLimitSourceDeltas(previous, [
        {
          id: UsageLimitSourceId.make("hub-a"),
          kind: "cliproxy",
          label: "Hub A",
          checkedAt: "2026-04-10T00:20:00.000Z",
          accounts: [
            {
              id: "acc-unknown",
              driver: ProviderDriverKind.make("codex"),
              usageLimits: { checkedAt: "2026-04-10T00:20:00.000Z", windows: [] },
            },
          ],
        },
      ]),
    ).toBeNull();

    // Duplicate (id, driver) accounts stay explicit on encode and cannot resolve omitted models.
    const duplicateSources = decodeUsageLimitSourceSnapshots([
      {
        id: "hub-dup",
        kind: "cliproxy",
        label: "Dup",
        checkedAt: "2026-04-10T00:00:00.000Z",
        accounts: [
          {
            id: "dup",
            driver: "codex",
            models: ["m1"],
            usageLimits: { checkedAt: "2026-04-10T00:00:00.000Z", windows: [] },
          },
          {
            id: "dup",
            driver: "codex",
            models: ["m2"],
            usageLimits: { checkedAt: "2026-04-10T00:00:00.000Z", windows: [] },
          },
        ],
      },
    ]);
    const duplicateNext = [
      {
        ...duplicateSources[0]!,
        checkedAt: "2026-04-10T00:05:00.000Z",
        accounts: [
          {
            ...duplicateSources[0]!.accounts[0]!,
            usageLimits: { checkedAt: "2026-04-10T00:05:00.000Z", windows: [] },
          },
          duplicateSources[0]!.accounts[1]!,
        ],
      },
    ];
    const duplicateDeltas = usageLimitSourceDeltas(duplicateSources, duplicateNext);
    expect(duplicateDeltas?.[0]?.accounts?.map((account) => account.models)).toEqual([
      ["m1"],
      ["m2"],
    ]);
    expect(applyUsageLimitSourceDeltas(duplicateSources, duplicateDeltas!)).toEqual(duplicateNext);
    expect(
      applyUsageLimitSourceDeltas(duplicateSources, [
        {
          id: UsageLimitSourceId.make("hub-dup"),
          kind: "cliproxy",
          label: "Dup",
          checkedAt: "2026-04-10T00:05:00.000Z",
          accounts: [
            {
              id: "dup",
              driver: ProviderDriverKind.make("codex"),
              usageLimits: { checkedAt: "2026-04-10T00:05:00.000Z", windows: [] },
            },
          ],
        },
      ]),
    ).toBeNull();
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

  it("drops a machine kind this build does not know instead of failing the descriptor", () => {
    const parsed = descriptor({ machine: "toaster" });

    expect(parsed.platform.machine).toBeUndefined();
    expect(
      resolveEnvironmentMachineKind({ environment: parsed, settings: decodeSettings({}) }),
    ).toBe("server");
  });
});

describe("model capability profiles", () => {
  const effort = {
    id: "effort",
    label: "Effort",
    type: "select",
    options: [
      { id: "low", label: "Low" },
      { id: "high", label: "High", isDefault: true },
    ],
  };
  const model = (slug: string, capabilities: unknown) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities,
  });
  const providers = decodeServerProviders([
    {
      ...baseProviderSnapshot,
      models: [
        model("a", { optionDescriptors: [effort] }),
        model("b", null),
        model("c", { optionDescriptors: [{ ...effort, id: "speed" }] }),
      ],
    },
    {
      ...baseProviderSnapshot,
      instanceId: "claudeAgent",
      models: [model("d", { optionDescriptors: [effort] })],
    },
  ]);

  it("send repeated option descriptors once and expand to the original models", () => {
    const compact = compactProviderModelCapabilities(providers);
    // Only the descriptors two models share move; the one-off stays inline.
    expect(Object.keys(compact.modelCapabilityProfiles ?? {})).toEqual(["p0"]);
    expect(compact.providers.flatMap((p) => p.models.map((m) => m.capabilities))).toEqual([
      { optionProfileId: "p0" },
      null,
      providers[0]!.models[2]!.capabilities,
      { optionProfileId: "p0" },
    ]);
    expect(
      expandProviderModelCapabilities(compact.providers, compact.modelCapabilityProfiles),
    ).toEqual(providers);

    // Nothing repeated leaves the list as an older client reads it.
    const single = providers.slice(0, 1);
    expect(compactProviderModelCapabilities(single)).toEqual({ providers: single });
  });

  it("expand a delta that carries only some providers' models", () => {
    const next = providers.map((provider) => ({ ...provider, message: "Checked" }));
    const deltas = serverProviderDeltas(providers, [
      { ...next[0]!, models: [...next[0]!.models, ...providers[1]!.models] },
      next[1]!,
    ]);
    expect(deltas[1]).not.toHaveProperty("models");
    const compact = compactProviderModelCapabilities(deltas);
    expect(compact.modelCapabilityProfiles).toEqual({
      p0: providers[1]!.models[0]!.capabilities!.optionDescriptors,
    });
    const rebuilt = applyServerProviderDeltas(
      providers,
      expandProviderModelCapabilities(compact.providers, compact.modelCapabilityProfiles),
    );
    expect(rebuilt[0]?.models.map((m) => m.capabilities?.optionDescriptors?.[0]?.id)).toEqual([
      "effort",
      undefined,
      "speed",
      "effort",
    ]);
    expect(rebuilt[1]).toEqual(next[1]);
  });
  it("skips unknown future option descriptor kinds in hoisted profiles without rejecting stream events", () => {
    const sharedClaudeOptions: ReadonlyArray<ProviderOptionDescriptor> = [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        currentValue: "high",
        options: [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
        ],
      },
      {
        id: "fastMode",
        label: "Fast mode",
        type: "boolean",
        currentValue: false,
      },
    ];
    const rawProfiles = {
      p0: [
        sharedClaudeOptions[0],
        {
          id: "futureRange",
          label: "Temperature",
          type: "range",
          min: 0,
          max: 2,
          currentValue: 0.7,
        },
      ],
      p1: [
        {
          id: "futureOnly",
          label: "Unknown control",
          type: "matrix",
        },
      ],
      p2: [sharedClaudeOptions[1]],
    };
    const rawProvider = {
      ...baseProviderSnapshot,
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      models: [
        {
          slug: "claude-a",
          name: "Claude A",
          isCustom: false,
          capabilities: { optionProfileId: "p0" },
        },
        {
          slug: "claude-b",
          name: "Claude B",
          isCustom: false,
          capabilities: { optionProfileId: "p1" },
        },
        {
          slug: "claude-c",
          name: "Claude C",
          isCustom: false,
          capabilities: { optionProfileId: "p2" },
        },
      ],
    };

    const events = [
      {
        version: 1,
        type: "compactSnapshot",
        config: {
          environment: {
            environmentId: "env-1",
            label: "Env",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: true },
          },
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
          cwd: "/tmp",
          keybindingsConfigPath: "/tmp/keybindings.json",
          keybindings: [],
          issues: [],
          providers: [rawProvider],
          availableEditors: [],
          observability: {
            logsDirectoryPath: "/tmp/logs",
            localTracingEnabled: false,
            otlpTracesEnabled: false,
            otlpMetricsEnabled: false,
            otlpLogsEnabled: false,
          },
          sparseSettings: {},
          modelCapabilityProfiles: rawProfiles,
        },
      },
      {
        version: 1,
        type: "providerStatuses",
        payload: {
          providers: [rawProvider],
          modelCapabilityProfiles: rawProfiles,
        },
      },
      {
        version: 1,
        type: "providerStatusDeltas",
        payload: {
          providers: [rawProvider],
          modelCapabilityProfiles: rawProfiles,
        },
      },
    ] as const;

    for (const rawEvent of events) {
      const decoded = decodeServerConfigStreamEvent(rawEvent);
      const profiles =
        decoded.type === "compactSnapshot"
          ? decoded.config.modelCapabilityProfiles
          : decoded.type === "providerStatuses" || decoded.type === "providerStatusDeltas"
            ? decoded.payload.modelCapabilityProfiles
            : undefined;
      expect(profiles).toEqual({
        p0: [sharedClaudeOptions[0]],
        p1: [],
        p2: [sharedClaudeOptions[1]],
      });
      const providers =
        decoded.type === "compactSnapshot"
          ? expandCompactServerConfig(decoded.config).providers
          : decoded.type === "providerStatuses" || decoded.type === "providerStatusDeltas"
            ? expandProviderModelCapabilities(decoded.payload.providers, profiles)
            : [];
      expect(providers[0]?.models?.[0]?.capabilities).toEqual({
        optionDescriptors: [sharedClaudeOptions[0]],
      });
      expect(providers[0]?.models?.[1]?.capabilities).toEqual({
        optionDescriptors: [],
      });
      expect(providers[0]?.models?.[2]?.capabilities).toEqual({
        optionDescriptors: [sharedClaudeOptions[1]],
      });
    }
  });
});

describe("SERVER_SETTINGS_DEFAULTS_DIGEST", () => {
  it("computes a key-order-independent hex digest that changes when defaults change", () => {
    expect(SERVER_SETTINGS_DEFAULTS_DIGEST).toMatch(/^[0-9a-f]{16}$/);
    expect(canonicalJsonDigest({ a: 1, b: { y: true, x: "hi" } })).toBe(
      canonicalJsonDigest({ b: { x: "hi", y: true }, a: 1 }),
    );
    // Clients and servers of different versions compare these digests, so the output is pinned.
    expect(canonicalJsonDigest({ a: 1, b: { y: "é漢", x: "hi" } })).toBe("2c7090e5b78e7f0d");
    const encodedDefaults = encodeServerSettingsJson(DEFAULT_SERVER_SETTINGS) as Record<
      string,
      unknown
    >;
    const digestInput = {
      defaults: encodedDefaults,
      nested: [
        "agentFeedback",
        "cloudSpeechCredentials",
        "observability",
        "sourceControlWritingStyle",
        "storageCleanup",
      ],
      legacy: [
        "projectAgentBrowserAccessOverrides",
        "projectAutoPullOverrides",
        "projectScriptOverrides",
      ],
    };
    expect(SERVER_SETTINGS_DEFAULTS_DIGEST).toBe(canonicalJsonDigest(digestInput));
    expect(
      canonicalJsonDigest({
        ...digestInput,
        defaults: {
          ...encodedDefaults,
          defaultAutoPull: true,
        },
      }),
    ).not.toBe(SERVER_SETTINGS_DEFAULTS_DIGEST);
  });
});

describe("sparse ServerSettings wire encoding", () => {
  it("strips default fields and restores defaults and derived legacy maps identically", () => {
    const serverNormalizedDefault = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn" as const,
    };
    const sparseDefault = encodeSparseServerSettings(serverNormalizedDefault);
    expect(sparseDefault).toEqual({ idleCompaction: "onReturn" });
    expect(decodeSparseServerSettings(sparseDefault)).toEqual(serverNormalizedDefault);

    const fullBytes = utf8Bytes(JSON.stringify(encodeServerSettingsJson(serverNormalizedDefault)));
    const sparseBytes = utf8Bytes(JSON.stringify(sparseDefault));
    expect(sparseBytes).toBeLessThan(fullBytes * 0.05);

    const projectId = ProjectId.make("project-1");
    const customSettings = {
      ...serverNormalizedDefault,
      defaultAutoPull: true,
      enableProviderUpdateChecks: false,
      defaultThreadEnvMode: "worktree" as const,
      idleCompaction: "beforeCacheExpires" as const,
      compactIdleThreads: true,
      storageCleanup: {
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
        logsAfterDays: 14,
      },
      observability: {
        ...DEFAULT_SERVER_SETTINGS.observability,
        otlpTracesUrl: "https://collector.example.test/v1/traces",
      },
      cloudSpeechCredentials: {
        ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
        openai: "configured",
      },
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "conventional_commits" as const,
      },
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "performance" as const,
        overrides: {},
      },
      automaticGitFetchInterval: Duration.seconds(15),
      providerHealthRefreshInterval: Duration.minutes(1),
      backgroundActivityProfile: "performance" as const,
      projectSettingsOverrides: {
        [projectId]: {
          defaultAutoPull: true,
          enableAgentBrowserAccess: false,
          defaultProjectScripts: [
            {
              id: "build",
              name: "Build",
              command: "vp build",
              icon: "build" as const,
              runOnWorktreeCreate: false,
            },
          ],
        },
      },
      projectAutoPullOverrides: { [projectId]: true },
      projectAgentBrowserAccessOverrides: { [projectId]: false },
      projectScriptOverrides: {
        [projectId]: [
          {
            id: "build",
            name: "Build",
            command: "vp build",
            icon: "build" as const,
            runOnWorktreeCreate: false,
          },
        ],
      },
      providerInstances: {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          config: {},
        },
      },
    };

    const sparseCustom = encodeSparseServerSettings(customSettings);
    // Legacy project override maps mirror `projectSettingsOverrides` and are omitted on the wire.
    expect(sparseCustom).not.toHaveProperty("projectAutoPullOverrides");
    expect(sparseCustom).not.toHaveProperty("projectAgentBrowserAccessOverrides");
    expect(sparseCustom).not.toHaveProperty("projectScriptOverrides");
    expect(sparseCustom.storageCleanup).toEqual({ worktreeOnMerge: true, logsAfterDays: 14 });
    expect(sparseCustom.observability).toEqual({
      otlpTracesUrl: "https://collector.example.test/v1/traces",
    });

    const roundTripped = decodeSparseServerSettings(JSON.parse(JSON.stringify(sparseCustom)));
    expect(roundTripped).toEqual(customSettings);
    expect(Duration.toMillis(roundTripped.automaticGitFetchInterval)).toBe(15_000);
    expect(Duration.toMillis(roundTripped.providerHealthRefreshInterval)).toBe(60_000);
    expect(roundTripped.projectAutoPullOverrides).toEqual({ [projectId]: true });
    expect(roundTripped.projectAgentBrowserAccessOverrides).toEqual({ [projectId]: false });
    expect(roundTripped.projectScriptOverrides).toEqual(customSettings.projectScriptOverrides);

    // Non-derived legacy maps are preserved explicitly instead of being overwritten by derivation.
    const divergentLegacy = { ...customSettings, projectAutoPullOverrides: {} };
    const sparseDivergent = encodeSparseServerSettings(divergentLegacy);
    expect(sparseDivergent.projectAutoPullOverrides).toEqual({});
    expect(decodeSparseServerSettings(sparseDivergent)).toEqual(divergentLegacy);
  });

  it("diffs and applies single-field updates and resets back to defaults", () => {
    const initial = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn" as const,
      worktreesDirectory: "/custom/worktrees",
      storageCleanup: {
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
        logsAfterDays: 7,
      },
    };
    const edited = { ...initial, defaultAutoPull: true };
    const editPatch = diffServerSettingsWire(initial, edited);
    expect(editPatch).toEqual({ set: { defaultAutoPull: true } });
    expect(applyServerSettingsWirePatch(initial, editPatch)).toEqual(edited);

    const resetBack = {
      ...edited,
      defaultAutoPull: false,
      worktreesDirectory: "",
      storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup },
    };
    const resetPatch = diffServerSettingsWire(edited, resetBack);
    expect(resetPatch.set).toEqual({});
    expect(new Set(resetPatch.reset)).toEqual(
      new Set(["defaultAutoPull", "worktreesDirectory", "storageCleanup"]),
    );
    expect(applyServerSettingsWirePatch(edited, resetPatch)).toEqual(resetBack);
  });

  it("encodes ServerSettingsUpdateResult sparsely only when opted in and decodes both forms", () => {
    const updated = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn" as const,
      defaultAutoPull: true,
    };
    const legacyWire = JSON.parse(JSON.stringify(encodeServerSettingsUpdateResult(updated)));
    expect(legacyWire).not.toHaveProperty("_tag");
    expect(decodeServerSettingsUpdateResult(legacyWire)).toEqual(updated);

    const sparseWire = JSON.parse(
      JSON.stringify(encodeServerSettingsUpdateResult({ ...updated, sparseWire: true as const })),
    );
    expect(sparseWire).toEqual({
      _tag: "SparseServerSettings",
      settings: { idleCompaction: "onReturn", defaultAutoPull: true },
    });
    const decodedSparse = decodeServerSettingsUpdateResult(sparseWire);
    expect(decodedSparse).not.toHaveProperty("sparseWire");
    expect(decodedSparse).toEqual(updated);

    const legacyBytes = utf8Bytes(JSON.stringify(legacyWire));
    const sparseBytes = utf8Bytes(JSON.stringify(sparseWire));
    expect(sparseBytes).toBeLessThan(legacyBytes * 0.1);
  });

  it("keeps prompt suggestions off for full settings from servers that predate them", () => {
    const { promptSuggestionsEnabled: _, ...oldServerWire } = encodeServerSettingsJson(
      DEFAULT_SERVER_SETTINGS,
    ) as Record<string, unknown>;
    expect(decodeServerSettingsUpdateResult(oldServerWire).promptSuggestionsEnabled).toBe(false);
    expect(
      decodeServerSettingsUpdateResult({ _tag: "SparseServerSettings", settings: {} })
        .promptSuggestionsEnabled,
    ).toBe(true);
    expect(decodeSparseServerSettings({}).promptSuggestionsEnabled).toBe(true);
    expect(DEFAULT_SERVER_SETTINGS.promptSuggestionsEnabled).toBe(true);
  });

  it("expands CompactServerConfig with sparseSettings and modelCapabilityProfiles", () => {
    const compact = expandCompactServerConfig({
      environment: {
        environmentId: EnvironmentId.make("env-1"),
        label: "Env",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "1.0.0",
        capabilities: { repositoryIdentity: true },
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      cwd: "/tmp",
      keybindingsConfigPath: "/tmp/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/tmp/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      sparseSettings: { defaultAutoPull: true },
    });
    expect(compact.settings.defaultAutoPull).toBe(true);
    expect(compact.settings.enableProviderUpdateChecks).toBe(true);
    expect(compact).not.toHaveProperty("sparseSettings");
  });

  const baseCompactConfig = {
    environment: {
      environmentId: EnvironmentId.make("env-1"),
      label: "Env",
      platform: { os: "linux" as const, arch: "x64" as const },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: true },
    },
    auth: {
      policy: "loopback-browser" as const,
      bootstrapMethods: [] as const,
      sessionMethods: ["browser-session-cookie" as const],
      sessionCookieName: "t3_session",
    },
    cwd: "/tmp",
    keybindingsConfigPath: "/tmp/keybindings.json",
    keybindings: [] as const,
    issues: [] as const,
    providers: [] as const,
    availableEditors: [] as const,
    observability: {
      logsDirectoryPath: "/tmp/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
  };

  it("rejects compactSnapshot payloads that omit both settings and sparseSettings", () => {
    expect(() =>
      decodeServerConfigStreamEvent({
        version: 1,
        type: "compactSnapshot",
        config: baseCompactConfig,
      }),
    ).toThrow(/settings or sparseSettings/);

    expect(() => expandCompactServerConfig(baseCompactConfig)).toThrow(
      /settings or sparseSettings/,
    );

    const emptySparse = decodeServerConfigStreamEvent({
      version: 1,
      type: "compactSnapshot",
      config: { ...baseCompactConfig, sparseSettings: {} },
    });
    expect(emptySparse.type).toBe("compactSnapshot");
    if (emptySparse.type === "compactSnapshot") {
      expect(expandCompactServerConfig(emptySparse.config).settings).toEqual(
        DEFAULT_SERVER_SETTINGS,
      );
    }

    const fullSettings = decodeServerConfigStreamEvent({
      version: 1,
      type: "compactSnapshot",
      config: {
        ...baseCompactConfig,
        settings: encodeServerSettingsJson({
          ...DEFAULT_SERVER_SETTINGS,
          defaultAutoPull: true,
        }),
      },
    });
    expect(fullSettings.type).toBe("compactSnapshot");
    if (fullSettings.type === "compactSnapshot") {
      expect(expandCompactServerConfig(fullSettings.config).settings.defaultAutoPull).toBe(true);
    }
  });

  it("computes a stable serverConfigSnapshotDigest and expands snapshotUnchanged without dropping loaded catalogs", () => {
    const provider = decodeServerProvider({
      ...baseProviderSnapshot,
      checkedAt: "2026-06-01T12:00:00.000Z",
      models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }],
      slashCommands: [{ name: "compact" }],
      catalogDigest: "cat-digest-1",
      usageLimits: {
        checkedAt: "2026-06-01T12:00:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
      },
      versionAdvisory: {
        status: "current",
        currentVersion: "1.0.0",
        latestVersion: "1.0.0",
        updateCommand: null,
        canUpdate: false,
        checkedAt: "2026-06-01T12:00:00.000Z",
        message: null,
      },
    });
    const baseConfig: ServerConfig = {
      ...expandCompactServerConfig({
        ...baseCompactConfig,
        providers: [provider],
        sparseSettings: {},
      }),
      settings: { ...DEFAULT_SERVER_SETTINGS, automaticGitFetchInterval: Duration.seconds(30) },
      serverTime: "2026-06-01T12:00:00.000Z",
    };

    const baseDigest = serverConfigSnapshotDigest(baseConfig);
    const clientCachedConfig: ServerConfig = {
      ...baseConfig,
      serverTime: "2026-06-01T12:05:00.000Z",
      lastEventLoopStall: { detectedAt: "2026-06-01T12:04:00.000Z", durationMs: 2500, cpuCount: 8 },
      settings: { ...baseConfig.settings, automaticGitFetchInterval: Duration.millis(30_000) },
      providers: [
        {
          ...provider,
          checkedAt: "2026-06-01T12:05:00.000Z",
          loadedCatalogDigest: "cat-digest-1",
          slashCommands: [{ name: "compact" }, { name: "review" }],
          skills: [{ name: "deploy", path: "/skills/deploy", enabled: true }],
          usageLimits: { ...provider.usageLimits!, checkedAt: "2026-06-01T12:05:00.000Z" },
          versionAdvisory: { ...provider.versionAdvisory!, checkedAt: "2026-06-01T12:05:00.000Z" },
        },
      ],
    };
    expect(serverConfigSnapshotDigest(clientCachedConfig)).toBe(baseDigest);
    expect(
      serverConfigSnapshotDigest({
        ...baseConfig,
        providers: [{ ...provider, catalogDigest: "cat-digest-2" }],
      }),
    ).not.toBe(baseDigest);

    const rebuilt = expandSnapshotUnchangedConfig(
      clientCachedConfig,
      serverConfigSnapshotUnchangedEvent({
        ...baseConfig,
        serverTime: "2026-06-01T12:10:00.000Z",
        providers: [
          {
            ...provider,
            checkedAt: "2026-06-01T12:10:00.000Z",
            usageLimits: { ...provider.usageLimits!, checkedAt: "2026-06-01T12:10:00.000Z" },
            versionAdvisory: { ...provider.versionAdvisory!, checkedAt: null },
          },
        ],
      }),
    );
    expect(rebuilt.serverTime).toBe("2026-06-01T12:10:00.000Z");
    expect(rebuilt.lastEventLoopStall).toBeUndefined();
    expect(rebuilt.providers[0]).toMatchObject({
      checkedAt: "2026-06-01T12:10:00.000Z",
      loadedCatalogDigest: "cat-digest-1",
      slashCommands: [{ name: "compact" }, { name: "review" }],
      usageLimits: { checkedAt: "2026-06-01T12:10:00.000Z" },
      versionAdvisory: { checkedAt: null },
    });
  });
});
