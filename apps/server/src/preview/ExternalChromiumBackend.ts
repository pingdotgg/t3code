// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers, effecttsgo/effect-fn-opportunity, effecttsgo/global-fetch, effecttsgo/extends-native-error -- Playwright and Chrome's DevTools endpoint live outside Effect; the endpoint parser throws a plain error before an Effect starts and the one-shot loopback probe needs a hard timeout.
import {
  EXTERNAL_CDP_SUPPORTED_OPERATIONS,
  type PreviewAutomationProfile,
  type PreviewBackendSummary,
  type PreviewProbeChromiumCdpResult,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";

import * as ServerSettings from "../serverSettings.ts";
import { type BrowserBackend, type BrowserBackendDescriptor } from "./BrowserBackend.ts";
import * as BrowserBackendRegistry from "./BrowserBackendRegistry.ts";
import { ServerBrowserOperationError } from "./ServerBrowserPage.ts";

const CDP_BACKEND_PREFIX = "cdp:";
const CUSTOM_BACKEND_ID = `${CDP_BACKEND_PREFIX}custom`;
const PROBE_TIMEOUT_MS = 1_500;
const CONNECT_TIMEOUT_MS = 15_000;
const PAGE_MATCH_TIMEOUT_MS = 5_000;
const PAGE_MATCH_INTERVAL_MS = 50;

const CDP_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "ws:", "wss:"]);

// Playwright needs its files on disk. createRequire also resolves it from a Node SEA executable.
const requirePlaywright = NodeModule.createRequire(import.meta.url);
const loadPlaywright = () =>
  requirePlaywright("playwright-core") as typeof import("playwright-core");

const operationError = (
  tag: string,
  message: string,
  detail?: unknown,
  cause?: unknown,
): ServerBrowserOperationError =>
  new ServerBrowserOperationError({
    tag,
    message,
    ...(detail === undefined ? {} : { detail }),
    ...(cause === undefined ? {} : { cause }),
  });

class PreviewChromiumCdpEndpointError extends Error {
  override name = "PreviewChromiumCdpEndpointError";
}

/** A browser whose profile directory may hold a `DevToolsActivePort` file. */
export interface ChromiumBrowserCandidate {
  readonly id: string;
  readonly label: string;
  readonly devToolsActivePortPaths: ReadonlyArray<string>;
}

export interface DevToolsActivePort {
  readonly port: number;
  readonly path: string;
}

export interface ParsedExternalCdpEndpoint {
  readonly url: URL;
  /** The browser WebSocket endpoint Playwright connects to, when the input already is one. */
  readonly wsEndpoint: string | null;
  /** What the user sees: the origin for an HTTP endpoint, or the full WebSocket URL. */
  readonly display: string;
}

export interface ExternalCdpPage {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly close: () => Promise<void>;
}

export interface ExternalChromiumBackendOptions {
  readonly candidates?: ReadonlyArray<ChromiumBrowserCandidate>;
  readonly probe?: (endpoint: string) => Promise<ProbeOutcome>;
  readonly connectOverCDP?: (wsEndpoint: string) => Promise<Browser>;
}

interface ProbeOutcome {
  readonly ok: boolean;
  readonly label?: string;
  readonly browserVersion?: string;
  readonly endpoint?: string;
  readonly wsEndpoint?: string;
  readonly error?: string;
}

interface ExternalBackendState {
  readonly id: string;
  readonly label: string;
  readonly endpoint: string | null;
  readonly wsEndpoint: string | null;
  readonly available: boolean;
  readonly error: string | undefined;
}

interface ConnectionState {
  readonly browser: Browser;
  readonly browserCdp: CDPSession;
  refs: number;
  queue: Promise<void>;
}

export interface ResolvedExternalCdpTarget {
  readonly backendId: string;
}

