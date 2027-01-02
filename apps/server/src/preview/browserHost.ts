import {
  BUILTIN_BROWSER_HOST_ID,
  isExternalBrowserTabId,
} from "@t3tools/contracts/externalBrowser";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PreviewTabId } from "@t3tools/contracts/preview";
import type { BrowserNavigationTarget } from "@t3tools/contracts/previewAutomation";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { isLoopbackHost, normalizePreviewUrl } from "@t3tools/shared/preview";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { externalBrowsersEnabled } from "./externalBrowsersLab.ts";
import { hasPersonBehind } from "../mcp/runOrigin.ts";

type ExternalHost = Effect.Success<
  ReturnType<PreviewAutomationBroker.PreviewAutomationBroker["Service"]["listExternalHosts"]>
>[number];

/** Where a preview call runs: T3's own preview, or a browser of the user's. */
export type PreviewHost =
  | {
      readonly kind: "builtin";
      /** Set when this turn named the built-in preview and may make it the thread's choice. */
      readonly chosen?: true;
    }
  | {
      readonly kind: "external";
      readonly clientId: string;
      readonly autoAllowOrigins: boolean;
      /** Reached through a tab the user handed over, which makes this browser the thread's. */
      readonly handed?: true;
    };

const BUILTIN: PreviewHost = { kind: "builtin" };

interface NavigationInput {
  readonly url?: string | undefined;
  readonly target?: BrowserNavigationTarget | undefined;
}

const isLoopbackUrl = (url: string) => {
  try {
    const { hostname } = new URL(normalizePreviewUrl(url));
    return (
      isLoopbackHost(hostname) || isLocalLoopbackHost(hostname) || /\.localhost\.?$/.test(hostname)
    );
  } catch {
    return false;
  }
};

/** Whether the page is on the environment's own machine, which only a browser there can load. */
export const isLoopbackNavigation = ({ url, target }: NavigationInput) =>
  target?.kind === "environment-port" || isLoopbackUrl(target?.url ?? url ?? "");

/**
 * The user's browser takes a plain URL and nothing else. It cannot resolve "a port in this
 * environment"; one that shares the environment's loopback reaches the same server at `localhost`.
 */
export const forExternalBrowser = <Input extends NavigationInput>(input: Input): Input => {
  const { target } = input;
  if (target === undefined) return input;
  if (target.kind === "url") return { ...input, target: undefined, url: target.url };
  const path = target.path ?? "/";
  return {
    ...input,
    target: undefined,
    url: `${target.protocol ?? "http"}://localhost:${target.port}${path.startsWith("/") ? path : `/${path}`}`,
  };
};

const HANDED_TAB_NOTE =
  "The user handed this tab of their own to an agent. When they ask you to use it, pass its tabId; the first thread to do so keeps it.";

const SAFARI_BETA_NOTE =
  "Safari support is in beta: it reconnects about once a minute, so a call can wait up to a minute";
// Safari unloads an idle extension after about 30 s; its one-minute alarm brings it back.
const SAFARI_RECENTLY_SEEN_MS = 120_000;
const SAFARI_RECONNECT_WAIT = "70 seconds";

/** Told by the product, since the user may have named the browser anything. */
const isSafari = (host: Pick<PairedHost, "browserName" | "productName">) =>
  /^safari\b/i.test(host.productName ?? host.browserName);

const betaFields = (host: Pick<PairedHost, "browserName" | "productName">) =>
  isSafari(host) ? { beta: true, note: SAFARI_BETA_NOTE } : {};

type PairedHost = PreviewAutomationBroker.PairedExternalBrowser;

const offlineMessage = (host: PairedHost) =>
  host.loopbackShared
    ? `${host.browserName} is not running on this computer. Ask the user to open it, then retry.`
    : `${host.label} is offline. Ask the user to open it.`;

/** The paired browser `clientId` names in this environment, while it is not connected. */
const findOffline = Effect.fnUntraced(function* (
  environmentId: McpInvocationContext.McpThreadInvocationScope["environmentId"],
  clientId: string,
) {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  return (yield* broker.listPairedHosts).find(
    (host) => host.clientId === clientId && host.environmentId === environmentId && !host.connected,
  );
});

/** Safari asleep a moment ago comes back on its alarm; any other closed browser waits for the user. */
const awaitReconnect = Effect.fn("PreviewToolkit.awaitReconnect")(function* (host: PairedHost) {
  const now = yield* Clock.currentTimeMillis;
  if (!isSafari(host) || now - Date.parse(host.lastSeenAt) > SAFARI_RECENTLY_SEEN_MS) {
    return false;
  }
  yield* Effect.annotateCurrentSpan({ clientId: host.clientId, browserName: host.browserName });
  yield* Effect.logInfo("waiting for Safari to reconnect", { clientId: host.clientId });
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  return yield* broker.awaitConnected(host.clientId, SAFARI_RECONNECT_WAIT);
});

