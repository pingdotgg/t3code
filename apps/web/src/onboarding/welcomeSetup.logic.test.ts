import {
  type ProviderAuthState,
  ProviderDriverKind,
  type ProviderInstallState,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  createWelcomeSetupQueue,
  installOutcome,
  setUpInstance,
  signInPageToOpen,
  welcomeSetupRow,
  welcomeSetupStep,
} from "./welcomeSetup.logic";

const CAN_SET_UP = { canInstall: true, canAuthenticate: true } as const;

function codex(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const notInstalled = { installed: false, status: "error", auth: { status: "unknown" } } as const;
const signedOut = { auth: { status: "unauthenticated" }, status: "error" } as const;

function install(overrides: Partial<ProviderInstallState>): ProviderInstallState {
  return {
    driver: ProviderDriverKind.make("codex"),
    operationId: "install-1",
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
    ...overrides,
  };
}

function auth(overrides: Partial<ProviderAuthState>): ProviderAuthState {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    phase: "idle",
    flowId: "flow-1",
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    ...overrides,
  };
}

function settingsWith(
  config: unknown,
): Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> {
  return {
    providerInstances: {
      [ProviderInstanceId.make("codex")]: { driver: ProviderDriverKind.make("codex"), config },
    },
    projectSettingsOverrides: {},
  };
}

describe("welcomeSetupStep", () => {
  const step = (overrides: Partial<ServerProvider>, settings?: unknown, locked = false) =>
    welcomeSetupStep(
      codex(overrides),
      settings === undefined ? undefined : settingsWith(settings),
      locked,
    );

  it("installs and signs in in the app when the agent can, and in a terminal when it cannot", () => {
    expect(step({ ...notInstalled, setup: CAN_SET_UP })).toBe("install");
    expect(step({ ...signedOut, setup: CAN_SET_UP })).toBe("signIn");
    // An older server does not report the capabilities.
    expect(step(notInstalled)).toBe("terminalInstall");
    expect(step(signedOut)).toBe("terminalSignIn");
    // A check that timed out on an installed CLI still gets a sign-in.
    expect(step({ status: "error", auth: { status: "unknown" }, setup: CAN_SET_UP })).toBe(
      "signIn",
    );
    // Signed in from its home files with the binary gone: the installer.
    expect(step({ installed: false, status: "error", setup: CAN_SET_UP })).toBe("install");
  });

  it("turns the agent on first, and waits while it is checked", () => {
    expect(step({ enabled: false, status: "disabled" })).toBe("turnOn");
    expect(step({ installed: false, status: "warning", auth: { status: "unknown" } })).toBe("wait");
  });

  it("leaves nothing to do for a ready agent, a broken version, or one signed in but unwell", () => {
    expect(step({})).toBe("done");
    expect(step({ status: "warning" })).toBe("done");
    expect(
      step({
        ...signedOut,
        compatibilityAdvisory: {
          status: "broken",
          message: "Update Codex.",
          recommendedVersion: null,
          recommendedRange: null,
        },
      }),
    ).toBe("done");
  });

  it("moves a signed-out ChatGPT account instance to the CLI unless policy holds its mode", () => {
    const managed = { setupMode: "managed" };
    expect(step({ ...signedOut, setup: CAN_SET_UP }, managed)).toBe("turnOn");
    expect(step({ ...signedOut, setup: CAN_SET_UP }, managed, true)).toBe("signIn");
    // A ChatGPT account that is signed in stays as it is.
    expect(step({}, managed)).toBe("done");
  });
});

describe("setUpInstance", () => {
  it("turns the agent on and out of ChatGPT account mode unless policy holds the mode", () => {
    const driver = ProviderDriverKind.make("codex");
    const managed = { driver, enabled: false, config: { setupMode: "managed", homePath: "~/x" } };
    expect(setUpInstance(managed, false)).toEqual({
      driver,
      enabled: true,
      config: { setupMode: "existing", homePath: "~/x" },
    });
    expect(setUpInstance(managed, true).config).toEqual(managed.config);
  });
});

describe("welcomeSetupRow", () => {
  const row = (
    overrides: Partial<ServerProvider>,
    live: { install?: ProviderInstallState; auth?: ProviderAuthState } = {},
  ) =>
    welcomeSetupRow({
      provider: codex({ setup: CAN_SET_UP, ...overrides }),
      settings: undefined,
      install: live.install ?? null,
      auth: live.auth ?? null,
    });

  it("follows a running install and sign-in over the agent's last status", () => {
    expect(row(notInstalled)).toEqual({ kind: "notInstalled" });
    expect(
      row(notInstalled, {
        install: install({ phase: "downloading", downloadedBytes: 96e6, totalBytes: 160e6 }),
      }),
    ).toEqual({ kind: "installing", downloadedBytes: 96e6, totalBytes: 160e6 });
    // A vendor script does not report its size.
    expect(row(notInstalled, { install: install({ phase: "verifying" }) })).toMatchObject({
      kind: "installing",
      totalBytes: null,
    });
    expect(row(signedOut)).toEqual({ kind: "signIn" });
    expect(row(signedOut, { auth: auth({ phase: "waiting" }) })).toEqual({
      kind: "waitingForSignIn",
    });
  });

  it("shows the plan once ready, and a failed step with its message until it is tried again", () => {
    expect(row({ auth: { status: "authenticated", label: "Pro plan" } })).toEqual({
      kind: "ready",
      label: "Pro plan",
    });
    expect(
      row(notInstalled, { install: install({ phase: "failed", message: "No network." }) }),
    ).toEqual({ kind: "failed", step: "install", message: "No network." });
    expect(row(signedOut, { auth: auth({ phase: "failed", message: "Denied." }) })).toEqual({
      kind: "failed",
      step: "signIn",
      message: "Denied.",
    });
    // Cancelling a sign-in just leaves the agent signed out.
    expect(row(signedOut, { auth: auth({ phase: "cancelled" }) })).toEqual({ kind: "signIn" });
    expect(row({ enabled: false, status: "disabled" })).toEqual({ kind: "off" });
  });
});

