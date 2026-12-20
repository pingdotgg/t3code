import { describe, expect, it, vi } from "vite-plus/test";
import {
  EnvironmentId,
  SourceControlProviderKind,
  makeProviderSettingsSchema,
} from "@t3tools/contracts";
import { UNKNOWN_SOURCE_CONTROL_CLIENT } from "@t3tools/client-runtime/source-control-clients";
import * as Schema from "effect/Schema";
import { mSource, type Msg } from "gt-react";

import {
  filterAvailableSettingsSearchItems,
  getSettingsSearchTargetScope,
  getThreadAutoSettlementSearchAvailability,
  isSettingsSearchScopeAvailable,
  movedSettingsPath,
  searchSettings,
  settingsNavGroups,
  SETTINGS_NAV_LABELS,
  SETTINGS_SEARCH_ITEMS,
  SETTINGS_SECTION_LABELS,
  sourceControlHostSearchItems,
  sourceControlHostSettingsSearchId,
  type SettingsSearchItem,
} from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "network-access",
    title: "Network access",
    to: "/settings/access",
    searchTerms: ["remote pairing backend"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

describe("searchSettings", () => {
  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("network", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("sharing", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    const spanish = (message: string | Msg) =>
      message === "Word wrap" ? "Ajuste de línea" : mSource(message);
    expect(searchSettings("ajuste", ITEMS, spanish).map((item) => item.id)).toEqual(["word-wrap"]);
    const sourceControlItems: ReadonlyArray<SettingsSearchItem> = [
      { id: "commit-style", title: "Commit style", to: "/settings/source-control" },
    ];
    for (const [section, nav] of [
      ["Versionshantering och ärenden", "Versioner och ärenden"],
      ["Page title", "Navigation: localized suffix"],
    ] as const) {
      const translate = (message: string | Msg) =>
        message === SETTINGS_NAV_LABELS["/settings/source-control"]
          ? nav
          : message === SETTINGS_SECTION_LABELS["/settings/source-control"]
            ? section
            : mSource(message);
      for (const query of [section, nav]) {
        expect(
          searchSettings(query, sourceControlItems, translate).map((item) => item.id),
          query,
        ).toEqual(["commit-style"]);
      }
    }
    for (const query of ["fallback", "fallback agent", "fallback model"]) {
      expect(searchSettings(query)[0]).toMatchObject({
        id: "fallback-model",
        to: "/settings/threads",
        scope: "environment-defaults",
      });
    }
  });

  it("ranks a setting by its displayed title in the active language", () => {
    const items: ReadonlyArray<SettingsSearchItem> = [
      { id: "dictation", title: "Dictation", to: "/settings/general", searchTerms: ["language"] },
      {
        id: "speech-language",
        title: "Speech language",
        to: "/settings/general",
        searchTerms: ["dictation"],
      },
      { id: "language", title: "Language", to: "/settings/general" },
    ];
    const german: Record<string, string> = {
      "Speech language": "Diktiersprache",
      language: "Sprache",
      Language: "Sprache",
    };
    const ids = (query: string) =>
      searchSettings(query, items, (message) => german[mSource(message)] ?? mSource(message)).map(
        (item) => item.id,
      );

    expect(ids("Sprache")).toEqual(["language", "speech-language", "dictation"]);
    expect(ids("Language")).toEqual(["language", "speech-language", "dictation"]);
  });

  it("shows the Secrets page in nav and search only when an environment enables secret providers", () => {
    const availability = {
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      hasThreadAutoSettlement: false,
    };
    for (const enabled of [false, true]) {
      const navPaths = settingsNavGroups(enabled, false, false).flatMap((group) => group.paths);
      const searchPaths = searchSettings(
        "1password",
        filterAvailableSettingsSearchItems({
          ...availability,
          hasSecretProvidersEnvironment: enabled,
        }),
      ).map((item) => item.to);
      expect(navPaths.includes("/settings/secrets")).toBe(enabled);
      expect(searchPaths.includes("/settings/secrets")).toBe(enabled);
    }
  });

  it("shows the Tools page in nav and search only when an environment has the Labs MCP gateway on", () => {
    for (const enabled of [false, true]) {
      const navPaths = settingsNavGroups(false, enabled, false).flatMap((group) => group.paths);
      const searchPaths = searchSettings(
        "mcp",
        filterAvailableSettingsSearchItems({
          hasCloudPublicConfig: false,
          hasEnvironment: true,
          hasProviderSettingsEnvironment: true,
          canManageLocalBackend: false,
          hasThreadAutoSettlement: false,
          hasMcpGatewayEnvironment: enabled,
        }),
      ).map((item) => item.to);
      expect(navPaths.includes("/settings/tools")).toBe(enabled);
      expect(searchPaths.includes("/settings/tools")).toBe(enabled);
    }
  });

  it("always shows the Bot page in nav and search so it can be enabled", () => {
    for (const enabled of [false, true]) {
      const navPaths = settingsNavGroups(false, false, enabled).flatMap((group) => group.paths);
      const searchItems = filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        canManageLocalBackend: false,
        hasThreadAutoSettlement: false,
        hasBotEnvironment: enabled,
      });
      for (const query of [
        "bot name",
        "pet icon",
        "custom instructions",
        "entry position",
        "subagent history",
        "wechat connection",
      ]) {
        const tos = searchSettings(query, searchItems).map((item) => item.to);
        expect(tos.includes("/settings/bot"), query).toBe(true);
        expect(tos.includes("/settings/agents"), query).toBe(false);
      }
      for (const [id, query] of [
        ["bot-entry-placement", "bot entry placement"],
        ["bot-activity-window", "bot subagent history"],
        ["bot-wechat", "bot wechat connection"],
        ["bot-supervision-model", "supervision model"],
      ] as const) {
        expect(searchSettings(query, searchItems).map((item) => item.id)).toContain(id);
      }
      expect(navPaths.includes("/settings/bot")).toBe(true);
      expect(navPaths[navPaths.indexOf("/settings/bot") + 1]).toBe("/settings/providers");
    }
    expect(
      searchSettings(
        "bot model",
        filterAvailableSettingsSearchItems({
          hasCloudPublicConfig: false,
          hasEnvironment: true,
          hasProviderSettingsEnvironment: true,
          canManageLocalBackend: false,
          hasThreadAutoSettlement: false,
          hasBotEnvironment: true,
        }),
      ).find((item) => item.id === "bot-model")?.to,
    ).toBe("/settings/bot");
  });

  it("hides Meituan integration from sidebar nav and /settings/meituan search entries until enabled", () => {
    const disabledNavPaths = settingsNavGroups(false, false, false, false).flatMap(
      (group) => group.paths,
    );
    const enabledNavPaths = settingsNavGroups(false, false, false, true).flatMap(
      (group) => group.paths,
    );
    expect(disabledNavPaths).not.toContain("/settings/meituan");
    expect(enabledNavPaths).toContain("/settings/meituan");
    expect(enabledNavPaths[enabledNavPaths.indexOf("/settings/connections") + 1]).toBe(
      "/settings/meituan",
    );
    expect(enabledNavPaths[enabledNavPaths.indexOf("/settings/meituan") + 1]).toBe(
      "/settings/access",
    );
    expect(disabledNavPaths[disabledNavPaths.indexOf("/settings/connections") + 1]).toBe(
      "/settings/access",
    );

    const disabledSearchPaths = searchSettings(
      "meituan",
      filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        canManageLocalBackend: false,
        hasThreadAutoSettlement: false,
        hasMeituanIntegrationEnvironment: false,
      }),
    ).map((item) => item.to);
    expect(disabledSearchPaths).toContain("/settings/labs");
    expect(disabledSearchPaths).not.toContain("/settings/meituan");

    const enabledSearchPaths = searchSettings(
      "meituan",
      filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        canManageLocalBackend: false,
        hasThreadAutoSettlement: false,
        hasMeituanIntegrationEnvironment: true,
      }),
    ).map((item) => item.to);
    expect(enabledSearchPaths).toContain("/settings/labs");
    expect(enabledSearchPaths).toContain("/settings/meituan");
  });

  it("finds where subagents and side chats open by any of its names", () => {
    for (const query of ["side panel", "subagent", "side chat", "linked thread", "middle click"]) {
      expect(searchSettings(query).map((item) => item.id)).toContain("side-thread-open-target");
    }
  });

  it("finds agent profiles on the subagents page below providers", () => {
    expect(searchSettings("agent profiles")[0]).toMatchObject({
      id: "delegation-profiles",
      to: "/settings/agents",
    });
    const paths = settingsNavGroups(false, false, false).flatMap((group) => group.paths);
    expect(paths[paths.indexOf("/settings/providers") + 1]).toBe("/settings/agents");
  });

  it("finds the Scheduled tasks page", () => {
    expect(searchSettings("scheduled tasks")[0]).toMatchObject({
      id: "scheduled-tasks",
      to: "/settings/scheduled-tasks",
    });
  });

  it("matches normalized title substrings", () => {
    expect(searchSettings("  WORD   WRAP  ", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("glass").map((item) => item.id)).toEqual(["setting-glass-opacity"]);
    expect(searchSettings("panel animations").map((item) => item.id)).toEqual(["panel-animations"]);
    expect(searchSettings("thè\u{1ab0}mes")[0]?.id).toBe("theme");
    const localeLowerCase = vi.spyOn(String.prototype, "toLocaleLowerCase").mockReturnValue("gıt");
    try {
      expect(searchSettings("GIT")[0]?.id).toBe("git-fetch-interval");
      expect(localeLowerCase).not.toHaveBeenCalled();
    } finally {
      localeLowerCase.mockRestore();
    }
    expect(searchSettings("xyzzy")).toEqual([]);
    const contextualItems: ReadonlyArray<SettingsSearchItem> = [
      { id: "source", title: "Example", to: "/settings/source-control" },
      { id: "access", title: "Example", to: "/settings/access" },
    ];
    for (const query of ["ci", "md", "min", "io", "eyik"]) {
      expect(searchSettings(query, contextualItems), query).toEqual([]);
    }
  });

  it("finds settings by the section heading they sit under", () => {
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    expect(ids("creation")).toEqual(
      expect.arrayContaining([
        "storage-worktrees-location",
        "worktree-submodules",
        "start-from-origin",
      ]),
    );
    expect(ids("confirmations")).toEqual(
      expect.arrayContaining(["unpin-confirmation", "terminal-close-confirmation"]),
    );
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("pairing remote", ITEMS).map((item) => item.id)).toEqual([
      "network-access",
    ]);
    expect(
      searchSettings("remote pairing")
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["network-access", "connections-environment"]);
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      hasThreadAutoSettlement: false,
    });

    const gatedIds = new Set<string>([
      "follow-change-request-templates",
      "git-fetch-interval",
      "network-access",
      "publish-agent-activity",
      "provider-health-check-interval",
      "source-control-writer-model",
      "review-guide-model",
      "review-guide-instructions",
      "source-control-writing-style",
      "t3-connect",
      "hold-webhooks-while-offline",
      "tailscale-https",
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "linked-environments",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("finds linked environments on a remote host without local maintenance access", () => {
    const availability = {
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      localEnvironmentDisabled: true,
      hasThreadAutoSettlement: false,
    };
    const results = (hasPeerLinkHost: boolean) =>
      searchSettings(
        "linked environments",
        filterAvailableSettingsSearchItems({ ...availability, hasPeerLinkHost }),
      );
    expect(results(false).map((item) => item.id)).not.toContain("linked-environments");
    expect(results(true)).toContainEqual(
      expect.objectContaining({
        id: "linked-environments",
        to: "/settings/connections",
        targetId: "linked-environments",
      }),
    );
  });

  it("finds the Welcome page only where a primary computer can open it", () => {
    const availability = {
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      hasThreadAutoSettlement: false,
    };
    const ids = (hasPrimaryEnvironment: boolean) =>
      searchSettings(
        "welcome page",
        filterAvailableSettingsSearchItems({ ...availability, hasPrimaryEnvironment }),
      ).map((item) => item.id);
    // Hosted web reaches remote computers but has no primary one to set up.
    expect(ids(false)).not.toContain("welcome-page");
    expect(ids(true)).toContain("welcome-page");
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/keybindings",
    });
  });

  it("sends commands without a default binding to the section", () => {
    expect(searchSettings("thread.regenerateTitle")[0]).toMatchObject({
      id: "keybinding-thread.regenerateTitle",
      targetId: "keybindings",
    });
    expect(searchSettings("sidebar.toggle")[0]?.targetId).toBeUndefined();
  });

  it("finds rows by the titles shown on their pages", () => {
    for (const [title, id] of [
      ["Automatic worktree cleanup", "storage-worktrees"],
      ["Delete settled worktrees", "storage-worktrees"],
      ["Delete worktrees with deleted threads", "storage-worktrees"],
      ["Worktree cleanup", "storage-worktrees"],
      ["Delete merged worktrees", "auto-delete-merged-branches"],
      ["Automatically delete merged branches and worktrees", "auto-delete-merged-branches"],
      ["Delete old browser artifacts", "storage-artifacts"],
      ["Delete old rotated logs", "storage-artifacts"],
      ["Custom search URL", "browser-search-engine"],
      ["Native sessions", "providers"],
      ["CODEX_HOME path", "providers"],
      ["Shadow home path", "providers"],
      ["ChatGPT account", "providers"],
      ["Live Processes", "diagnostics"],
      ["Most Common Failures", "diagnostics"],
      ["Top Span Names", "diagnostics"],
      ["Slowest Spans", "diagnostics"],
      ["Third-party notices", "open-source-licenses"],
      ["Your dictionary", "speech-dictionary"],
    ] as const) {
      expect(searchSettings(title)[0]?.id, title).toBe(id);
    }
  });

  it("finds the shared dictionary by its displayed Simplified Chinese heading", () => {
    const chinese: Record<string, string> = {
      "Shared dictionary": "共享词典",
      "speech voice transcription vocabulary shared dictionary team environment glossary":
        "语音转写词汇 共享词典 团队 环境 术语表",
    };

    expect(
      searchSettings(
        "共享词典",
        SETTINGS_SEARCH_ITEMS,
        (message) => chinese[mSource(message)] ?? mSource(message),
      ).map((item) => item.id),
    ).toContain("speech-project-dictionary");
  });

  it("finds the project page for its Pin switch", () => {
    for (const query of ["pin", "pin project", "pinned projects"]) {
      expect(
        searchSettings(query).map((item) => item.id),
        query,
      ).toContain("project-overview");
    }
  });

  it("keeps catalog result ids unique", () => {
    const ids = SETTINGS_SEARCH_ITEMS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("opens Labs search results under All environments", () => {
    const labsItems = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      hasThreadAutoSettlement: true,
      hasPrimaryEnvironment: true,
      managedTunnelActive: true,
      hasPeerLinkHost: true,
      hasFastWorktreeCheckoutEnvironment: true,
      hasTextGeneratorsEnvironment: true,
      hasSecretProvidersEnvironment: true,
      hasMcpGatewayEnvironment: true,
    }).filter((item) => item.to === "/settings/labs");

    const blockedInAllScope = labsItems
      .filter(
        (item) =>
          !isSettingsSearchScopeAvailable(getSettingsSearchTargetScope(item.id)!.scope, "all"),
      )
      .map((item) => item.id);

    // The Bot lab is deliberately environment-scoped (it configures one environment's bot),
    // so unlike the feature-flag labs it is not reachable from All environments.
    expect(blockedInAllScope).toEqual(["bot-beta"]);
  });

  it("opens commit and pull request writing targets from project and checkout scopes", () => {
    for (const id of ["source-control-writing-style", "follow-change-request-templates"]) {
      const scope = getSettingsSearchTargetScope(id)!.scope;
      expect(isSettingsSearchScopeAvailable(scope, "project")).toBe(true);
      expect(isSettingsSearchScopeAvailable(scope, "checkout")).toBe(true);
    }
  });
});

