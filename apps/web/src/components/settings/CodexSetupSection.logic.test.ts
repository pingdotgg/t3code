import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import {
  buildProviderAuthReturnUrl,
  desktopProviderAuthReturnUrl,
  providerAuthReturnUrl,
} from "@t3tools/shared/providerAuthReturnUrl";
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { Route as ProvidersRoute } from "../../routes/_chat.settings.providers";
import { Route as WelcomeRoute } from "../../routes/welcome";
import { settleAuthorizationPage, settleProviderInstall } from "./CodexSetupSection.logic";

function createFakeDesktopWindow(initialHref: string) {
  const listeners = new Map<string, Set<() => void>>();
  const initial = new URL(initialHref);
  const location = {
    href: initial.href,
    pathname: initial.pathname,
    search: initial.search,
    hash: initial.hash,
  };
  const history = {
    state: null as unknown,
    length: 1,
    pushState(state: unknown, _title: string, nextUrl?: string | URL | null) {
      this.state = state;
      if (nextUrl != null) {
        const resolved = new URL(String(nextUrl), location.href);
        Object.assign(location, {
          href: resolved.href,
          pathname: resolved.pathname,
          search: resolved.search,
          hash: resolved.hash,
        });
      }
    },
    replaceState(state: unknown, _title: string, nextUrl?: string | URL | null) {
      this.state = state;
      if (nextUrl != null) {
        const resolved = new URL(String(nextUrl), location.href);
        Object.assign(location, {
          href: resolved.href,
          pathname: resolved.pathname,
          search: resolved.search,
          hash: resolved.hash,
        });
      }
    },
  };
  return {
    window: {
      location,
      history,
      addEventListener(type: string, listener: () => void) {
        const set = listeners.get(type) ?? new Set<() => void>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.get(type)?.delete(listener);
      },
    } as unknown as Window,
    navigateHash(nextHref: string) {
      const resolved = new URL(nextHref);
      Object.assign(location, {
        href: resolved.href,
        pathname: resolved.pathname,
        search: resolved.search,
        hash: resolved.hash,
      });
      history.state = null;
      for (const listener of listeners.get("popstate") ?? []) listener();
    },
  };
}

function createDesktopHashRouter(initialHref: string) {
  const fake = createFakeDesktopWindow(initialHref);
  const root = createRootRoute();
  const index = createRoute({ getParentRoute: () => root, path: "/" });
  const settings = createRoute({ getParentRoute: () => root, path: "settings" });
  const providers = createRoute({
    getParentRoute: () => settings,
    path: "providers",
    validateSearch: ProvidersRoute.options.validateSearch,
  });
  const welcome = createRoute({
    getParentRoute: () => root,
    path: "welcome",
    validateSearch: WelcomeRoute.options.validateSearch,
  });
  const router = createRouter({
    routeTree: root.addChildren([index, settings.addChildren([providers]), welcome]),
    history: createHashHistory({ window: fake.window }),
  });
  return { router, ...fake };
}

const install = (overrides: Partial<ProviderInstallState>) =>
  ({
    driver: "codex",
    operationId: "op-1",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    version: "0.2.0",
    installedVersion: "0.1.0",
    canRemove: true,
    message: null,
    ...overrides,
  }) as ProviderInstallState;

const auth = (overrides: Partial<ProviderAuthState>) =>
  ({
    instanceId: "codex",
    phase: "starting",
    flowId: "flow-1",
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    ...overrides,
  }) as ProviderAuthState;

describe("settleProviderInstall", () => {
  it("settles on the started operation's terminal phase", () => {
    const started = install({ operationId: "op-2" });
    expect(
      settleProviderInstall(
        started,
        install({ operationId: "op-2", phase: "succeeded", installedVersion: "0.2.0" }),
      ),
    ).toBe(true);
    expect(settleProviderInstall(started, install({ operationId: "op-2", phase: "failed" }))).toBe(
      false,
    );
    expect(
      settleProviderInstall(started, install({ operationId: "op-2", phase: "cancelled" })),
    ).toBe(false);
  });

  it("settles immediately when start reused an existing runtime", () => {
    expect(settleProviderInstall(install({ operationId: null, phase: "succeeded" }), null)).toBe(
      true,
    );
    expect(
      settleProviderInstall(
        install({ operationId: null, phase: "idle", installedVersion: null }),
        null,
      ),
    ).toBe(false);
  });
});