const defaultChromiumBrowserCandidates = (): ReadonlyArray<ChromiumBrowserCandidate> => {
  const home = NodeOS.homedir();
  const mac = (suffix: string) =>
    `${home}/Library/Application Support/${suffix}/DevToolsActivePort`;
  const linux = (suffix: string) => `${home}/.config/${suffix}/DevToolsActivePort`;
  return [
    {
      id: "chrome",
      label: "Google Chrome",
      devToolsActivePortPaths: [mac("Google/Chrome"), linux("google-chrome")],
    },
    {
      id: "chromium",
      label: "Chromium",
      devToolsActivePortPaths: [mac("Chromium"), linux("chromium")],
    },
    {
      id: "edge",
      label: "Microsoft Edge",
      devToolsActivePortPaths: [mac("Microsoft Edge"), linux("microsoft-edge")],
    },
    {
      id: "brave",
      label: "Brave",
      devToolsActivePortPaths: [
        mac("BraveSoftware/Brave-Browser"),
        linux("BraveSoftware/Brave-Browser"),
      ],
    },
    {
      id: "vivaldi",
      label: "Vivaldi",
      devToolsActivePortPaths: [mac("Vivaldi"), linux("vivaldi")],
    },
    {
      id: "arc",
      label: "Arc",
      devToolsActivePortPaths: [mac("Arc/User Data"), linux("Arc")],
    },
  ];
};

/** Chrome writes the port on the first line and the browser WebSocket path on the second. */
export const parseDevToolsActivePort = (content: string): DevToolsActivePort | null => {
  const [portLine, pathLine] = content.split(/\r?\n/u);
  const port = Number(portLine?.trim() ?? "");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  const path = pathLine?.trim() ?? "";
  if (!path.startsWith("/devtools/browser/")) return null;
  return { port, path };
};

/** Every CDP endpoint must stay on this machine; a remote debugger would expose the user's browser. */
export const parseExternalCdpEndpoint = (rawUrl: string): ParsedExternalCdpEndpoint => {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0)
    throw new PreviewChromiumCdpEndpointError(
      "Enter a Chromium CDP endpoint such as http://127.0.0.1:9222.",
    );
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new PreviewChromiumCdpEndpointError(
      "Enter a full URL such as http://127.0.0.1:9222 or ws://127.0.0.1:9222/devtools/browser/….",
    );
  }
  if (!CDP_PROTOCOLS.has(url.protocol))
    throw new PreviewChromiumCdpEndpointError(
      "The Chromium CDP endpoint must use http, https, ws, or wss.",
    );
  if (url.username.length > 0 || url.password.length > 0)
    throw new PreviewChromiumCdpEndpointError(
      "The Chromium CDP endpoint must not carry credentials.",
    );
  if (!isLocalLoopbackHost(url.hostname))
    throw new PreviewChromiumCdpEndpointError(
      "The Chromium CDP endpoint must be a loopback address (localhost, 127.0.0.1, or [::1]). Remote endpoints are not allowed.",
    );
  const wsEndpoint = url.protocol === "ws:" || url.protocol === "wss:" ? url.href : null;
  return { url, wsEndpoint, display: wsEndpoint ?? url.origin };
};

/**
 * Page URLs an external Chromium tab may load or be driven on. Privileged pages (chrome://,
 * devtools://, extension pages, files) are refused so an agent never drives browser internals.
 */
export const assertExternalCdpUrlAllowed = (rawUrl: string): void => {
  if (rawUrl === "about:blank") return;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw operationError(
      "PreviewAutomationExecutionError",
      "That URL is not valid for an external Chromium tab.",
    );
  }
  if (url.protocol === "http:" || url.protocol === "https:") return;
  throw operationError(
    "PreviewAutomationExecutionError",
    `External Chromium tabs cannot open ${url.protocol} URLs. Use an http(s) URL.`,
    { protocol: url.protocol },
  );
};

const HTTP_SCHEMES: ReadonlyMap<string, string> = new Map([
  ["ws:", "http:"],
  ["wss:", "https:"],
]);