describe("settings search targets", () => {
  it("requires an environment for the resolved telemetry export destination", () => {
    const result = searchSettings("OpenTelemetry export").find(
      (item) => item.id === "telemetry-export",
    )!;
    const target = getSettingsSearchTargetScope(result.targetId ?? result.id)!;
    expect(isSettingsSearchScopeAvailable(target.scope, "all")).toBe(false);
    expect(isSettingsSearchScopeAvailable(target.scope, "project")).toBe(false);
    expect(isSettingsSearchScopeAvailable(target.scope, "environment")).toBe(true);
  });

  it("keeps environment-wide settings out of project scopes", () => {
    const updates = getSettingsSearchTargetScope("provider-update-checks")!;
    expect(updates.scope).toBe("environment-defaults");
    expect(isSettingsSearchScopeAvailable(updates.scope, "environment")).toBe(true);
    expect(isSettingsSearchScopeAvailable(updates.scope, "all")).toBe(true);
    expect(isSettingsSearchScopeAvailable(updates.scope, "project")).toBe(false);
    const fallback = getSettingsSearchTargetScope("fallback-model")!;
    expect(fallback.scope).toBe("environment-defaults");
    expect(isSettingsSearchScopeAvailable(fallback.scope, "environment")).toBe(true);
    expect(isSettingsSearchScopeAvailable(fallback.scope, "all")).toBe(true);
    expect(isSettingsSearchScopeAvailable(fallback.scope, "project")).toBe(false);
    for (const id of ["response-streaming", "speech-project-dictionary", "project-actions"]) {
      expect(getSettingsSearchTargetScope(id)?.scope).toBe("project-defaults");
    }
    for (const scope of ["all", "environment", "project"] as const) {
      expect(isSettingsSearchScopeAvailable("project-defaults", scope)).toBe(true);
    }
    for (const id of [
      "tool-call-visibility",
      "boring-sidebar",
      "side-thread-open-target",
      "delegation-profiles",
    ]) {
      const target = getSettingsSearchTargetScope(id)!;
      expect(target.scope).toBeNull();
      for (const scope of ["all", "environment", "project", "checkout"] as const) {
        expect(isSettingsSearchScopeAvailable(target.scope, scope)).toBe(true);
      }
    }
  });
});