const describeHosts = (hosts: ReadonlyArray<ExternalHost>) =>
  hosts.map((host) => `${host.label} (browserHostId="${host.clientId}")`).join("; ");

const useBuiltin = `pass browserHostId="${BUILTIN_BROWSER_HOST_ID}" to preview_open for T3's built-in preview`;

/**
 * Whether this call may reach the user's own browser, with their signed-in sessions. A turn in a
 * thread of this environment may when a person is behind it, including one their agent started or
 * steered: not an outside client, a thread a linked environment started, a workflow, a scheduled
 * run, or a turn any of those started. Anything unreadable counts as not allowed.
 */
export const externalBrowserAccess = Effect.fn("PreviewToolkit.externalBrowserAccess")(
  function* (scope: McpInvocationContext.McpThreadInvocationScope) {
    if (scope.client !== undefined || !(yield* externalBrowsersEnabled)) return undefined;
    const { threadId } = scope.thread;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId);
    if (
      shell === null ||
      shell.activeRunId === null ||
      !(yield* hasPersonBehind(threadId, shell.activeRunId))
    ) {
      return undefined;
    }
    return {
      autoAllowOrigins:
        shell.runtimeMode === "full-access" &&
        !isRuntimeModeAbove(shell.runtimeMode, scope.runtimeModeCeiling),
    };
  },
  Effect.orElseSucceed(() => undefined),
);

type ExternalBrowserAccess = ReturnType<typeof externalBrowserAccess>;

/** The user's connected browsers that can open a page, then the paired ones that are offline, for a caller that may use them. */
export const listExternalHostsFor = Effect.fn("PreviewToolkit.listExternalHostsFor")(function* (
  scope: McpInvocationContext.McpThreadInvocationScope,
  access: ExternalBrowserAccess = externalBrowserAccess(scope),
) {
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const connected = (yield* broker.listExternalHosts(scope.environmentId)).flatMap(
    ({ canOpen, screencast: _screencast, tabs, productName, ...host }) => {
      if (!canOpen) return [];
      // A tab another thread has is that thread's, and is not shown to this one.
      const offered = tabs.flatMap(({ tabId, threadId, handedOver, url, title }) =>
        handedOver && threadId === null ? [{ tabId, url, title, note: HANDED_TAB_NOTE }] : [],
      );
      // Nor is where the user goes while they have a tab, as to sign in.
      const own = tabs.flatMap(({ tabId, threadId, url, title, controller }) => {
        if (threadId !== scope.thread.threadId) return [];
        return [controller === "you" ? { tabId, url: null, title: null } : { tabId, url, title }];
      });
      return [
        {
          ...host,
          ...betaFields({ browserName: host.browserName, productName }),
          ...(offered.length === 0 ? {} : { handedTabs: offered }),
          ...(own.length === 0 ? {} : { tabs: own }),
        },
      ];
    },
  );
  const listed = new Set(connected.map((host) => host.clientId));
  const offline = (yield* broker.listPairedHosts).flatMap((host) =>
    host.environmentId === scope.environmentId && !host.connected && !listed.has(host.clientId)
      ? [
          {
            clientId: host.clientId,
            label: host.label,
            browserName: host.browserName,
            os: host.os,
            loopbackShared: host.loopbackShared,
            connected: false,
            lastSeenAt: host.lastSeenAt,
            ...betaFields(host),
          },
        ]
      : [],
  );
  const hosts = [...connected, ...offline];
  return hosts.length > 0 && (yield* access) !== undefined ? hosts : [];
});

/**
 * Picks the host for one preview call: the agent's `browserHostId`, else the browser that holds
 * the call's tab, else the thread's binding, else, where `prefer` is set and the thread has not
 * chosen, the one browser that can show the page. A chosen browser that cannot or may not serve this turn fails the call; it never falls
 * back. `access` is this turn's access when the caller already read it.
 */
