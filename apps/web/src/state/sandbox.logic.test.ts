import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionProfile,
  SshConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  hasPeerFallbackModels,
  providerNeedsSignInBeforeSend,
  withPeerFallbackModels,
} from "../components/chat/providerSignIn.logic";
import {
  collectConnectedChatsForSandbox,
  collectSandboxEnvironmentIds,
  enrichProviderModelsFromPeers,
  enrichProviderSlashCommandsFromPeers,
  extractSandboxNameFromCatalogEntry,
  findDeletedSandboxEnvironmentIds,
  findMatchingSandboxEnvironmentIds,
  formatSandboxDisplayLabel,
  isSandboxAsleepErrorMessage,
  isSandboxCatalogEntry,
  isSandboxDeletedErrorMessage,
  resolveDraftSandboxIndicator,
  resolvePreferredNewThreadProjectRef,
  resolveSandboxSleepState,
  selectDisconnectedConnectableSandboxes,
  selectSandboxHostEnvironmentId,
  type SandboxAutoSleepThreadLike,
  type SandboxConnectedChatThreadLike,
  shouldForgetDeletedSandboxEnvironment,
  shouldSleepSandboxAfterSettlingThread,
} from "./sandbox.logic";

const macEnv = EnvironmentId.make("env-mac");
const remoteEnv = EnvironmentId.make("env-remote");
const otherRemoteEnv = EnvironmentId.make("env-other-remote");
const sandboxEnv = EnvironmentId.make("env-sandbox");
const archivedMacEnv = EnvironmentId.make("env-mac-archived");

const defaultGrouping = selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS);

function makeSshEntry(input: {
  environmentId: EnvironmentId;
  label: string;
  alias: string;
  hostname?: string;
}): ConnectionCatalogEntry {
  return {
    target: new SshConnectionTarget({
      environmentId: input.environmentId,
      label: input.label,
      connectionId: `conn-${input.environmentId}`,
    }),
    profile: Option.some(
      new SshConnectionProfile({
        connectionId: `conn-${input.environmentId}`,
        environmentId: input.environmentId,
        label: input.label,
        target: {
          alias: input.alias,
          hostname: input.hostname ?? input.alias,
          username: "cole",
          port: null,
        },
      }),
    ),
    enabled: true,
  };
}

function makeProject(input: {
  id: string;
  environmentId: EnvironmentId;
  workspaceRoot: string;
  repoUrl?: string;
  canonicalKey?: string;
  archivedAt?: string | null;
  isScratch?: boolean;
}): EnvironmentProject {
  return {
    id: ProjectId.make(input.id),
    environmentId: input.environmentId,
    title: input.id,
    workspaceRoot: input.workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: input.archivedAt ?? null,
    isScratch: input.isScratch ?? false,
    repositoryIdentity: input.repoUrl
      ? {
          canonicalKey: input.canonicalKey ?? `github.com/acme/${input.id}`,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: input.repoUrl,
          },
          rootPath: input.workspaceRoot,
          provider: "github",
          owner: "acme",
          name: input.id,
        }
      : null,
  } as unknown as EnvironmentProject;
}