const versionUrlFor = (parsed: ParsedExternalCdpEndpoint): URL => {
  const scheme = HTTP_SCHEMES.get(parsed.url.protocol) ?? parsed.url.protocol;
  return new URL("/json/version", `${scheme}//${parsed.url.host}`);
};

const productLabel = (product: string): string => {
  if (/headlesschrome/iu.test(product)) return "Chromium (headless)";
  if (/edg/iu.test(product)) return "Microsoft Edge";
  if (/brave/iu.test(product)) return "Brave";
  if (/vivaldi/iu.test(product)) return "Vivaldi";
  if (/arc/iu.test(product)) return "Arc";
  if (/chromium/iu.test(product)) return "Chromium";
  if (/chrome/iu.test(product)) return "Google Chrome";
  return "Chromium";
};

const parseReportedWsEndpoint = (raw: string | null): string | null => {
  if (raw === null) return null;
  try {
    return parseExternalCdpEndpoint(raw).wsEndpoint;
  } catch {
    return null;
  }
};

const defaultProbe = async (rawUrl: string): Promise<ProbeOutcome> => {
  let parsed: ParsedExternalCdpEndpoint;
  try {
    parsed = parseExternalCdpEndpoint(rawUrl);
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(versionUrlFor(parsed), {
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok)
      return {
        ok: false,
        error: `The endpoint answered with HTTP ${response.status}. Enable remote debugging and try again.`,
      };
    const payload: unknown = await response.json();
    const record =
      typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
    const browser = typeof record.Browser === "string" ? record.Browser : "";
    const [product = "", version = ""] = browser.split("/");
    const reportedWs =
      typeof record.webSocketDebuggerUrl === "string" ? record.webSocketDebuggerUrl : null;
    const wsEndpoint = parsed.wsEndpoint ?? parseReportedWsEndpoint(reportedWs);
    if (wsEndpoint === null)
      return { ok: false, error: "The endpoint did not report a usable WebSocket debugger URL." };
    return {
      ok: true,
      label: productLabel(product),
      ...(version.length === 0 ? {} : { browserVersion: version }),
      endpoint: parsed.display,
      wsEndpoint,
    };
  } catch (cause) {
    return {
      ok: false,
      error:
        cause instanceof Error && cause.name === "AbortError"
          ? "The endpoint did not answer in time. Enable remote debugging and try again."
          : "Could not reach the endpoint. Enable remote debugging and try again.",
    };
  } finally {
    clearTimeout(timer);
  }
};

const readFileOrNull = (path: string): Promise<string | null> =>
  NodeFSP.readFile(path, "utf8").catch(() => null);

const safePageUrl = (page: Page): string => {
  try {
    return page.url();
  } catch {
    return "";
  }
};

const waitForNewPage = async (
  context: BrowserContext,
  before: ReadonlySet<Page>,
): Promise<Page | null> => {
  const deadline = Date.now() + PAGE_MATCH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const page = context
      .pages()
      .find((candidate) => !before.has(candidate) && safePageUrl(candidate) === "about:blank");
    if (page !== undefined) return page;
    await new Promise((resolve) => setTimeout(resolve, PAGE_MATCH_INTERVAL_MS));
  }
  return null;
};

const descriptorOf = (state: ExternalBackendState): BrowserBackendDescriptor => ({
  id: state.id,
  kind: "external-cdp",
  label: state.label,
  available: state.available,
  capabilities: {
    operations: [...EXTERNAL_CDP_SUPPORTED_OPERATIONS],
    handoff: true,
    screenshots: true,
  },
});

const profilesFor = (state: ExternalBackendState): ReadonlyArray<PreviewAutomationProfile> => [
  { id: `${state.id}/default`, name: state.label },
];