describe("settleAuthorizationPage", () => {
  it("waits for its own flow to reach the browser step", () => {
    expect(settleAuthorizationPage(null, "flow-1")).toBeUndefined();
    expect(settleAuthorizationPage(auth({ phase: "starting" }), "flow-1")).toBeUndefined();
    expect(
      settleAuthorizationPage(auth({ phase: "waiting", authorizationUrl: "https://a" }), "flow-1"),
    ).toBe("https://a");
    expect(
      settleAuthorizationPage(
        auth({
          phase: "waiting",
          authorizationUrl: "https://a",
          interaction: {
            type: "browser",
            id: "interaction-1",
            url: "https://b",
            requiresConsent: false,
          } as ProviderAuthState["interaction"],
        }),
        "flow-1",
      ),
    ).toBe("https://b");
  });
});

describe("desktop provider auth return round-trip with hash history", () => {
  it("resolves /settings/providers with environmentId and instanceId on cold/reopened desktop load", async () => {
    const sentReturnUrl = buildProviderAuthReturnUrl(
      "t3code://app/#/settings/providers?environmentId=remote-1",
      { environmentId: "remote-1", instanceId: "work" },
    );
    expect(sentReturnUrl).toBe(
      "t3code://app/settings/providers?environmentId=remote-1&instanceId=work",
    );

    const callbackDestination = providerAuthReturnUrl(sentReturnUrl);
    expect(callbackDestination).toBe(sentReturnUrl);

    const desktopLoadUrl = desktopProviderAuthReturnUrl(callbackDestination, false);
    expect(desktopLoadUrl).toBe(
      "t3code://app/#/settings/providers?environmentId=remote-1&instanceId=work",
    );

    const { router } = createDesktopHashRouter(desktopLoadUrl!);
    await router.load();
    expect(router.state.location.pathname).toBe("/settings/providers");
    expect(router.state.location.search).toEqual({
      environmentId: "remote-1",
      instanceId: "work",
    });
    expect(router.state.matches.at(-1)?.routeId).toBe("/settings/providers");
    expect(router.state.matches.some((match) => match.globalNotFound)).toBe(false);
  });

  it("resolves /welcome with #agents:<environmentId> on desktop hash history", async () => {
    const sentReturnUrl = buildProviderAuthReturnUrl("t3code://app/#/welcome?setup=codex", {
      environmentId: "machine-1",
      instanceId: "codex",
    });
    expect(sentReturnUrl).toBe("t3code://app/welcome#agents:machine-1");

    const desktopLoadUrl = desktopProviderAuthReturnUrl(
      providerAuthReturnUrl(sentReturnUrl),
      false,
    );
    expect(desktopLoadUrl).toBe("t3code://app/#/welcome#agents:machine-1");

    const { router } = createDesktopHashRouter(desktopLoadUrl!);
    await router.load();
    expect(router.state.location.pathname).toBe("/welcome");
    expect(router.state.location.hash).toBe("agents:machine-1");
    expect(router.state.matches.at(-1)?.routeId).toBe("/welcome");
    expect(router.state.matches.some((match) => match.globalNotFound)).toBe(false);
  });

  it("navigates an already-open desktop window from / to /settings/providers on hash loadURL", async () => {
    const { router, navigateHash } = createDesktopHashRouter("t3code://app/#/");
    await router.load();
    expect(router.state.matches.at(-1)?.routeId).toBe("/");

    const desktopLoadUrl = desktopProviderAuthReturnUrl(
      "t3code://app/settings/providers?instanceId=work",
      false,
    )!;
    navigateHash(desktopLoadUrl);
    await router.load();
    expect(router.state.location.pathname).toBe("/settings/providers");
    expect(router.state.location.search).toEqual({ instanceId: "work" });
    expect(router.state.matches.at(-1)?.routeId).toBe("/settings/providers");
  });
});