describe("auto-settlement search availability", () => {
  function environment(id: string, { connected = true, loaded = true } = {}) {
    return {
      environmentId: EnvironmentId.make(id),
      connection: { phase: connected ? ("connected" as const) : ("offline" as const) },
      serverConfig: loaded ? { environment: { capabilities: {} } } : null,
    };
  }

  const capable = environment("capable");
  const offline = environment("offline", { connected: false });
  const loading = environment("loading", { loaded: false });
  const environments = [capable, offline, loading];

  it("keeps results discoverable when one connected environment supports them", () => {
    const availability = getThreadAutoSettlementSearchAvailability(environments);
    expect(availability.eligibleEnvironmentIds).toEqual([capable.environmentId]);
    const items = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      hasThreadAutoSettlement: availability.eligibleEnvironmentIds.length > 0,
    });
    expect(searchSettings("auto-settle", items).map((item) => item.id)).toEqual([
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "keep-threads-with-pull-requests",
    ]);
  });

  it.each([offline, loading])(
    "does not render the target on $environmentId or silently fall back",
    (selected) => {
      expect(
        getThreadAutoSettlementSearchAvailability(environments, {
          kind: "environment",
          environmentIds: [selected.environmentId],
        }),
      ).toEqual({ eligibleEnvironmentIds: [capable.environmentId], isTargetAvailable: false });
    },
  );

  it("ignores offline and unloaded targets when all connected targets support the setting", () => {
    const selected = [capable, offline, loading];
    expect(
      getThreadAutoSettlementSearchAvailability(selected, {
        kind: "all",
        environmentIds: selected.map((entry) => entry.environmentId),
      }).isTargetAvailable,
    ).toBe(true);
  });
});