const stateForProbe = (
  id: string,
  label: string,
  endpoint: string | null,
  outcome: ProbeOutcome,
): ExternalBackendState => ({
  id,
  label,
  endpoint: outcome.ok ? (outcome.endpoint ?? endpoint) : endpoint,
  wsEndpoint: outcome.ok ? (outcome.wsEndpoint ?? null) : null,
  available: outcome.ok,
  error: outcome.ok ? undefined : (outcome.error ?? "The Chromium CDP endpoint is offline."),
});

export class ExternalChromiumBackend extends Context.Service<
  ExternalChromiumBackend,
  {
    /** Scans this machine's profile directories and the saved endpoint, then updates the registry. */
    readonly refresh: Effect.Effect<void>;
    /** External CDP backends discovered by the latest refresh, with endpoint and error detail. */
    readonly summaries: Effect.Effect<ReadonlyArray<PreviewBackendSummary>>;
    readonly probeEndpoint: (rawUrl?: string) => Effect.Effect<PreviewProbeChromiumCdpResult>;
    readonly resolveOpenTarget: (input: {
      readonly profileId?: string | undefined;
      readonly url?: string | undefined;
    }) => Effect.Effect<ResolvedExternalCdpTarget | null, ServerBrowserOperationError>;
    /** Creates a fresh background tab; never adopts or focuses one of the user's tabs. */
    readonly openBackgroundPage: (
      backendId: string,
    ) => Effect.Effect<ExternalCdpPage, ServerBrowserOperationError>;
  }
>()("t3/preview/ExternalChromiumBackend") {}