describe("sandbox.logic", () => {
  it("detects sandbox catalog entries from sbx- SSH targets and sbx labels while excluding primary and regular remotes", () => {
    const primaryEntry: ConnectionCatalogEntry = {
      target: new PrimaryConnectionTarget({
        environmentId: macEnv,
        label: "sbx primary",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      }),
      profile: Option.none(),
      enabled: true,
    };
    const sbxSshEntry = makeSshEntry({
      environmentId: sandboxEnv,
      label: "dev-box-1234",
      alias: "sbx-dev-box-1234",
    });
    const pairingEntry: ConnectionCatalogEntry = {
      target: new BearerConnectionTarget({
        environmentId: EnvironmentId.make("env-paired-sbx"),
        label: "sbx paired-box",
        connectionId: "conn-pair",
      }),
      profile: Option.none(),
      enabled: true,
    };
    const regularSshEntry = makeSshEntry({
      environmentId: remoteEnv,
      label: "Workstation",
      alias: "gpu-dev-box",
    });

    expect(isSandboxCatalogEntry(primaryEntry)).toBe(false);
    expect(isSandboxCatalogEntry(sbxSshEntry)).toBe(true);
    expect(isSandboxCatalogEntry(pairingEntry)).toBe(true);
    expect(isSandboxCatalogEntry(regularSshEntry)).toBe(false);

    expect(extractSandboxNameFromCatalogEntry(primaryEntry)).toBeNull();
    expect(extractSandboxNameFromCatalogEntry(sbxSshEntry)).toBe("dev-box-1234");
    expect(extractSandboxNameFromCatalogEntry(pairingEntry)).toBe("paired-box");
    expect(extractSandboxNameFromCatalogEntry(regularSshEntry)).toBeNull();
  });

  it("finds matching and deleted sandbox catalog entries without touching primary or non-sandbox remotes", () => {
    const pairedDeletedEnv = EnvironmentId.make("env-paired-deleted");
    const liveSandboxEnv = EnvironmentId.make("env-live-sbx");
    const deletedSshSandboxEnv = EnvironmentId.make("env-deleted-ssh-sbx");
    const primaryEntry: ConnectionCatalogEntry = {
      target: new PrimaryConnectionTarget({
        environmentId: macEnv,
        label: "sbx primary",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      }),
      profile: Option.none(),
      enabled: true,
    };
    const pairedEntry: ConnectionCatalogEntry = {
      target: new BearerConnectionTarget({
        environmentId: pairedDeletedEnv,
        label: "sbx gone-paired",
        connectionId: "conn-pair-gone",
      }),
      profile: Option.none(),
      enabled: false,
    };

    const catalog = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [macEnv, primaryEntry],
      [remoteEnv, makeSshEntry({ environmentId: remoteEnv, label: "VPS", alias: "my-vps" })],
      [
        liveSandboxEnv,
        makeSshEntry({
          environmentId: liveSandboxEnv,
          label: "alive-box",
          alias: "sbx-alive-box",
        }),
      ],
      [
        deletedSshSandboxEnv,
        makeSshEntry({
          environmentId: deletedSshSandboxEnv,
          label: "gone-box",
          alias: "sbx-gone-box",
        }),
      ],
      [pairedDeletedEnv, pairedEntry],
    ]);

    expect(
      findMatchingSandboxEnvironmentIds({
        sandboxName: "gone-box",
        catalogEntries: catalog,
        hostEnvironmentId: macEnv,
      }),
    ).toEqual([deletedSshSandboxEnv]);

    expect(
      findMatchingSandboxEnvironmentIds({
        sandboxName: "gone-paired",
        catalogEntries: catalog,
        hostEnvironmentId: macEnv,
      }),
    ).toEqual([pairedDeletedEnv]);

    expect(
      findDeletedSandboxEnvironmentIds({
        catalogEntries: catalog,
        liveSandboxes: [{ name: "alive-box", sshHost: "sbx-alive-box" }],
        hostEnvironmentId: macEnv,
      }),
    ).toEqual([deletedSshSandboxEnv, pairedDeletedEnv]);

    // Relay / persisted sandbox entries without an `sbx ` prefix or SSH alias are detected too.
    const liveRelayEnv = EnvironmentId.make("env-live-relay");
    const deletedRelayEnv = EnvironmentId.make("env-deleted-relay");
    const relayCatalog = new Map<EnvironmentId, ConnectionCatalogEntry>([
      ...catalog,
      [
        liveRelayEnv,
        {
          target: new BearerConnectionTarget({
            environmentId: liveRelayEnv,
            label: "alive-relay",
            connectionId: "conn-live-relay",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        deletedRelayEnv,
        {
          target: new BearerConnectionTarget({
            environmentId: deletedRelayEnv,
            label: "gone-relay",
            connectionId: "conn-gone-relay",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]);
    expect(
      findDeletedSandboxEnvironmentIds({
        catalogEntries: relayCatalog,
        liveSandboxes: [
          { name: "alive-box", sshHost: "sbx-alive-box" },
          { name: "alive-relay", sshHost: null, s3EnvironmentId: liveRelayEnv },
        ],
        hostEnvironmentId: macEnv,
        persistedSandboxIds: new Set([liveRelayEnv, deletedRelayEnv]),
      }),
    ).toEqual([deletedSshSandboxEnv, pairedDeletedEnv, deletedRelayEnv]);

    // Paired sbx-<name>, persisted fallback labels ("modal"), double-prefixed sandboxes
    // (sbx-infra-a1b2), and actively connected/connecting sandboxes must not be marked deleted,
    // while genuinely removed sbx-<name> entries still clean up.
    const hyphenPairedLiveEnv = EnvironmentId.make("env-hyphen-live");
    const hyphenPairedDeadEnv = EnvironmentId.make("env-hyphen-dead");
    const fallbackLabelLiveEnv = EnvironmentId.make("env-fallback-label-live");
    const doublePrefixLiveEnv = EnvironmentId.make("env-double-prefix-live");
    const barePrefixedLiveEnv = EnvironmentId.make("env-bare-prefixed-live");
    const activeConnEnv = EnvironmentId.make("env-active-conn");
    const realWorldCatalog = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        hyphenPairedLiveEnv,
        {
          target: new BearerConnectionTarget({
            environmentId: hyphenPairedLiveEnv,
            label: "sbx-paired-live",
            connectionId: "conn-hyphen-live",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        hyphenPairedDeadEnv,
        {
          target: new BearerConnectionTarget({
            environmentId: hyphenPairedDeadEnv,
            label: "sbx-paired-dead",
            connectionId: "conn-hyphen-dead",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        fallbackLabelLiveEnv,
        {
          target: new BearerConnectionTarget({
            environmentId: fallbackLabelLiveEnv,
            label: "modal",
            connectionId: "conn-fallback-label",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        doublePrefixLiveEnv,
        {
          target: new BearerConnectionTarget({
            environmentId: doublePrefixLiveEnv,
            label: "sbx-sbx-infra-a1b2",
            connectionId: "conn-double-prefix",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        barePrefixedLiveEnv,
        {
          target: new BearerConnectionTarget({
            environmentId: barePrefixedLiveEnv,
            label: "sbx-infra-a1b2",
            connectionId: "conn-bare-prefixed",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        activeConnEnv,
        {
          target: new BearerConnectionTarget({
            environmentId: activeConnEnv,
            label: "sbx-connecting-box",
            connectionId: "conn-active",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]);
    expect(
      findDeletedSandboxEnvironmentIds({
        catalogEntries: realWorldCatalog,
        liveSandboxes: [
          { name: "paired-live", sshHost: null },
          { name: "modal-backed-box", sshHost: null },
          { name: "sbx-infra-a1b2", sshHost: null },
        ],
        hostEnvironmentId: macEnv,
        persistedSandboxIds: new Set([fallbackLabelLiveEnv, activeConnEnv]),
        persistedSandboxNames: new Map([[fallbackLabelLiveEnv, "modal-backed-box"]]),
        activeEnvironmentIds: new Set([activeConnEnv]),
      }),
    ).toEqual([hyphenPairedDeadEnv]);
  });

  it("selects disconnected connectable sandboxes while excluding connected, disabled, and unconnectable ones", () => {
    const connectedEnv = EnvironmentId.make("env-connected-sbx");
    const disabledEnv = EnvironmentId.make("env-disabled-sbx");
    const disabledEntry = makeSshEntry({
      environmentId: disabledEnv,
      label: "sbx disabled-box",
      alias: "sbx-disabled-box",
    });

    const catalog = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        connectedEnv,
        makeSshEntry({
          environmentId: connectedEnv,
          label: "sbx connected-box",
          alias: "sbx-connected-box",
        }),
      ],
      [disabledEnv, { ...disabledEntry, enabled: false }],
    ]);

    const selected = selectDisconnectedConnectableSandboxes({
      sandboxes: [
        {
          name: "connected-box",
          sshHost: "sbx-connected-box",
          hasSshPlugin: true,
          hasT3Plugin: false,
        },
        {
          name: "disabled-box",
          sshHost: "sbx-disabled-box",
          hasSshPlugin: true,
          hasT3Plugin: false,
        },
        { name: "no-plugin-box", sshHost: null, hasSshPlugin: false, hasT3Plugin: false },
        { name: "asleep-ssh", sshHost: "sbx-asleep-ssh", hasSshPlugin: true, hasT3Plugin: false },
        { name: "awake-t3", sshHost: null, hasSshPlugin: false, hasT3Plugin: true },
      ],
      catalogEntries: catalog,
      hostEnvironmentId: macEnv,
    });

    expect(selected.map((sandbox) => sandbox.name)).toEqual(["asleep-ssh", "awake-t3"]);
  });

  it("collects persisted, catalog-detected, and matched sandbox IDs while pruning removed entries and protecting local", () => {
    const staleId = EnvironmentId.make("env-removed");
    const matchedId = EnvironmentId.make("env-matched");
    const catalog = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        macEnv,
        {
          target: new PrimaryConnectionTarget({
            environmentId: macEnv,
            label: "Mac",
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [remoteEnv, makeSshEntry({ environmentId: remoteEnv, label: "VPS", alias: "my-vps" })],
      [sandboxEnv, makeSshEntry({ environmentId: sandboxEnv, label: "sbx", alias: "sbx-a" })],
    ]);

    const ids = collectSandboxEnvironmentIds({
      catalogEntries: catalog,
      persistedSandboxIds: [macEnv, remoteEnv, staleId],
      matchedSandboxEnvironmentIds: [matchedId],
      localEnvironmentId: macEnv,
    });

    expect(ids.has(macEnv)).toBe(false);
    expect(ids.has(remoteEnv)).toBe(true);
    expect(ids.has(sandboxEnv)).toBe(true);
    expect(ids.has(matchedId)).toBe(true);
    expect(ids.has(staleId)).toBe(false);
  });

  it("redirects sandbox project refs to the local machine when present", () => {
    const macProj = makeProject({
      id: "mac-p",
      environmentId: macEnv,
      workspaceRoot: "/Users/cole/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });
    const remoteProj = makeProject({
      id: "remote-p",
      environmentId: remoteEnv,
      workspaceRoot: "/home/cole/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });
    const sandboxProj = makeProject({
      id: "sbx-p",
      environmentId: sandboxEnv,
      workspaceRoot: "/work/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });

    expect(
      resolvePreferredNewThreadProjectRef({
        projectRef: { environmentId: sandboxEnv, projectId: sandboxProj.id },
        projects: [sandboxProj, remoteProj, macProj],
        localEnvironmentId: macEnv,
        sandboxEnvironmentIds: new Set([sandboxEnv]),
        lastUsedNonSandboxEnvironmentId: remoteEnv,
        groupingSettings: defaultGrouping,
      }),
    ).toEqual({ environmentId: macEnv, projectId: macProj.id });
  });

  it("falls back to the last-used non-sandbox remote when the local machine lacks the project", () => {
    const remoteProj = makeProject({
      id: "remote-p",
      environmentId: remoteEnv,
      workspaceRoot: "/home/cole/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });
    const otherRemoteProj = makeProject({
      id: "other-p",
      environmentId: otherRemoteEnv,
      workspaceRoot: "/srv/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });
    const sandboxProj = makeProject({
      id: "sbx-p",
      environmentId: sandboxEnv,
      workspaceRoot: "/work/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });

    expect(
      resolvePreferredNewThreadProjectRef({
        projectRef: { environmentId: sandboxEnv, projectId: sandboxProj.id },
        projects: [otherRemoteProj, sandboxProj, remoteProj],
        localEnvironmentId: macEnv,
        sandboxEnvironmentIds: new Set([sandboxEnv]),
        lastUsedNonSandboxEnvironmentId: remoteEnv,
        groupingSettings: defaultGrouping,
      }),
    ).toEqual({ environmentId: remoteEnv, projectId: remoteProj.id });
  });

  it("starts new threads on the chosen default environment ahead of the local machine", () => {
    const macProj = makeProject({
      id: "mac-p",
      environmentId: macEnv,
      workspaceRoot: "/Users/cole/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });
    const remoteProj = makeProject({
      id: "remote-p",
      environmentId: remoteEnv,
      workspaceRoot: "/home/cole/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });
    const resolve = (defaultEnvironmentId: EnvironmentId) =>
      resolvePreferredNewThreadProjectRef({
        projectRef: { environmentId: macEnv, projectId: macProj.id },
        projects: [macProj, remoteProj],
        localEnvironmentId: macEnv,
        defaultEnvironmentId,
        groupingSettings: defaultGrouping,
      });

    expect(resolve(remoteEnv)).toEqual({ environmentId: remoteEnv, projectId: remoteProj.id });
    expect(resolve(otherRemoteEnv)).toEqual({ environmentId: macEnv, projectId: macProj.id });
  });

  it("matches across separate grouping mode via canonical repository identity or URL for sandbox origins", () => {
    const macProj = makeProject({
      id: "mac-p",
      environmentId: macEnv,
      workspaceRoot: "/Users/cole/repo",
      repoUrl: "git@github.com:acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });
    const sandboxProj = makeProject({
      id: "sbx-p",
      environmentId: sandboxEnv,
      workspaceRoot: "/work/repo",
      repoUrl: "https://github.com/acme/repo",
      canonicalKey: "github.com/acme/repo",
    });

    const separateGrouping = selectProjectGroupingSettings({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarProjectGroupingMode: "separate",
    });

    expect(
      resolvePreferredNewThreadProjectRef({
        projectRef: { environmentId: sandboxEnv, projectId: sandboxProj.id },
        projects: [sandboxProj, macProj],
        localEnvironmentId: macEnv,
        sandboxEnvironmentIds: new Set([sandboxEnv]),
        groupingSettings: separateGrouping,
      }),
    ).toEqual({ environmentId: macEnv, projectId: macProj.id });
  });

  it("preserves non-sandbox remote project when no local match exists, and honors preserveEnvironment", () => {
    const macOtherProj = makeProject({
      id: "mac-other",
      environmentId: archivedMacEnv,
      workspaceRoot: "/Users/cole/other",
      repoUrl: "https://github.com/acme/other.git",
      canonicalKey: "github.com/acme/other",
    });
    const remoteProj = makeProject({
      id: "remote-p",
      environmentId: remoteEnv,
      workspaceRoot: "/home/cole/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });
    const macSameProj = makeProject({
      id: "mac-p",
      environmentId: macEnv,
      workspaceRoot: "/Users/cole/repo",
      repoUrl: "https://github.com/acme/repo.git",
      canonicalKey: "github.com/acme/repo",
    });

    expect(
      resolvePreferredNewThreadProjectRef({
        projectRef: { environmentId: remoteEnv, projectId: remoteProj.id },
        projects: [macOtherProj, remoteProj],
        localEnvironmentId: macEnv,
        sandboxEnvironmentIds: new Set([sandboxEnv]),
        groupingSettings: defaultGrouping,
      }),
    ).toEqual({ environmentId: remoteEnv, projectId: remoteProj.id });

    expect(
      resolvePreferredNewThreadProjectRef({
        projectRef: { environmentId: remoteEnv, projectId: remoteProj.id },
        projects: [macSameProj, remoteProj],
        localEnvironmentId: macEnv,
        sandboxEnvironmentIds: new Set([sandboxEnv]),
        groupingSettings: defaultGrouping,
        preserveEnvironment: true,
      }),
    ).toEqual({ environmentId: remoteEnv, projectId: remoteProj.id });
  });
});

describe("formatSandboxDisplayLabel", () => {
  it("formats sandbox labels by stripping leading sbx prefix and ignoring blanks", () => {
    expect(formatSandboxDisplayLabel("sbx demo")).toBe("demo");
    expect(formatSandboxDisplayLabel("sbx-demo")).toBe("demo");
    expect(formatSandboxDisplayLabel("sbx-sbx-infra-a1b2")).toBe("sbx-infra-a1b2");
    expect(formatSandboxDisplayLabel("SBX my-box")).toBe("my-box");
    expect(formatSandboxDisplayLabel("demo")).toBe("demo");
    expect(formatSandboxDisplayLabel("   ")).toBeNull();
    expect(formatSandboxDisplayLabel(null)).toBeNull();
  });

  it("resolves sidebar draft sandbox indicators for new, existing, connected, and local drafts", () => {
    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "new", sandboxName: "custom-box", profile: "dev" },
        isSandboxEnvironment: false,
        environmentLabel: "MacBook",
      }),
    ).toEqual({ isSandbox: true, label: "custom-box", sleepState: null });

    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "new", profile: "t3-cloud" },
        isSandboxEnvironment: false,
        environmentLabel: "MacBook",
      }),
    ).toEqual({ isSandbox: true, label: "t3-cloud", sleepState: null });

    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "new" },
        isSandboxEnvironment: false,
        environmentLabel: "MacBook",
      }),
    ).toEqual({ isSandbox: true, label: null, sleepState: null });

    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "existing", sandboxName: "sbx awake-box" },
        isSandboxEnvironment: false,
        environmentLabel: "MacBook",
      }),
    ).toEqual({ isSandbox: true, label: "awake-box", sleepState: null });

    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "local" },
        isSandboxEnvironment: true,
        environmentLabel: "sbx runner-1",
      }),
    ).toEqual({ isSandbox: true, label: "runner-1", sleepState: null });

    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "local" },
        isSandboxEnvironment: false,
        environmentLabel: "MacBook",
      }),
    ).toEqual({ isSandbox: false, label: null, sleepState: null });

    const byEnv = new Map([[sandboxEnv, "asleep" as const]]);
    const byName = new Map([
      ["sleeping-box", "asleep" as const],
      ["waking-box", "waking" as const],
      ["sbx-infra-a1b2", "asleep" as const],
    ]);
    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "existing", sandboxName: "sbx sleeping-box" },
        isSandboxEnvironment: false,
        environmentLabel: "MacBook",
        sleepStateBySandboxName: byName,
      }),
    ).toEqual({ isSandbox: true, label: "sleeping-box", sleepState: "asleep" });
    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "existing", sandboxName: "sbx-infra-a1b2" },
        isSandboxEnvironment: false,
        environmentLabel: "MacBook",
        sleepStateBySandboxName: byName,
      }),
    ).toEqual({ isSandbox: true, label: "sbx-infra-a1b2", sleepState: "asleep" });
    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "local" },
        isSandboxEnvironment: true,
        environmentId: sandboxEnv,
        environmentLabel: "sbx runner-1",
        sleepStateByEnvironmentId: byEnv,
        sleepStateBySandboxName: byName,
      }),
    ).toEqual({ isSandbox: true, label: "runner-1", sleepState: "asleep" });
    expect(
      resolveDraftSandboxIndicator({
        sandboxTarget: { mode: "existing", sandboxName: "waking-box" },
        isSandboxEnvironment: false,
        environmentLabel: "MacBook",
        sleepStateBySandboxName: byName,
      }),
    ).toEqual({ isSandbox: true, label: "waking-box", sleepState: "waking" });
  });

  it("detects sbxctl asleep error messages case-insensitively", () => {
    expect(isSandboxAsleepErrorMessage("sbx: runner-1 is asleep; run sbx up runner-1")).toBe(true);
    expect(
      isSandboxAsleepErrorMessage("Sandbox sleeping due to SBX_SSH_NO_WAKE (no-wake requested)"),
    ).toBe(true);
    expect(isSandboxAsleepErrorMessage("Sandbox Runner-1 seems asleep right now")).toBe(true);
    expect(isSandboxAsleepErrorMessage('Run "sbx up mybox" to start it')).toBe(true);
    expect(isSandboxAsleepErrorMessage("Connection refused")).toBe(false);
    expect(isSandboxAsleepErrorMessage(null)).toBe(false);
    expect(isSandboxAsleepErrorMessage(undefined)).toBe(false);
  });

  it("resolves sandbox sleep state using priority rules", () => {
    // Local waking override beats everything.
    expect(
      resolveSandboxSleepState({
        isWaking: true,
        sandboxStatus: "asleep",
        connectionPhase: "connected",
        connectionError: "is asleep",
      }),
    ).toBe("waking");

    // Live connected session beats stale asleep status.
    expect(
      resolveSandboxSleepState({
        sandboxStatus: "asleep",
        connectionPhase: "connected",
        connectionError: null,
      }),
    ).toBe("awake");

    // Server reported asleep beats stale/absent connection errors.
    expect(
      resolveSandboxSleepState({
        sandboxStatus: "asleep",
        connectionPhase: "reconnecting",
        connectionError: null,
      }),
    ).toBe("asleep");

    // Server reported waking resolves to waking.
    expect(
      resolveSandboxSleepState({
        sandboxStatus: "waking",
        connectionPhase: "reconnecting",
      }),
    ).toBe("waking");

    // No-wake SSH error detects asleep immediately even while sbx status cache says awake.
    expect(
      resolveSandboxSleepState({
        sandboxStatus: "awake",
        connectionPhase: "error",
        connectionError: "Sandbox foo is asleep; run sbx up foo",
      }),
    ).toBe("asleep");

    // Stale awake status with non-asleep error remains awake.
    expect(
      resolveSandboxSleepState({
        sandboxStatus: "awake",
        connectionPhase: "reconnecting",
        connectionError: "Connection reset by peer",
      }),
    ).toBe("awake");

    expect(
      resolveSandboxSleepState({
        sandboxStatus: null,
        connectionPhase: "available",
        connectionError: null,
      }),
    ).toBeNull();
  });

  it("recognizes sandbox deleted error messages", () => {
    expect(isSandboxDeletedErrorMessage("sbx: no sandbox named foo")).toBe(true);
    expect(
      isSandboxDeletedErrorMessage(
        "ssh: Could not resolve hostname sbx-foo: nodename nor servname provided, or not known",
      ),
    ).toBe(true);
    expect(isSandboxDeletedErrorMessage("Sandbox foo was deleted")).toBe(true);
    expect(isSandboxDeletedErrorMessage("Connection refused")).toBe(false);
    expect(isSandboxDeletedErrorMessage(null)).toBe(false);
    expect(isSandboxDeletedErrorMessage(undefined)).toBe(false);
  });

  it("resolves deleted sandbox state while respecting waking, connected, and initial connecting phases", () => {
    for (const connectionPhase of ["reconnecting", "error", "offline", "available"] as const) {
      expect(
        resolveSandboxSleepState({
          sandboxStatus: null,
          connectionPhase,
          isDeleted: true,
        }),
      ).toBe("deleted");
    }

    // Do not flash deleted while a brand-new sandbox is connecting before status refreshes.
    expect(
      resolveSandboxSleepState({
        sandboxStatus: null,
        connectionPhase: "connecting",
        isDeleted: true,
      }),
    ).toBeNull();

    // Live connected session beats stale deleted flag.
    expect(
      resolveSandboxSleepState({
        sandboxStatus: null,
        connectionPhase: "connected",
        isDeleted: true,
      }),
    ).toBe("awake");

    // Local waking override beats deleted flag.
    expect(
      resolveSandboxSleepState({
        isWaking: true,
        connectionPhase: "reconnecting",
        isDeleted: true,
      }),
    ).toBe("waking");

    // Deleted error message beats stale awake or asleep status.
    expect(
      resolveSandboxSleepState({
        sandboxStatus: "awake",
        connectionPhase: "error",
        connectionError: "sbx: no sandbox named foo",
      }),
    ).toBe("deleted");
    expect(
      resolveSandboxSleepState({
        sandboxStatus: "asleep",
        connectionPhase: "reconnecting",
        connectionError: "sbx: no sandbox named foo",
      }),
    ).toBe("deleted");
  });

  it("retains deleted sandbox catalog entries that still hold chats", () => {
    expect(
      shouldForgetDeletedSandboxEnvironment({
        enabled: false,
        shellLoaded: false,
        threadCount: 3,
      }),
    ).toBe(true);
    expect(
      shouldForgetDeletedSandboxEnvironment({
        enabled: true,
        shellLoaded: false,
        threadCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldForgetDeletedSandboxEnvironment({
        enabled: true,
        shellLoaded: true,
        threadCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldForgetDeletedSandboxEnvironment({
        enabled: true,
        shellLoaded: true,
        threadCount: 2,
      }),
    ).toBe(false);
  });

  it("determines whether settling a thread should put its sandbox to sleep", () => {
    const now = "2026-12-07T12:00:00.000Z";
    const t1 = ThreadId.make("thread-1");
    const t2 = ThreadId.make("thread-2");
    const t3 = ThreadId.make("thread-3");
    const makeSandboxThread = (
      id: ThreadId,
      overrides: Partial<SandboxAutoSleepThreadLike> = {},
    ): SandboxAutoSleepThreadLike => ({
      id,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      snoozedUntil: null,
      snoozedAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingUserInputAt: null,
      pendingSubagentRequest: null,
      pendingGuestMessageCount: 0,
      latestUserMessageAt: null,
      latestRun: null,
      runtime: null,
      pendingBackgroundTasks: [],
      ...overrides,
    });

    // Only thread is settled and idle -> sleep.
    expect(
      shouldSleepSandboxAfterSettlingThread({
        settledThreadId: t1,
        sandboxThreads: [makeSandboxThread(t1, { settledOverride: "settled" })],
        now,
      }),
    ).toBe(true);

    // Other threads are settled, snoozed, archived, or deleted -> sleep.
    expect(
      shouldSleepSandboxAfterSettlingThread({
        settledThreadId: t1,
        sandboxThreads: [
          makeSandboxThread(t1, { settledOverride: "settled" }),
          makeSandboxThread(t2, { snoozedUntil: "2026-12-07T13:00:00.000Z" }),
          makeSandboxThread(t3, { archivedAt: "2026-12-06T00:00:00.000Z" }),
        ],
        now,
      }),
    ).toBe(true);

    // Target was unsettled in the meantime -> do not sleep.
    expect(
      shouldSleepSandboxAfterSettlingThread({
        settledThreadId: t1,
        sandboxThreads: [makeSandboxThread(t1, { settledOverride: "active" })],
        now,
      }),
    ).toBe(false);

    // Another live unsettled thread stays active -> do not sleep.
    expect(
      shouldSleepSandboxAfterSettlingThread({
        settledThreadId: t1,
        sandboxThreads: [
          makeSandboxThread(t1, { settledOverride: "settled" }),
          makeSandboxThread(t2, { settledOverride: null }),
        ],
        now,
      }),
    ).toBe(false);

    // Active runtime or run or background task or queued turn -> do not sleep.
    expect(
      shouldSleepSandboxAfterSettlingThread({
        settledThreadId: t1,
        sandboxThreads: [
          makeSandboxThread(t1, { settledOverride: "settled" }),
          makeSandboxThread(t2, {
            settledOverride: "settled",
            runtime: {
              status: "running",
              activeRunId: null,
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerName: "codex",
              lastError: null,
              updatedAt: now,
            },
          }),
        ],
        now,
      }),
    ).toBe(false);
    expect(
      shouldSleepSandboxAfterSettlingThread({
        settledThreadId: t1,
        sandboxThreads: [
          makeSandboxThread(t1, { settledOverride: "settled" }),
          makeSandboxThread(t2, {
            settledOverride: "settled",
            latestRun: {
              runId: "run-1" as never,
              threadId: t2,
              status: "waiting",
              state: "waiting",
              turnId: null,
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              assistantMessageId: null,
              lastError: null,
              providerThreadId: null,
            } as NonNullable<SandboxAutoSleepThreadLike["latestRun"]>,
          }),
        ],
        now,
      }),
    ).toBe(false);
    expect(
      shouldSleepSandboxAfterSettlingThread({
        settledThreadId: t1,
        sandboxThreads: [
          makeSandboxThread(t1, { settledOverride: "settled" }),
          makeSandboxThread(t2, {
            settledOverride: "settled",
            pendingBackgroundTasks: [{ id: "bg-1" }],
          }),
        ],
        now,
      }),
    ).toBe(false);
    expect(
      shouldSleepSandboxAfterSettlingThread({
        settledThreadId: t1,
        sandboxThreads: [
          makeSandboxThread(t1, { settledOverride: "settled" }),
          makeSandboxThread(t2, {
            settledOverride: "settled",
            latestUserMessageAt: "2026-12-07T11:59:30.000Z",
          }),
        ],
        now,
      }),
    ).toBe(false);
  });

  it("enriches sandbox provider slash commands from peer environments or Antigravity defaults until populated", () => {
    const antigravityDriver = ProviderDriverKind.make("antigravity");
    const makeProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: antigravityDriver,
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "warning",
      auth: { status: "unauthenticated" },
      checkedAt: "2026-12-07T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...overrides,
    });

    const sandboxAntigravity = makeProvider({
      workspaceSnapshots: [
        { cwd: "/work/repo", checkedAt: "2026-12-07T00:00:00.000Z", slashCommands: [], skills: [] },
      ],
    });
    const macAntigravity = makeProvider({
      auth: { status: "authenticated" },
      status: "ready",
      slashCommands: [
        { name: "swarm", description: "Coordinate swarm workers" },
        { name: "custom", description: "Custom command" },
      ],
    });
    const otherPeerAntigravity = makeProvider({
      slashCommands: [{ name: "peer-only", description: "Peer command" }],
    });

    // Prefers primary environment commands over other peers and fills matching workspaceSnapshots.
    const enrichedFromPrimary = enrichProviderSlashCommandsFromPeers({
      providers: [sandboxAntigravity],
      cwd: "/work/repo",
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([
        [remoteEnv, [otherPeerAntigravity]],
        [macEnv, [macAntigravity]],
        [sandboxEnv, [sandboxAntigravity]],
      ]),
    });
    expect(enrichedFromPrimary[0]?.slashCommands.map((c) => c.name)).toEqual(["swarm", "custom"]);
    expect(
      enrichedFromPrimary[0]?.workspaceSnapshots?.[0]?.slashCommands.map((c) => c.name),
    ).toEqual(["swarm", "custom"]);

    // Falls back to built-in Antigravity commands (including /swarm) when no peer has commands.
    const enrichedFromDefaults = enrichProviderSlashCommandsFromPeers({
      providers: [sandboxAntigravity],
      cwd: "/work/repo",
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([[sandboxEnv, [sandboxAntigravity]]]),
    });
    expect(enrichedFromDefaults[0]?.slashCommands.some((c) => c.name === "swarm")).toBe(true);

    // Leaves populated provider untouched (preserves array reference).
    const alreadyPopulated = makeProvider({
      slashCommands: [{ name: "native-live" }],
    });
    const inputList = [alreadyPopulated];
    const unchanged = enrichProviderSlashCommandsFromPeers({
      providers: inputList,
      cwd: "/work/repo",
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([[macEnv, [macAntigravity]]]),
    });
    expect(unchanged).toBe(inputList);

    // Ignores unloaded peer catalogDigest `/compact` stubs and synthetic-only `/usage-limits` entries.
    const unloadedMacStub = makeProvider({
      auth: { status: "authenticated" },
      status: "ready",
      catalogDigest: "digest-mac",
      slashCommands: [{ name: "compact" }],
    });
    const sandboxWithOnlyUsageLimits = makeProvider({
      slashCommands: [USAGE_LIMITS_COMMAND],
      workspaceSnapshots: [
        {
          cwd: "/work/repo",
          checkedAt: "2026-12-07T00:00:00.000Z",
          slashCommands: [USAGE_LIMITS_COMMAND],
          skills: [],
        },
      ],
    });
    const enrichedPastStub = enrichProviderSlashCommandsFromPeers({
      providers: [sandboxWithOnlyUsageLimits],
      cwd: "/work/repo",
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([
        [macEnv, [unloadedMacStub]],
        [sandboxEnv, [sandboxWithOnlyUsageLimits]],
      ]),
    });
    expect(enrichedPastStub[0]?.slashCommands.some((c) => c.name === "swarm")).toBe(true);
    expect(
      enrichedPastStub[0]?.slashCommands.some((c) => c.name === USAGE_LIMITS_COMMAND.name),
    ).toBe(true);
    expect(
      enrichedPastStub[0]?.workspaceSnapshots?.[0]?.slashCommands.some((c) => c.name === "swarm"),
    ).toBe(true);
    expect(
      enrichedPastStub[0]?.workspaceSnapshots?.[0]?.slashCommands.some(
        (c) => c.name === USAGE_LIMITS_COMMAND.name,
      ),
    ).toBe(true);

    // Enriches an unloaded local catalogDigest stub (e.g., before cwd scan or when cwd is null) without duplicating /compact.
    const enrichedUnloadedSelf = enrichProviderSlashCommandsFromPeers({
      providers: [unloadedMacStub],
      cwd: null,
      currentEnvironmentId: macEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([[macEnv, [unloadedMacStub]]]),
    });
    expect(enrichedUnloadedSelf[0]?.slashCommands.some((c) => c.name === "swarm")).toBe(true);
    expect(enrichedUnloadedSelf[0]?.slashCommands.filter((c) => c.name === "compact")).toHaveLength(
      1,
    );

    // Prefers a peer's workspace snapshot (which preserves descriptions) over stripped machine catalog names,
    // and backfills Antigravity descriptions when only loaded machine catalog names exist.
    const loadedMacWithWorkspace = makeProvider({
      auth: { status: "authenticated" },
      status: "ready",
      catalogDigest: "digest-mac",
      loadedCatalogDigest: "digest-mac",
      slashCommands: [{ name: "swarm" }, USAGE_LIMITS_COMMAND],
      workspaceSnapshots: [
        {
          cwd: "/Users/dev/repo",
          checkedAt: "2026-12-07T00:00:00.000Z",
          slashCommands: [
            { name: "swarm", description: "Live swarm description" },
            USAGE_LIMITS_COMMAND,
          ],
          skills: [],
        },
      ],
    });
    const fromPeerWorkspace = enrichProviderSlashCommandsFromPeers({
      providers: [sandboxAntigravity],
      cwd: "/work/repo",
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([[macEnv, [loadedMacWithWorkspace]]]),
    });
    expect(fromPeerWorkspace[0]?.slashCommands).toEqual([
      { name: "swarm", description: "Live swarm description" },
    ]);

    const loadedMacNamesOnly = makeProvider({
      auth: { status: "authenticated" },
      status: "ready",
      catalogDigest: "digest-mac",
      loadedCatalogDigest: "digest-mac",
      slashCommands: [{ name: "swarm" }, USAGE_LIMITS_COMMAND],
    });
    const fromPeerNamesOnly = enrichProviderSlashCommandsFromPeers({
      providers: [sandboxAntigravity],
      cwd: "/work/repo",
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([[macEnv, [loadedMacNamesOnly]]]),
    });
    expect(fromPeerNamesOnly[0]?.slashCommands.map((c) => c.name)).toEqual(["swarm"]);
    expect(fromPeerNamesOnly[0]?.slashCommands[0]?.description).toBeTruthy();
  });

  it("enriches empty pre-sign-in provider model catalogs from connected peers without losing sign-in state", () => {
    const macEnv = EnvironmentId.make("env-mac");
    const remoteEnv = EnvironmentId.make("env-remote");
    const sandboxEnv = EnvironmentId.make("env-sandbox");
    const antigravityDriver = ProviderDriverKind.make("antigravity");
    const makeProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: antigravityDriver,
      displayName: "Antigravity",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "warning",
      auth: { status: "unknown", type: "oauth-personal" },
      checkedAt: "2026-12-08T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      setup: { canAuthenticate: true, canInstall: true },
      ...overrides,
    });

    const sandboxAntigravity = makeProvider();
    const primaryModels: ServerProvider["models"] = [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
      { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
    ];
    const macAntigravity = makeProvider({
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal" },
      models: primaryModels,
    });
    const remoteAntigravity = makeProvider({
      status: "ready",
      auth: { status: "authenticated", type: "oauth-personal" },
      models: [{ slug: "remote-only", name: "Remote Only", isCustom: false, capabilities: null }],
    });

    // Prefers primary environment models over other peers and marks them as peer fallback.
    const enriched = enrichProviderModelsFromPeers({
      providers: [sandboxAntigravity],
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([
        [remoteEnv, [remoteAntigravity]],
        [macEnv, [macAntigravity]],
        [sandboxEnv, [sandboxAntigravity]],
      ]),
    });
    expect(enriched[0]?.models.map((m) => m.slug)).toEqual(["gemini-4-neon", "claude-opus-4-6"]);
    expect(hasPeerFallbackModels(enriched[0])).toBe(true);
    expect(hasPeerFallbackModels(macAntigravity)).toBe(false);
    expect(providerNeedsSignInBeforeSend(enriched[0])).toBe(true);

    // Does not borrow from another peer-fallback catalog.
    const peerOnlyFallback = makeProvider({
      models: withPeerFallbackModels(primaryModels),
    });
    const noRealPeerInput = [sandboxAntigravity];
    const noRealPeerResult = enrichProviderModelsFromPeers({
      providers: noRealPeerInput,
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([
        [macEnv, [peerOnlyFallback]],
        [sandboxEnv, [sandboxAntigravity]],
      ]),
    });
    expect(noRealPeerResult).toBe(noRealPeerInput);

    // Leaves errored, uninstalled, disabled, or already-populated providers untouched.
    const untouchedCases = [
      makeProvider({ status: "error" }),
      makeProvider({ installed: false }),
      makeProvider({ enabled: false }),
      makeProvider({
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "sandbox-live", name: "Sandbox Live", isCustom: false, capabilities: null },
        ],
      }),
    ];
    const untouchedResult = enrichProviderModelsFromPeers({
      providers: untouchedCases,
      currentEnvironmentId: sandboxEnv,
      primaryEnvironmentId: macEnv,
      providersByEnvironment: new Map([[macEnv, [macAntigravity]]]),
    });
    expect(untouchedResult).toBe(untouchedCases);
  });

  it("collects connected threads and drafts for a sandbox sorted by status and recency", () => {
    const devBoxEnv = EnvironmentId.make("env-dev-box");
    const relayBoxEnv = EnvironmentId.make("env-relay-box");
    const otherSandboxEnv = EnvironmentId.make("env-other-box");
    const catalogEntries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        devBoxEnv,
        makeSshEntry({
          environmentId: devBoxEnv,
          label: "sbx dev-box",
          alias: "sbx-dev-box",
        }),
      ],
      [
        relayBoxEnv,
        {
          target: new RelayConnectionTarget({
            environmentId: relayBoxEnv,
            label: "custom-relay-label",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        otherSandboxEnv,
        makeSshEntry({
          environmentId: otherSandboxEnv,
          label: "sbx other-box",
          alias: "sbx-other-box",
        }),
      ],
    ]);

    const makeThread = (
      id: string,
      envId: EnvironmentId,
      overrides: Partial<SandboxConnectedChatThreadLike> = {},
    ): SandboxConnectedChatThreadLike => ({
      id: ThreadId.make(id),
      environmentId: envId,
      title: `Thread ${id}`,
      branch: "main",
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      latestRun: null,
      runtime: null,
      updatedAt: "2026-12-07T10:00:00.000Z",
      createdAt: "2026-12-07T09:00:00.000Z",
      ...overrides,
    });

    const chats = collectConnectedChatsForSandbox({
      sandbox: { name: "dev-box", sshHost: "sbx-dev-box" },
      catalogEntries,
      hostEnvironmentId: macEnv,
      threads: [
        makeThread("settled-new", devBoxEnv, {
          settledOverride: "settled",
          updatedAt: "2026-12-07T12:00:00.000Z",
        }),
        makeThread("active-older", devBoxEnv, {
          updatedAt: "2026-12-07T10:30:00.000Z",
        }),
        makeThread("running-box", devBoxEnv, {
          runtime: {
            status: "running",
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "codex",
            lastError: null,
            updatedAt: "2026-12-07T11:00:00.000Z",
          },
          updatedAt: "2026-12-07T11:00:00.000Z",
        }),
        makeThread("archived-thread", devBoxEnv, { archivedAt: "2026-12-07T12:00:00.000Z" }),
        makeThread("deleted-thread", devBoxEnv, { deletedAt: "2026-12-07T12:00:00.000Z" }),
        makeThread("subagent-thread", devBoxEnv, {
          lineage: { relationshipToParent: "subagent" },
        }),
        makeThread("other-env-thread", otherSandboxEnv),
      ],
      drafts: [
        {
          draftId: "draft-targeted",
          environmentId: macEnv,
          sandboxTarget: { mode: "existing", sandboxName: "dev-box" },
          branch: "feat/x",
          createdAt: "2026-12-07T11:30:00.000Z",
          promotedTo: null,
          prompt: "Draft targeting dev-box",
          hasUserContent: true,
        },
        {
          draftId: "draft-waiting-auth",
          environmentId: macEnv,
          sandboxTarget: { mode: "existing", sandboxName: "dev-box" },
          branch: null,
          createdAt: "2026-12-07T11:00:00.000Z",
          promotedTo: null,
          prompt: "",
          hasUserContent: false,
        },
        {
          draftId: "draft-dispatching",
          environmentId: macEnv,
          sandboxTarget: { mode: "new" },
          branch: null,
          createdAt: "2026-12-07T12:15:00.000Z",
          promotedTo: null,
          prompt: "",
          hasUserContent: false,
        },
        {
          draftId: "draft-promoted",
          environmentId: devBoxEnv,
          branch: null,
          createdAt: "2026-12-07T12:20:00.000Z",
          promotedTo: { environmentId: devBoxEnv, threadId: ThreadId.make("running-box") },
          prompt: "Already sent",
          hasUserContent: true,
        },
      ],
      activeDispatches: new Map([
        [
          "draft-waiting-auth",
          {
            phase: "waiting_auth",
            sandboxName: "dev-box",
            stageLabel: "Waiting for Antigravity sign-in in dev-box…",
            queuedPromptPreview: "Auth prompt",
            authRequest: { providerName: "Antigravity" },
          },
        ],
        [
          "draft-dispatching",
          {
            phase: "ensuring",
            sandboxName: "dev-box",
            stageLabel: "Creating sandbox…",
            queuedPromptPreview: "Queued prompt",
          },
        ],
      ]),
    });

    expect(
      chats.map((chat) => ({
        key: chat.key,
        status: chat.status,
        title: chat.title,
      })),
    ).toEqual([
      { key: `${devBoxEnv}:running-box`, status: "running", title: "Thread running-box" },
      { key: "draft:draft-waiting-auth", status: "waiting_auth", title: "Auth prompt" },
      { key: `${devBoxEnv}:active-older`, status: "active", title: "Thread active-older" },
      { key: "draft:draft-dispatching", status: "draft", title: "Queued prompt" },
      { key: "draft:draft-targeted", status: "draft", title: "Draft targeting dev-box" },
      { key: `${devBoxEnv}:settled-new`, status: "settled", title: "Thread settled-new" },
    ]);

    const relayChats = collectConnectedChatsForSandbox({
      sandbox: { name: "relay-box", sshHost: null, s3EnvironmentId: relayBoxEnv },
      catalogEntries,
      hostEnvironmentId: macEnv,
      threads: [makeThread("relay-thread", relayBoxEnv)],
    });
    expect(relayChats.map((chat) => chat.key)).toEqual([`${relayBoxEnv}:relay-thread`]);

    const asleepChats = collectConnectedChatsForSandbox({
      sandbox: { name: "dev-box", sshHost: "sbx-dev-box", status: "asleep" },
      catalogEntries,
      hostEnvironmentId: macEnv,
      threads: [
        makeThread("stale-running", devBoxEnv, {
          runtime: {
            status: "running",
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "codex",
            lastError: null,
            updatedAt: "2026-12-07T11:00:00.000Z",
          },
        }),
        makeThread("stale-settled-running", devBoxEnv, {
          settledOverride: "settled",
          runtime: {
            status: "running",
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "codex",
            lastError: null,
            updatedAt: "2026-12-07T11:00:00.000Z",
          },
        }),
      ],
    });
    expect(asleepChats.map((chat) => ({ threadId: chat.threadId, status: chat.status }))).toEqual([
      { threadId: ThreadId.make("stale-running"), status: "active" },
      { threadId: ThreadId.make("stale-settled-running"), status: "settled" },
    ]);
  });

  it("selects local/primary host first and falls back to connected non-sandbox relay hosts", () => {
    const relayHostEnv = EnvironmentId.make("env-relay-host");
    const relaySandboxEnv = EnvironmentId.make("env-relay-sbx");
    const offlineHostEnv = EnvironmentId.make("env-offline-host");
    const catalogEntries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        relaySandboxEnv,
        {
          target: new RelayConnectionTarget({ environmentId: relaySandboxEnv, label: "sbx-box" }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        offlineHostEnv,
        {
          target: new RelayConnectionTarget({
            environmentId: offlineHostEnv,
            label: "Offline Mac",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        relayHostEnv,
        {
          target: new RelayConnectionTarget({ environmentId: relayHostEnv, label: "Work Mac" }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]);
    const connectionPhases = new Map<EnvironmentId, string>([
      [relaySandboxEnv, "connected"],
      [offlineHostEnv, "offline"],
      [relayHostEnv, "connected"],
    ]);

    expect(
      selectSandboxHostEnvironmentId({
        localEnvironmentId: macEnv,
        primaryEnvironmentId: remoteEnv,
        catalogEntries,
        connectionPhases,
        sandboxEnvironmentIds: new Set([relaySandboxEnv]),
      }),
    ).toBe(macEnv);

    expect(
      selectSandboxHostEnvironmentId({
        localEnvironmentId: null,
        primaryEnvironmentId: null,
        catalogEntries,
        connectionPhases,
        sandboxEnvironmentIds: new Set([relaySandboxEnv]),
      }),
    ).toBe(relayHostEnv);

    expect(
      selectSandboxHostEnvironmentId({
        localEnvironmentId: null,
        primaryEnvironmentId: null,
        catalogEntries,
        connectionPhases,
        sandboxEnvironmentIds: new Set([relaySandboxEnv]),
        excludeEnvironmentId: relayHostEnv,
      }),
    ).toBeNull();
  });
});