describe("source control host search items", () => {
  const definition = {
    ...UNKNOWN_SOURCE_CONTROL_CLIENT,
    kind: SourceControlProviderKind.make("example"),
    label: "Example",
    searchKeywords: ["sample"],
    settings: makeProviderSettingsSchema({ apiToken: Schema.String }),
  };

  it("lists a host by its label, its keywords, and its settings fields", () => {
    const items = sourceControlHostSearchItems([UNKNOWN_SOURCE_CONTROL_CLIENT, definition]);
    expect(items.map((item) => mSource(item.title))).toEqual(["Example credentials"]);
    expect(searchSettings("sample apitoken", items).map((item) => item.id)).toEqual([
      sourceControlHostSettingsSearchId("example"),
    ]);
  });

  it("lists a host with credentials by its accounts, token and CLI", () => {
    const items = sourceControlHostSearchItems([
      {
        ...definition,
        credentials: {
          cliName: "ex",
          cliLabel: "Example CLI",
          loginCommand: "ex login",
          tokenEnvVar: "EX_TOKEN",
          tokenAccess: "access",
          newTokenUrl: (host) => `https://${host}/tokens`,
        },
      },
    ]);
    expect(items.map((item) => mSource(item.title))).toEqual(["Example accounts and token"]);
    expect(searchSettings("ex switch accounts", items)).toHaveLength(1);
  });

  it("finds enabled hosts without advertising disabled integrations", () => {
    expect(searchSettings("meituan").map((item) => item.id)).toContain("source-control");
    expect(searchSettings("ghes").map((item) => item.id)).toContain(
      sourceControlHostSettingsSearchId("github"),
    );
    expect(searchSettings("codeberg")).toEqual([]);
    expect(searchSettings("gitlab").map((item) => item.id)).toContain("source-control");
  });
});

