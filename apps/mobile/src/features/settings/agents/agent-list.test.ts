import {
  ProviderDriverKind,
  ProviderInstanceId,
  type AcpRegistrySearchAgent,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { MessageResolver } from "../../../i18n/messages";

import {
  addableAgentKinds,
  agentControls,
  agentEnabled,
  agentRows,
  agentSignInCommand,
  agentStatus,
  agentUpdateCheck,
  agentVersion,
  isSameSavedAgent,
  planAgentCreate,
  planAgentRemoval,
  planAgentToggle,
  planAgentUsageAccess,
  registryAgentChoices,
} from "./agent-list";

const driver = (kind: string) => ProviderDriverKind.make(kind);
const instances = (value: Record<string, ProviderInstanceConfig>) =>
  value as ServerSettings["providerInstances"];
const id = (value: string) => ProviderInstanceId.make(value);

function provider(overrides: Partial<ServerProvider> & Pick<ServerProvider, "instanceId">) {
  return {
    driver: driver(String(overrides.instanceId)),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-04T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  } as ServerProvider;
}

function registryAgent(agentId: string, name: string): AcpRegistrySearchAgent {
  return {
    id: agentId,
    name,
    version: "1.2.3",
    description: `${name} agent`,
    authors: [],
    license: null,
    website: null,
    repository: null,
    icon: null,
    distribution: "npx",
    integrity: null,
  } as unknown as AcpRegistrySearchAgent;
}

const policy = (summary: Partial<ManagedPolicySummary>) =>
  ({ organization: "Acme", lockedSettings: [], ...summary }) as ManagedPolicySummary;

describe("agentRows", () => {
  it("lists Codex and Claude always, a default slot that is on or configured, then the rest", () => {
    const providerInstances = instances({
      claudeAgent_work: { driver: driver("claudeAgent"), displayName: "Work" },
      opencode: { driver: driver("opencode"), enabled: true },
      acpRegistry_gemini: {
        driver: driver("acpRegistry"),
        config: { agentId: "gemini", distribution: "auto" },
      },
      legacy_one: { driver: driver("someFork") },
    });
    const rows = agentRows({ providerInstances, providers: [] });
    expect(rows.map((row) => [row.instanceId, row.isDefault])).toEqual([
      ["codex", true],
      ["claudeAgent", true],
      ["claudeAgent_work", false],
      ["opencode", true],
      ["acpRegistry_gemini", false],
      ["legacy_one", false],
    ]);
    // A default slot nobody configured carries no saved instance.
    expect(rows[0]?.instance).toBeUndefined();
    expect(rows.find((row) => row.instanceId === "opencode")?.instance).toEqual({
      driver: "opencode",
      enabled: true,
    });
  });

  it("places Cursor's slot in order only when the server reports it, and pairs live status", () => {
    const cursor = provider({ instanceId: id("cursor"), driver: driver("cursor") });
    const codex = provider({ instanceId: id("codex"), driver: driver("codex"), version: "0.98" });
    const ids = (rows: ReturnType<typeof agentRows>) => rows.map((row) => row.instanceId);
    const bare = agentRows({ providerInstances: {}, providers: [codex] });
    expect(ids(bare)).toEqual(["codex", "claudeAgent"]);
    expect(bare[0]?.provider).toBe(codex);
    // Off by default and never configured: not listed, reported or not.
    expect(ids(agentRows({ providerInstances: {}, providers: [codex, cursor] }))).toEqual([
      "codex",
      "claudeAgent",
    ]);

    const providerInstances = instances({
      cursor: { driver: driver("cursor"), enabled: true },
      opencode: { driver: driver("opencode") },
    });
    expect(ids(agentRows({ providerInstances, providers: [codex, cursor] }))).toEqual([
      "codex",
      "claudeAgent",
      "cursor",
      "opencode",
    ]);
    expect(ids(agentRows({ providerInstances, providers: [codex] }))).toEqual([
      "codex",
      "claudeAgent",
      "opencode",
      "cursor",
    ]);
  });
});

describe("agentStatus", () => {
  const row = (instance: ProviderInstanceConfig | undefined, live?: ServerProvider) => ({
    instanceId: id("codex"),
    driver: driver("codex"),
    instance,
    isDefault: true,
    provider: live,
  });

  it("says why an agent is not ready, in the order a person needs it", () => {
    expect(agentStatus(row({ driver: driver("codex"), enabled: false }))).toEqual({
      headline: "Turned off",
      ready: false,
    });
    expect(agentStatus(row(undefined))).toEqual({ headline: "Checking…", ready: false });
    expect(
      agentStatus(row(undefined, provider({ instanceId: id("codex"), installed: false }))),
    ).toEqual({ headline: "Not installed", ready: false });
    expect(
      agentStatus(
        row(undefined, provider({ instanceId: id("codex"), auth: { status: "unauthenticated" } })),
      ),
    ).toEqual({ headline: "Not signed in", ready: false });
    expect(
      agentStatus(row(undefined, provider({ instanceId: id("codex"), status: "error" }))),
    ).toEqual({
      headline: "Unavailable",
      ready: false,
    });
    expect(agentStatus(row(undefined, provider({ instanceId: id("codex") })))).toEqual({
      headline: "Signed in",
      ready: true,
    });
    expect(
      agentStatus(
        row(undefined, provider({ instanceId: id("codex"), auth: { status: "unknown" } })),
      ),
    ).toEqual({ headline: "Ready", ready: true });
  });

  it("resolves its words with the screen's resolver, so a language switch redraws them", () => {
    const resolve = (() => "Slukket") as unknown as MessageResolver;
    expect(agentStatus(row({ driver: driver("codex"), enabled: false }), resolve).headline).toBe(
      "Slukket",
    );
    expect(
      planAgentCreate(
        {
          providerInstances: instances({}),
          policy: undefined,
          kind: { type: "driver", driver: driver("pi") },
          name: " ",
        },
        resolve,
      ),
    ).toEqual({ error: "Slukket" });
  });
});

describe("agentVersion", () => {
  it("shows the installed CLI's version, none when it is unknown, and a legacy report's own", () => {
    const codex = { instanceId: id("codex"), driver: driver("codex"), version: "0.98.0" };
    expect(agentVersion(provider({ ...codex, installedVersion: "0.97.1" }))).toBe("0.97.1");
    expect(agentVersion(provider({ ...codex, installedVersion: null }))).toBeNull();
    expect(agentVersion(provider(codex))).toBe("0.98.0");
    expect(agentVersion(provider({ ...codex, installed: false }))).toBeNull();
    expect(agentVersion(undefined)).toBeNull();
  });
});

describe("planAgentToggle", () => {
  it("writes the agent as the settings passed at the tap hold it, not the row the screen drew", () => {
    // A row drawn before the name and home were saved carries neither; the write keeps both.
    const drawn = {
      instanceId: id("claudeAgent_work"),
      driver: driver("claudeAgent"),
      instance: { driver: driver("claudeAgent") },
    };
    const savedNow = instances({
      claudeAgent_work: {
        driver: driver("claudeAgent"),
        displayName: "Work",
        config: { homePath: "~/.claude-work" },
      },
    });
    expect(planAgentToggle(drawn, savedNow, false)).toEqual({
      operation: "upsert",
      instanceId: "claudeAgent_work",
      instance: {
        driver: "claudeAgent",
        displayName: "Work",
        config: { homePath: "~/.claude-work" },
        enabled: false,
      },
    });
  });

  it("writes a default slot's first instance, and reads only an agent's own saved entry", () => {
    expect(
      planAgentToggle(
        { instanceId: id("opencode"), driver: driver("opencode") },
        instances({}),
        true,
      ),
    ).toEqual({
      operation: "upsert",
      instanceId: "opencode",
      instance: { driver: "opencode", enabled: true },
    });
    expect(
      planAgentToggle(
        { instanceId: id("constructor"), driver: driver("someFork") },
        instances({}),
        true,
      ),
    ).toEqual({
      operation: "upsert",
      instanceId: "constructor",
      instance: { driver: "someFork", enabled: true },
    });
  });

  it("turns on an agent whose saved config also says off, and leaves that flag alone otherwise", () => {
    const antigravity = driver("antigravity");
    const agent = { instanceId: id("antigravity"), driver: antigravity };
    const saved = (configEnabled: boolean) =>
      instances({
        antigravity: {
          driver: antigravity,
          enabled: false,
          config: { enabled: configEnabled, binaryPath: "/opt/ag" },
        },
      });
    const on = planAgentToggle(agent, saved(false), true);
    expect(on).toEqual({
      operation: "upsert",
      instanceId: "antigravity",
      instance: {
        driver: "antigravity",
        enabled: true,
        config: { enabled: true, binaryPath: "/opt/ag" },
      },
    });
    expect(
      agentEnabled({ driver: antigravity, instance: "instance" in on ? on.instance : undefined }),
    ).toBe(true);
    // Off needs only the top-level flag; a config's own flag is kept as saved.
    expect(planAgentToggle(agent, saved(true), false)).toMatchObject({
      instance: { enabled: false, config: { enabled: true, binaryPath: "/opt/ag" } },
    });
  });
});

describe("agentControls", () => {
  const base = {
    instanceId: id("opencode"),
    driver: driver("opencode"),
    instance: { driver: driver("opencode"), enabled: false },
    isDefault: true,
  };

  it("locks what the server's policy manages, and offers off but not on for a driver it refuses", () => {
    expect(agentControls(base, undefined)).toEqual({ canToggle: true, removal: "reset" });
    expect(agentControls(base, policy({ lockedSettings: ["providerInstances.opencode"] }))).toEqual(
      { canToggle: false, removal: null, lockedBy: "Acme" },
    );
    const refused = policy({ limits: { providers: { allowedDrivers: [driver("codex")] } } });
    expect(agentControls(base, refused).canToggle).toBe(false);
    expect(
      agentControls({ ...base, instance: { driver: driver("opencode"), enabled: true } }, refused)
        .canToggle,
    ).toBe(true);
  });

  it("removes an added agent, resets a configured default slot, and leaves a bare one alone", () => {
    expect(agentControls({ ...base, isDefault: false }, undefined).removal).toBe("remove");
    expect(agentControls({ ...base, instance: undefined }, undefined).removal).toBeNull();
  });
});

describe("planAgentUsageAccess", () => {
  it("preserves existing saved fields while setting usageAccess to allowed or denied", () => {
    const saved = instances({
      codex: {
        driver: driver("codex"),
        displayName: "Work Codex",
        enabled: true,
        config: { setupMode: "existing" },
      },
    });
    expect(
      planAgentUsageAccess({ instanceId: id("codex"), driver: driver("codex") }, saved, true),
    ).toEqual({
      operation: "upsert",
      instanceId: id("codex"),
      instance: {
        driver: driver("codex"),
        displayName: "Work Codex",
        enabled: true,
        config: { setupMode: "existing" },
        usageAccess: "allowed",
      },
    });
    expect(
      planAgentUsageAccess(
        { instanceId: id("claudeAgent"), driver: driver("claudeAgent") },
        saved,
        false,
      ),
    ).toEqual({
      operation: "upsert",
      instanceId: id("claudeAgent"),
      instance: {
        driver: driver("claudeAgent"),
        usageAccess: "denied",
      },
    });
  });
});

describe("planAgentRemoval", () => {
  it("removes the instance, and cleans up a registry agent's managed files afterwards", () => {
    expect(
      planAgentRemoval({
        instanceId: id("acpRegistry_gemini"),
        instance: { driver: driver("acpRegistry"), config: { agentId: "gemini" } },
      }),
    ).toEqual({
      mutation: { operation: "remove", instanceId: "acpRegistry_gemini" },
      uninstallAgentId: "gemini",
    });
    expect(
      planAgentRemoval({
        instanceId: id("acpRegistry_local"),
        instance: {
          driver: driver("acpRegistry"),
          config: { agentId: "x", source: "local", commandPath: "/bin/x" },
        },
      }),
    ).toEqual({
      mutation: { operation: "remove", instanceId: "acpRegistry_local" },
      uninstallAgentId: null,
    });
    expect(
      planAgentRemoval({ instanceId: id("opencode"), instance: { driver: driver("opencode") } }),
    ).toEqual({
      mutation: { operation: "remove", instanceId: "opencode" },
      uninstallAgentId: null,
    });
  });
});

describe("isSameSavedAgent", () => {
  const gemini: ProviderInstanceConfig = {
    driver: driver("acpRegistry"),
    displayName: "Gemini",
    enabled: true,
    config: { agentId: "gemini", distribution: "auto" },
  };

  it("holds a removal to the agent its confirmation named: driver, name and registry agent", () => {
    // A switch or a setting changed since is still the same agent.
    expect(
      isSameSavedAgent(gemini, {
        ...gemini,
        enabled: false,
        config: { agentId: "gemini", distribution: "npx" },
      }),
    ).toBe(true);
    expect(isSameSavedAgent(gemini, undefined)).toBe(false);
    expect(isSameSavedAgent(gemini, { ...gemini, driver: driver("opencode") })).toBe(false);
    expect(isSameSavedAgent(gemini, { ...gemini, displayName: "Work" })).toBe(false);
    expect(isSameSavedAgent(gemini, { ...gemini, config: { agentId: "goose" } })).toBe(false);
    expect(
      isSameSavedAgent(gemini, {
        ...gemini,
        config: { agentId: "gemini", source: "local", commandPath: "/bin/gemini" },
      }),
    ).toBe(false);
    // A built-in agent's own config is not its identity.
    const work = { driver: driver("claudeAgent"), displayName: "Work" };
    expect(isSameSavedAgent(work, { ...work, config: { homePath: "~/.claude-work" } })).toBe(true);
    expect(isSameSavedAgent(work, { ...work, displayName: " Work " })).toBe(true);
  });
});

describe("addableAgentKinds", () => {
  it("offers the built-in agents the policy allows, never the registry itself", () => {
    const kinds = addableAgentKinds(undefined).map((kind) => kind.driverKind);
    expect(kinds).toContain("codex");
    expect(kinds).toContain("opencode");
    expect(kinds).not.toContain("acpRegistry");
    expect(
      addableAgentKinds(
        policy({ limits: { providers: { allowedDrivers: [driver("claudeAgent")] } } }),
      ).map((kind) => kind.driverKind),
    ).toEqual(["claudeAgent"]);
  });
});

describe("registryAgentChoices", () => {
  it("leaves out agents that are built in and marks the ones already added", () => {
    const choices = registryAgentChoices(
      [
        registryAgent("codex-acp", "Codex"),
        registryAgent("gemini", "Gemini"),
        registryAgent("goose", "Goose"),
      ],
      instances({
        acpRegistry_gemini: { driver: driver("acpRegistry"), config: { agentId: "gemini" } },
        acpRegistry_goose_local: {
          driver: driver("acpRegistry"),
          config: { agentId: "goose", source: "local" },
        },
      }),
    );
    expect(choices.map((choice) => [choice.agent.id, choice.added])).toEqual([
      ["gemini", true],
      ["goose", false],
    ]);
  });
});

describe("planAgentCreate", () => {
  const providerInstances = instances({
    opencode: { driver: driver("opencode") },
  });

  it("adds a built-in agent on with a free id, Codex with its existing sign-in", () => {
    expect(
      planAgentCreate({
        providerInstances,
        policy: undefined,
        kind: { type: "driver", driver: driver("pi") },
        name: "Pi",
      }),
    ).toEqual({
      mutation: {
        operation: "create",
        instanceId: "pi",
        instance: { driver: "pi", enabled: true, displayName: "Pi" },
      },
    });
    expect(
      planAgentCreate({
        providerInstances,
        policy: undefined,
        kind: { type: "driver", driver: driver("opencode") },
        name: "OpenCode",
      }),
    ).toEqual({
      mutation: {
        operation: "create",
        instanceId: "opencode_2",
        instance: { driver: "opencode", enabled: true, displayName: "OpenCode" },
      },
    });
    // The default Codex and Claude slots run before anyone configures them, so their ids are taken.
    expect(
      planAgentCreate({
        providerInstances: {},
        policy: undefined,
        kind: { type: "driver", driver: driver("codex") },
        name: "Work",
      }),
    ).toEqual({
      mutation: {
        operation: "create",
        instanceId: "codex_work",
        instance: {
          driver: "codex",
          enabled: true,
          displayName: "Work",
          config: { setupMode: "existing" },
        },
      },
    });
  });

  it("adds a prepared registry agent with its registry id and icon", () => {
    const agent = {
      ...registryAgent("gemini", "Gemini CLI"),
      icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/gemini.svg",
    };
    const plan = planAgentCreate({
      providerInstances,
      policy: undefined,
      kind: { type: "registry", agent },
      name: " Gemini CLI ",
    });
    expect(plan).toMatchObject({
      mutation: {
        operation: "create",
        instanceId: "acpRegistry_gemini_cli",
        instance: {
          driver: "acpRegistry",
          enabled: true,
          displayName: "Gemini CLI",
          config: { agentId: "gemini", distribution: "auto" },
        },
      },
    });
  });

  it("refuses an empty name and an id the policy manages", () => {
    expect(
      planAgentCreate({
        providerInstances,
        policy: undefined,
        kind: { type: "driver", driver: driver("pi") },
        name: "  ",
      }),
    ).toEqual({ error: "Enter a name for this agent." });
    expect(
      planAgentCreate({
        providerInstances,
        policy: policy({ lockedSettings: ["providerInstances"] }),
        kind: { type: "driver", driver: driver("pi") },
        name: "Pi",
      }),
    ).toEqual({ error: "Managed by Acme." });
  });

  it("refuses at the tap what the create would, so nothing is prepared for an add that fails", () => {
    const gemini = { type: "registry" as const, agent: registryAgent("gemini", "Gemini CLI") };
    const shownInstanceId = id("acpRegistry_gemini_cli");
    // Another client took the id the screen showed since it was drawn.
    expect(
      planAgentCreate({
        providerInstances: instances({
          acpRegistry_gemini_cli: { driver: driver("acpRegistry"), config: { agentId: "other" } },
        }),
        policy: undefined,
        kind: gemini,
        name: "Gemini CLI",
        shownInstanceId,
      }),
    ).toEqual({
      error:
        "acpRegistry_gemini_cli is already taken on this server. Press Add again to save it as acpRegistry_gemini_cli_2.",
    });
    // A driver the policy doesn't allow would not be switched on.
    expect(
      planAgentCreate({
        providerInstances,
        policy: policy({ limits: { providers: { allowedDrivers: [driver("codex")] } } }),
        kind: gemini,
        name: "Gemini CLI",
        shownInstanceId,
      }),
    ).toEqual({ error: "Acme's policy doesn't allow ACP Registry agents." });
    expect(
      planAgentCreate({
        providerInstances,
        policy: policy({ lockedSettings: ["providerInstances.acpRegistry_gemini_cli"] }),
        kind: gemini,
        name: "Gemini CLI",
        shownInstanceId,
      }),
    ).toEqual({ error: "Managed by Acme." });
    // The id the screen showed is still free: the create goes ahead under it.
    expect(
      planAgentCreate({
        providerInstances,
        policy: undefined,
        kind: gemini,
        name: "Gemini CLI",
        shownInstanceId,
      }),
    ).toMatchObject({ mutation: { operation: "create", instanceId: "acpRegistry_gemini_cli" } });
    // A lower id freed since leaves the shown one free, and the shown one is what is saved.
    expect(
      planAgentCreate({
        providerInstances,
        policy: undefined,
        kind: gemini,
        name: "Gemini CLI",
        shownInstanceId: id("acpRegistry_gemini_cli_2"),
      }),
    ).toMatchObject({ mutation: { operation: "create", instanceId: "acpRegistry_gemini_cli_2" } });
  });
});

describe("agentUpdateCheck", () => {
  const advisory = {
    status: "unknown" as const,
    currentVersion: "0.166.0",
    latestVersion: null,
    updateCommand: "codex update",
    canUpdate: true,
    checkedAt: null,
    message: null,
  };
  const installed = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: driver("codex"),
    enabled: true,
    installed: true,
    version: "0.166.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-13T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: advisory,
  } satisfies ServerProvider;

  it("offers a check for an installed agent that can update or names its command", () => {
    expect(agentUpdateCheck(installed).offered).toBe(true);
    expect(
      agentUpdateCheck({ ...installed, versionAdvisory: { ...advisory, canUpdate: false } })
        .offered,
    ).toBe(true);
    expect(agentUpdateCheck({ ...installed, installed: false }).offered).toBe(false);
    expect(
      agentUpdateCheck({
        ...installed,
        versionAdvisory: { ...advisory, canUpdate: false, updateCommand: null },
      }).offered,
    ).toBe(false);
    expect(agentUpdateCheck(undefined).offered).toBe(false);
  });

  it("reads what a finished check found", () => {
    expect(
      agentUpdateCheck({
        ...installed,
        versionAdvisory: { ...advisory, status: "current", latestVersion: "0.166.0" },
      }).found,
    ).toBe("current");
    expect(agentUpdateCheck(installed).found).toBe("nothing");
    expect(
      agentUpdateCheck({
        ...installed,
        versionAdvisory: { ...advisory, status: "behind_latest", latestVersion: "0.177.4" },
      }).found,
    ).toBe("newer");
  });
});

describe("agentSignInCommand", () => {
  it("is the command Pi, Muse Code, Kiro and fx sign in with on their own machine", () => {
    expect(agentSignInCommand("muse", undefined, "darwin")).toBe("muse login");
    expect(agentSignInCommand("kiro", undefined, "linux")).toBe("kiro-cli login");
    expect(agentSignInCommand("fx", {}, "darwin")).toBe("fx login");
    expect(agentSignInCommand("pi", undefined, "darwin")).toBe("pi");
    expect(agentSignInCommand("codex", undefined, "darwin")).toBeNull();
  });

  it("uses the instance's own binary, quoted for the machine's shell", () => {
    expect(agentSignInCommand("kiro", { binaryPath: "/opt/kiro tools/kiro-cli" }, "linux")).toBe(
      "'/opt/kiro tools/kiro-cli' login",
    );
    expect(agentSignInCommand("muse", { binaryPath: "C:\\Muse Code\\muse.exe" }, "windows")).toBe(
      "& 'C:\\Muse Code\\muse.exe' login",
    );
    expect(agentSignInCommand("fx", { binaryPath: "/usr/local/bin/fx" }, "darwin")).toBe(
      "/usr/local/bin/fx login",
    );
  });
});