export const resolvePreviewHost = Effect.fn("PreviewToolkit.resolvePreviewHost")(function* (
  scope: McpInvocationContext.McpThreadInvocationScope,
  input: {
    readonly tabId?: PreviewTabId | undefined;
    readonly browserHostId?: string | undefined;
    readonly loopback?: boolean;
    readonly prefer?: boolean;
    readonly access?: ExternalBrowserAccess;
  },
): Effect.fn.Return<
  PreviewHost,
  OrchestratorMcpFailure,
  | PreviewAutomationBroker.PreviewAutomationBroker
  | ServerSettings.ServerSettingsService
  | ThreadManagementService.ThreadManagementService
> {
  // Off in Labs, there are no such browsers. The thread keeps its binding for when they are back.
  if (!(yield* externalBrowsersEnabled)) {
    if (input.browserHostId === undefined || input.browserHostId === BUILTIN_BROWSER_HOST_ID) {
      return BUILTIN;
    }
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `The user's own browsers are turned off in this environment. The user can turn them on in Settings → Labs. Until then, ${useBuiltin}.`,
    });
  }
  const readAccess = input.access ?? externalBrowserAccess(scope);
  // Any turn may use the built-in preview for a call. Only one that could have used the user's
  // browser decides where the thread goes next, so an automatic turn cannot undo their choice.
  if (input.browserHostId === BUILTIN_BROWSER_HOST_ID) {
    return (yield* readAccess) === undefined ? BUILTIN : { kind: "builtin", chosen: true };
  }
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const followsBinding = input.tabId === undefined || isExternalBrowserTabId(input.tabId);
  // A thread may have tabs in several browsers. Each of its tabs, and a handed tab no thread took,
  // is reached in the browser that holds it; the binding only places calls that name no tab.
  const { tabId } = input;
  const tabHost =
    input.browserHostId === undefined && tabId !== undefined && isExternalBrowserTabId(tabId)
      ? (yield* broker.listExternalHosts(scope.environmentId)).flatMap(({ clientId, tabs }) =>
          tabs.flatMap((tab) =>
            tab.tabId === tabId &&
            (tab.threadId === scope.thread.threadId || (tab.handedOver && tab.threadId === null))
              ? [{ clientId, handedOver: tab.handedOver }]
              : [],
          ),
        )[0]
      : undefined;
  const chosen =
    input.browserHostId ??
    tabHost?.clientId ??
    (followsBinding ? yield* broker.getThreadBinding(scope.thread.threadId) : null);
  // A thread told to stay in the built-in preview is not offered the preferred browser again.
  if (chosen === BUILTIN_BROWSER_HOST_ID) return BUILTIN;
  const mayPrefer = chosen === null && input.prefer === true && input.tabId === undefined;
  if (chosen === null && !mayPrefer) return BUILTIN;

  const hosts = yield* broker.listExternalHosts(scope.environmentId);
  if (chosen === null && hosts.length === 0) return BUILTIN;
  let access = yield* readAccess;
  const denied = new OrchestratorMcpFailure({
    code: "capability_denied",
    message: `The user's own browser serves only a turn the user started in a thread of this environment. In a linked, workflow, scheduled or agent-started turn, ${useBuiltin}, then pass the returned tabId on every later preview call.`,
  });
  if (access === undefined) {
    // Only the default may quietly become the built-in preview. A browser the agent named or
    // the thread is bound to is the user's choice, and this turn does not get a different one.
    if (chosen === null) return BUILTIN;
    return yield* denied;
  }

  if (chosen === null) {
    const able = hosts.filter(
      (host) => host.canOpen && (input.loopback !== true || host.loopbackShared),
    );
    if (able.length > 1) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Several of the user's browsers are connected: ${describeHosts(able)}. Ask the user which one to use, then call preview_open with its browserHostId, or ${useBuiltin}.`,
      });
    }
    return able[0] === undefined
      ? BUILTIN
      : { kind: "external", clientId: able[0].clientId, ...access };
  }

  let host = hosts.find((candidate) => candidate.clientId === chosen);
  if (host === undefined) {
    const offline = yield* findOffline(scope.environmentId, chosen);
    if (offline !== undefined) {
      if (yield* awaitReconnect(offline)) {
        // A minute may have passed, in which the turn can have ended or been steered.
        access = yield* externalBrowserAccess(scope);
        if (access === undefined) return yield* denied;
        host = (yield* broker.listExternalHosts(scope.environmentId)).find(
          (candidate) => candidate.clientId === chosen,
        );
      }
      if (host === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "provider_unavailable",
          message: offlineMessage(offline),
        });
      }
    }
  }
  if (host === undefined) {
    const others = hosts.length === 0 ? "" : ` Connected: ${describeHosts(hosts)}.`;
    return yield* new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message:
        input.browserHostId === undefined
          ? `This thread uses the user's browser "${chosen}", which is not connected. Ask the user to reopen it, or ${useBuiltin}.${others}`
          : `Browser "${chosen}" is not connected.${others}`,
    });
  }
  if (!host.canOpen) {
    return yield* new OrchestratorMcpFailure({
      code: "provider_unavailable",
      message: `${host.label} cannot open pages for an agent from this environment. Use another of the user's browsers, or ${useBuiltin}.`,
    });
  }
  if (input.loopback === true && !host.loopbackShared) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `${host.label} runs on another machine and cannot load this environment's localhost. For a dev server here, ${useBuiltin}.`,
    });
  }
  return {
    kind: "external",
    clientId: host.clientId,
    ...access,
    ...(tabHost?.handedOver === true ? { handed: true } : {}),
  };
});