describe("movedSettingsPath", () => {
  it("sends old links to the page their row moved to", () => {
    for (const anchor of ["side-thread-open-target", "side-threads"]) {
      expect(movedSettingsPath("/settings/chat", anchor)).toBe("/settings/agents");
    }
    expect(movedSettingsPath("/settings/chat", "delegation-profiles")).toBe("/settings/agents");
    expect(movedSettingsPath("/settings/source-control", "issue-trackers")).toBe(
      "/settings/requirements",
    );
    expect(movedSettingsPath("/settings/general", "text-generation-model")).toBe(
      "/settings/threads",
    );
    expect(movedSettingsPath("/settings/connections", "authorized-clients")).toBe(
      "/settings/access",
    );
    expect(movedSettingsPath("/settings/source-control", "worktree-branch-naming")).toBe(
      "/settings/worktrees",
    );
    for (const anchor of [
      "worktree-main-branch-only",
      "auto-delete-merged-branches",
      "branch-management",
    ]) {
      expect(movedSettingsPath("/settings/source-control", anchor)).toBe("/settings/worktrees");
    }
    expect(movedSettingsPath("/settings/appearance", "diff-color-scheme")).toBe("/settings/diffs");
    expect(movedSettingsPath("/settings/connections", "network-access")).toBe("/settings/access");
    expect(movedSettingsPath("/settings/storage", "storage-worktrees")).toBe("/settings/worktrees");
    expect(movedSettingsPath("/settings/storage", "")).toBe("/settings/maintenance");
    expect(movedSettingsPath("/settings/integrations", "devices")).toBe("/settings/devices");
    expect(movedSettingsPath("/settings/beta", "")).toBe("/settings/labs");
    expect(movedSettingsPath("/settings/labs", "boring-sidebar")).toBe("/settings/appearance");
    expect(movedSettingsPath("/settings/labs", "linked-environments-beta")).toBeNull();
    expect(movedSettingsPath("/settings/labs", "prompt-suggestions-beta")).toBe("/settings/chat");
    expect(movedSettingsPath("/settings/labs", "worktree-fast-checkout")).toBe(
      "/settings/worktrees",
    );
    expect(movedSettingsPath("/settings/labs", "background-compaction")).toBe(
      "/settings/providers",
    );
    expect(movedSettingsPath("/settings/labs", "background-compaction-beta")).toBe(
      "/settings/providers",
    );
    expect(searchSettings("background compaction")[0]).toMatchObject({
      id: "background-compaction",
      to: "/settings/providers",
      scope: "environment-defaults",
    });
    expect(movedSettingsPath("/settings/labs", "guest-links")).toBeNull();
    expect(movedSettingsPath("/settings/beta", "toString")).toBe("/settings/labs");
  });

  it("leaves current pages alone", () => {
    expect(movedSettingsPath("/settings/appearance", "language")).toBe("/settings/general");
    expect(movedSettingsPath("/settings/general", "time-format")).toBeNull();
    expect(movedSettingsPath("/settings/general", "toString")).toBeNull();
    expect(movedSettingsPath("/settings/general", "constructor")).toBeNull();
    expect(movedSettingsPath("/settings/general", "__proto__")).toBeNull();
    expect(movedSettingsPath("/settings/projects", "project-defaults")).toBeNull();
    expect(movedSettingsPath("/settings/connections", "remote-environments")).toBeNull();
    expect(movedSettingsPath("/settings/appearance", "theme")).toBeNull();
  });
});