// oxlint-disable-next-line t3code/prefer-effect-fn -- Layer construction returns the service, not a reusable operation.
const make = (options: ExternalChromiumBackendOptions) =>
  Effect.gen(function* () {
    const registry = yield* BrowserBackendRegistry.BrowserBackendRegistry;
    const settings = yield* ServerSettings.ServerSettingsService;
    const candidates = options.candidates ?? defaultChromiumBrowserCandidates();
    const probe = options.probe ?? defaultProbe;
    const connectOverCDP =
      options.connectOverCDP ??
      ((wsEndpoint: string) =>
        loadPlaywright().chromium.connectOverCDP(wsEndpoint, {
          isLocal: true,
          timeout: CONNECT_TIMEOUT_MS,
        }));

    const backends = new Map<string, ExternalBackendState>();
    const registrations = new Map<string, Scope.Closeable>();
    const connections = new Map<string, ConnectionState>();
    const connecting = new Map<string, Promise<ConnectionState>>();

    const readConfiguredEndpoint = settings.getSettings.pipe(
      Effect.map((current) => current.externalChromiumCdpEndpoint),
      Effect.orElseSucceed(() => null),
    );

    const ensureRegistered = Effect.fn("ExternalChromiumBackend.ensureRegistered")(function* (
      id: string,
    ) {
      if (registrations.has(id)) return;
      const scope = yield* Scope.make();
      const backend: BrowserBackend = {
        get descriptor() {
          const state = backends.get(id);
          return state === undefined
            ? {
                id,
                kind: "external-cdp" as const,
                label: id,
                available: false,
                capabilities: {
                  operations: [...EXTERNAL_CDP_SUPPORTED_OPERATIONS],
                  handoff: true,
                  screenshots: true,
                },
              }
            : descriptorOf(state);
        },
        get profiles() {
          const state = backends.get(id);
          return state === undefined ? [] : profilesFor(state);
        },
      };
      yield* registry.register(backend).pipe(Effect.provideService(Scope.Scope, scope));
      registrations.set(id, scope);
    });

    const loadCandidate = Effect.fn("ExternalChromiumBackend.loadCandidate")(function* (
      candidate: ChromiumBrowserCandidate,
    ) {
      for (const path of candidate.devToolsActivePortPaths) {
        const content = yield* Effect.promise(() => readFileOrNull(path));
        if (content === null) continue;
        const parsed = parseDevToolsActivePort(content);
        if (parsed === null)
          return stateForProbe(`${CDP_BACKEND_PREFIX}${candidate.id}`, candidate.label, null, {
            ok: false,
            error: `The DevToolsActivePort file for ${candidate.label} is malformed. Restart the browser with remote debugging enabled.`,
          });
        const endpoint = `http://127.0.0.1:${parsed.port}`;
        const outcome = yield* Effect.promise(() => probe(endpoint));
        return stateForProbe(
          `${CDP_BACKEND_PREFIX}${candidate.id}`,
          candidate.label,
          endpoint,
          outcome,
        );
      }
      return null;
    });

    const refresh = Effect.fn("ExternalChromiumBackend.refresh")(function* () {
      const configured = yield* readConfiguredEndpoint;
      const loaded = yield* Effect.forEach(candidates, loadCandidate, {
        concurrency: "unbounded",
      });
      const next = new Map<string, ExternalBackendState>();
      for (const state of loaded) if (state !== null) next.set(state.id, state);
      for (const candidate of candidates) {
        const id = `${CDP_BACKEND_PREFIX}${candidate.id}`;
        if (next.has(id) || !backends.has(id)) continue;
        const previous = backends.get(id)!;
        next.set(id, {
          ...previous,
          available: false,
          wsEndpoint: null,
          error: `Remote debugging is not enabled for ${candidate.label}.`,
        });
      }
      if (configured !== null) {
        const outcome = yield* Effect.promise(() => probe(configured));
        const label = outcome.ok && outcome.label !== undefined ? outcome.label : "Chromium CDP";
        next.set(CUSTOM_BACKEND_ID, stateForProbe(CUSTOM_BACKEND_ID, label, configured, outcome));
      }
      for (const id of backends.keys()) {
        if (next.has(id)) continue;
        backends.delete(id);
        const scope = registrations.get(id);
        registrations.delete(id);
        if (scope !== undefined) yield* Scope.close(scope, Exit.void);
      }
      for (const [id, state] of next) {
        backends.set(id, state);
        yield* ensureRegistered(id);
      }
    });

    const summaries: ExternalChromiumBackend["Service"]["summaries"] = Effect.sync(() =>
      [...backends.values()].map((state): PreviewBackendSummary => ({
        id: state.id,
        kind: "external-cdp",
        label: state.label,
        available: state.available,
        supportedOperations: [...EXTERNAL_CDP_SUPPORTED_OPERATIONS],
        profiles: profilesFor(state),
        ...(state.endpoint === null ? {} : { endpoint: state.endpoint }),
        ...(state.error === undefined ? {} : { error: state.error }),
      })),
    );

    const probeEndpoint: ExternalChromiumBackend["Service"]["probeEndpoint"] = Effect.fn(
      "ExternalChromiumBackend.probeEndpoint",
    )(function* (rawUrl) {
      const endpoint = rawUrl?.trim() ?? "";
      const target = endpoint.length > 0 ? endpoint : ((yield* readConfiguredEndpoint) ?? "");
      if (target.length === 0)
        return {
          ok: false,
          error: "Enter a Chromium CDP endpoint such as http://127.0.0.1:9222.",
        };
      const outcome = yield* Effect.promise(() => probe(target));
      if (!outcome.ok)
        return { ok: false, error: outcome.error ?? "The Chromium CDP endpoint is offline." };
      return {
        ok: true,
        ...(outcome.label === undefined ? {} : { label: outcome.label }),
        ...(outcome.browserVersion === undefined ? {} : { browserVersion: outcome.browserVersion }),
        ...(outcome.endpoint === undefined ? {} : { endpoint: outcome.endpoint }),
      };
    });

    const splitExternalProfile = (profileId: string): string | undefined => {
      if (!profileId.startsWith(CDP_BACKEND_PREFIX)) return undefined;
      const separator = profileId.indexOf("/");
      return separator === -1 ? profileId : profileId.slice(0, separator);
    };

    const unavailable = (backendId: string, state: ExternalBackendState | undefined) =>
      operationError(
        "PreviewAutomationNoAvailableHostError",
        state?.error ??
          `The Chromium CDP backend ${backendId} is offline. Enable remote debugging or pick another backend.`,
        { backendId },
      );

    // A saved default endpoint outlives the process: after a restart `backends` is empty until the
    // first listing refresh, so a direct `preview_open` must discover the browser itself.
    const ensureDiscovered = Effect.fnUntraced(function* (backendId: string) {
      const current = backends.get(backendId);
      if (current !== undefined && current.available && current.wsEndpoint !== null) return current;
      yield* refresh().pipe(Effect.ignore);
      return backends.get(backendId);
    });

    const resolveOpenTarget: ExternalChromiumBackend["Service"]["resolveOpenTarget"] = Effect.fn(
      "ExternalChromiumBackend.resolveOpenTarget",
    )(function* (input) {
      if (input.profileId !== undefined) {
        const backendId = splitExternalProfile(input.profileId);
        if (backendId !== undefined) {
          const state = yield* ensureDiscovered(backendId);
          if (state === undefined || !state.available || state.wsEndpoint === null)
            return yield* unavailable(backendId, state);
          return { backendId };
        }
      }
      const defaultBackendId = yield* settings.getSettings.pipe(
        Effect.map((current) => current.defaultBrowserBackendId),
        Effect.orElseSucceed(() => null),
      );
      if (
        defaultBackendId === null ||
        !defaultBackendId.startsWith(CDP_BACKEND_PREFIX) ||
        input.url === undefined
      )
        return null;
      const parsed = URL.parse(input.url);
      // Local dev servers stay in the built-in browser, as they do for WebExtension defaults.
      if (
        parsed === null ||
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        isLocalLoopbackHost(parsed.hostname)
      )
        return null;
      const state = yield* ensureDiscovered(defaultBackendId);
      if (state === undefined || !state.available || state.wsEndpoint === null)
        return yield* unavailable(defaultBackendId, state);
      return { backendId: defaultBackendId };
    });

    const detachConnection = async (backendId: string, connection: ConnectionState) => {
      if (connections.get(backendId) !== connection) return;
      connections.delete(backendId);
      await connection.browserCdp.detach().catch(() => {});
      // A browser from `connectOverCDP` is remote from Playwright's view: `close()` disconnects
      // this client and leaves the user's Chromium process running.
      await connection.browser.close().catch(() => {});
    };

    const acquireConnection = async (
      backendId: string,
      wsEndpoint: string,
    ): Promise<ConnectionState> => {
      const existing = connections.get(backendId);
      // The external browser outlives this client: a closed or restarted Chrome leaves a cached
      // browser that can never open tabs, so that connection must be replaced.
      if (existing !== undefined && existing.browser.isConnected?.() !== false) return existing;
      if (existing !== undefined) connections.delete(backendId);
      const pending = connecting.get(backendId);
      if (pending !== undefined) return pending;
      const promise = (async () => {
        const browser = await connectOverCDP(wsEndpoint);
        const browserCdp = await browser.newBrowserCDPSession();
        const connection: ConnectionState = {
          browser,
          browserCdp,
          refs: 0,
          queue: Promise.resolve(),
        };
        connections.set(backendId, connection);
        browser.once?.("disconnected", () => {
          if (connections.get(backendId) === connection) connections.delete(backendId);
        });
        return connection;
      })().finally(() => connecting.delete(backendId));
      connecting.set(backendId, promise);
      return promise;
    };

    const createBackgroundPage = async (
      backendId: string,
      connection: ConnectionState,
    ): Promise<ExternalCdpPage> => {
      connection.refs += 1;
      let page: Page | null = null;
      try {
        // Serialize target creation so concurrent opens never snapshot the same `before` page set.
        const queued = connection.queue.then(async () => {
          const context =
            connection.browser.contexts()[0] ?? (await connection.browser.newContext());
          const before = new Set(context.pages());
          const { targetId } = await connection.browserCdp.send("Target.createTarget", {
            url: "about:blank",
            background: true,
          });
          let created = await waitForNewPage(context, before);
          if (created === null) {
            await connection.browserCdp.send("Target.closeTarget", { targetId }).catch(() => {});
            created = await context.newPage();
          }
          return { context, page: created };
        });
        connection.queue = queued.then(
          () => undefined,
          () => undefined,
        );
        const createdPage = await queued;
        page = createdPage.page;
        const openedPage = createdPage.page;
        const cdp = await createdPage.context.newCDPSession(openedPage);
        // A background tab still runs input; emulating focus keeps click, type, and keys working
        // without the browser switching to the tab and stealing the user's focus.
        await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
        let closed = false;
        return {
          page: openedPage,
          cdp,
          close: async () => {
            if (closed) return;
            closed = true;
            await openedPage.close().catch(() => {});
            connection.refs = Math.max(0, connection.refs - 1);
            if (connection.refs === 0) await detachConnection(backendId, connection);
          },
        };
      } catch (cause) {
        // A half-opened tab must clean up its page and release its ref on the shared connection.
        if (page !== null) await page.close().catch(() => {});
        connection.refs = Math.max(0, connection.refs - 1);
        if (connection.refs === 0) await detachConnection(backendId, connection);
        throw cause;
      }
    };

    const openBackgroundPage: ExternalChromiumBackend["Service"]["openBackgroundPage"] = Effect.fn(
      "ExternalChromiumBackend.openBackgroundPage",
    )(function* (backendId) {
      const state = backends.get(backendId);
      if (state === undefined || !state.available || state.wsEndpoint === null)
        return yield* unavailable(backendId, state);
      const connection = yield* Effect.tryPromise({
        try: () => acquireConnection(backendId, state.wsEndpoint!),
        catch: (cause) =>
          operationError(
            "PreviewAutomationNoAvailableHostError",
            `Could not connect to ${state.label} over CDP. Enable remote debugging and try again.`,
            { backendId, endpoint: state.endpoint },
            cause,
          ),
      });
      return yield* Effect.tryPromise({
        try: () => createBackgroundPage(backendId, connection),
        catch: (cause) =>
          operationError(
            "PreviewAutomationExecutionError",
            `Could not open a background tab in ${state.label}.`,
            { backendId },
            cause,
          ),
      });
    });

    // The layer owns every registration scope and Playwright connection; releasing them keeps a
    // reloaded server from leaking registry entries or CDP clients.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        for (const scope of registrations.values()) yield* Scope.close(scope, Exit.void);
        registrations.clear();
        for (const connection of connections.values()) {
          yield* Effect.promise(async () => {
            await connection.browserCdp.detach().catch(() => {});
            await connection.browser.close().catch(() => {});
          });
        }
        connections.clear();
      }),
    );

    return ExternalChromiumBackend.of({
      refresh: refresh(),
      summaries,
      probeEndpoint,
      resolveOpenTarget,
      openBackgroundPage,
    });
  });

/** Stands in for the external backend where no Chromium CDP browser is available, such as tests. */
export const empty = ExternalChromiumBackend.of({
  refresh: Effect.void,
  summaries: Effect.succeed([]),
  probeEndpoint: () =>
    Effect.succeed({
      ok: false,
      error: "External Chromium CDP is not available in this environment.",
    }),
  resolveOpenTarget: () => Effect.succeed(null),
  openBackgroundPage: (backendId) =>
    Effect.fail(
      operationError(
        "PreviewAutomationNoAvailableHostError",
        `The Chromium CDP backend ${backendId} is not available.`,
        { backendId },
      ),
    ),
});

export const layerWithOptions = (options: ExternalChromiumBackendOptions) =>
  Layer.effect(ExternalChromiumBackend, make(options));

export const layer = layerWithOptions({});