describe("installOutcome", () => {
  it("settles only on the started operation's end", () => {
    const started = install({ phase: "downloading" });
    expect(installOutcome(started, install({ operationId: "old", phase: "failed" }))).toBe(
      undefined,
    );
    expect(installOutcome(started, install({ phase: "verifying" }))).toBe(undefined);
    expect(installOutcome(started, install({ phase: "succeeded" }))).toBe(true);
    expect(installOutcome(started, install({ phase: "failed" }))).toBe(false);
    // Start can answer with the finished state when there was nothing to download.
    expect(installOutcome(install({ phase: "succeeded" }), null)).toBe(true);
  });
});

describe("signInPageToOpen", () => {
  it("opens the vendor's link but not a code to type or a link that asks for consent", () => {
    const browser = (requiresConsent: boolean) =>
      auth({
        phase: "waiting",
        interaction: {
          type: "browser",
          id: "i",
          url: "https://claude.ai/oauth",
          requiresConsent,
        },
      });
    expect(signInPageToOpen(browser(false), "flow-1")).toBe("https://claude.ai/oauth");
    expect(signInPageToOpen(browser(false), "flow-2")).toBe(undefined);
    expect(signInPageToOpen(browser(true), "flow-1")).toBe(null);
    expect(
      signInPageToOpen(
        auth({
          phase: "waiting",
          interaction: {
            type: "deviceCode",
            id: "i",
            url: "https://auth.openai.com/codex/device",
            userCode: "K7QF-2MXD",
          },
        }),
        "flow-1",
      ),
    ).toBe(null);
    expect(signInPageToOpen(auth({ phase: "starting" }), "flow-1")).toBe(undefined);
    expect(signInPageToOpen(auth({ phase: "failed" }), "flow-1")).toBe(null);
  });

  it("opens the page a code form reads its code from", () => {
    const form = (authorizationUrl: string | null) =>
      auth({
        phase: "waiting",
        authorizationUrl,
        interaction: {
          type: "credentials",
          id: "i",
          fields: [{ name: "code", label: "Code from the Antigravity page", secret: false }],
        },
      });
    expect(signInPageToOpen(form("https://accounts.google.com/o/oauth2"), "flow-1")).toBe(
      "https://accounts.google.com/o/oauth2",
    );
    expect(signInPageToOpen(form(null), "flow-1")).toBe(null);
  });
});

describe("createWelcomeSetupQueue", () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const agents = ["claude", "codex", "antigravity"] as const;
  type Agent = (typeof agents)[number];
  const each = () => ({ claude: deferred(), codex: deferred(), antigravity: deferred() });

  it("installs at the same time and signs in one at a time in list order", async () => {
    const queue = createWelcomeSetupQueue();
    const log: string[] = [];
    const installed: Record<Agent, boolean> = { claude: true, codex: true, antigravity: false };
    const installs = each();
    const started = each();
    const finished = each();
    const runs = queue.run<Agent>(agents, {
      prepare: async (id) => {
        log.push(`install ${id}`);
        await installs[id].promise;
        return installed[id];
      },
      signIn: async (id) => {
        log.push(`sign in ${id}`);
        started[id].resolve();
        await finished[id].promise;
      },
    });
    expect(log).toEqual(["install claude", "install codex", "install antigravity"]);

    // Codex finishes installing first, but waits for Claude Code's sign-in to end.
    installs.codex.resolve();
    installs.antigravity.resolve();
    installs.claude.resolve();
    await started.claude.promise;
    expect(log).not.toContain("sign in codex");
    finished.claude.resolve();
    await started.codex.promise;
    finished.codex.resolve();
    await Promise.all(runs);
    // Antigravity's install failed, so it has no sign-in, and its run still ends.
    expect(log.filter((entry) => entry.startsWith("sign in"))).toEqual([
      "sign in claude",
      "sign in codex",
    ]);
  });

  it("puts a later Set up behind a sign-in already waiting for the user", async () => {
    const queue = createWelcomeSetupQueue();
    const log: string[] = [];
    const started = each();
    const finished = each();
    const steps = {
      prepare: async () => true,
      signIn: async (id: Agent) => {
        log.push(id);
        started[id].resolve();
        await finished[id].promise;
      },
    };
    const [claudeRun] = queue.run<Agent>(["claude"], steps);
    const [codexRun] = queue.run<Agent>(["codex"], steps);
    await started.claude.promise;
    expect(log).toEqual(["claude"]);
    finished.claude.resolve();
    finished.codex.resolve();
    await Promise.all([claudeRun, codexRun]);
    expect(log).toEqual(["claude", "codex"]);
  });
});