describe("Bot details settings search", () => {
  it("finds the Bot details card items by English and Chinese names", () => {
    for (const query of ["bot details", "监督会话"]) {
      expect(searchSettings(query).find((item) => item.id === "bot-details-items")).toMatchObject({
        to: "/settings/bot",
        botOnly: true,
      });
    }
  });
});

describe("localized settings search", () => {
  it("finds translated settings without changing their navigation targets", () => {
    for (const query of ["语言", "简体中文", "language"]) {
      expect(searchSettings(query).find((item) => item.id === "language")?.to).toBe(
        "/settings/general",
      );
    }
    for (const query of ["Spotlight", "聚焦", "排除 .t3"]) {
      expect(searchSettings(query).find((item) => item.id === "spotlight-exclusion")).toMatchObject(
        {
          to: "/settings/general",
          spotlightExclusionOnly: true,
        },
      );
    }
    expect(searchSettings("字体").some((item) => item.id === "interface-font")).toBe(true);
    expect(searchSettings("Interface font").some((item) => item.id === "interface-font")).toBe(
      true,
    );
    for (const [query, id] of [
      ["工作树位置", "storage-worktrees-location"],
      ["工作树清理", "storage-worktrees"],
      ["普通会话的工作树仅限 main/master", "worktree-main-branch-only"],
      ["子智能体与侧边对话的工作树仅限 main/master", "child-worktree-main-branch-only"],
      ["远程分支展示天数", "remote-branch-display-days"],
      ["隐藏已合并的远程分支", "hide-merged-remote-branches"],
      ["自动清理已合并的分支和工作树", "auto-delete-merged-branches"],
    ] as const) {
      expect(searchSettings(query).find((item) => item.id === id)?.to).toBe("/settings/worktrees");
    }
  });
});
