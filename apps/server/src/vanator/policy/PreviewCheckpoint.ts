import type { PreviewAutomationStatus, PreviewTabId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";

import * as ServerConfig from "../../config.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PolicyCheckpoint from "./PolicyCheckpoint.ts";
import { matchSensitiveOrigin, type SensitiveOriginMatch } from "./sensitiveOrigins.ts";
import * as VanatorStore from "./VanatorStore.ts";

const STATUS_TIMEOUT_MS = 3_000;

export const PreviewCheckpointErrorCode = Schema.Literals([
  "origin_unknown",
  "parent_not_active",
  "policy_denied",
  "checkpoint_failed",
]);

export class PreviewCheckpointError extends Schema.TaggedError<PreviewCheckpointError>()(
  "PreviewCheckpointError",
  {
    code: PreviewCheckpointErrorCode,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type PreviewGatedTool =
  | "preview_act"
  | "preview_evaluate"
  | "preview_dialog"
  | "preview_snapshot"
  | "preview_recording_start"
  | "preview_recording_stop";

export interface PreviewGatedPage {
  readonly url: string | null;
  readonly title: string | null;
}

export interface PreviewGateInput {
  readonly tool: PreviewGatedTool;
  /** The `preview_act` action, shown on the card. */
  readonly action?: string;
  readonly tabId?: PreviewTabId | undefined;
  /** Checks this captured page instead of reading the tab's status. */
  readonly page?: PreviewGatedPage;
  /** A site the earlier gate for this same call already cleared; it is not asked again. */
  readonly clearedSite?: string | undefined;
}

const isCapture = (tool: PreviewGatedTool) =>
  tool === "preview_snapshot" ||
  tool === "preview_recording_start" ||
  tool === "preview_recording_stop";

export class PreviewCheckpoint extends Context.Service<
  PreviewCheckpoint,
  {
    /**
     * Succeeds when the call may run; asks on sensitive origins and fails when declined.
     * Returns the sensitive site it cleared, if any.
     */
    readonly gate: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      input: PreviewGateInput,
    ) => Effect.Effect<string | undefined, PreviewCheckpointError>;
  }
>()("t3/vanator/policy/PreviewCheckpoint") {}

// T3 Code's own web UI names itself in browser tab titles; acting on it could answer the
// agent's own approval cards with a session signed in inside the preview profile.
const HOST_APP_TITLE_RE = /\bT3 Code\b/i;
const HOST_APP_DOMAIN = "t3.codes";

function matchHostAppPage(page: PreviewGatedPage): SensitiveOriginMatch | undefined {
  let host: string | undefined;
  try {
    host = page.url === null ? undefined : new URL(page.url).hostname.toLowerCase();
  } catch {
    host = undefined;
  }
  const onHostDomain =
    host !== undefined && (host === HOST_APP_DOMAIN || host.endsWith(`.${HOST_APP_DOMAIN}`));
  if (!onHostDomain && !(page.title != null && HOST_APP_TITLE_RE.test(page.title))) {
    return undefined;
  }
  return { host: host ?? "T3 Code", matched: "T3 Code", source: "built-in" };
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

// The machine's own names and addresses reach the server too when it listens on all interfaces.
function ownMachineHosts(): ReadonlySet<string> {
  const hosts = new Set<string>([NodeOS.hostname().toLowerCase()]);
  for (const entries of Object.values(NodeOS.networkInterfaces())) {
    for (const entry of entries ?? []) {
      hosts.add(
        entry.family === "IPv6" ? `[${entry.address.split("%")[0]!.toLowerCase()}]` : entry.address,
      );
    }
  }
  return hosts;
}

// The server's own address is the web UI too, whatever its tab title says.
function matchOwnOrigin(
  pageUrl: string | null,
  server: { readonly port: number; readonly host: string | undefined },
): SensitiveOriginMatch | undefined {
  if (pageUrl === null) return undefined;
  let url: URL;
  try {
    url = new URL(pageUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  if (port !== server.port) return undefined;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const ownHost = server.host?.toLowerCase().replace(/\.+$/, "");
  if (!(LOOPBACK_HOSTS.has(host) || host === ownHost || ownMachineHosts().has(host))) {
    return undefined;
  }
  return { host: url.host, matched: "T3 Code", source: "built-in" };
}

const make = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const store = yield* VanatorStore.VanatorStore;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const checkpoint = yield* PolicyCheckpoint.PolicyCheckpoint;

  const readStatus = (
    scope: McpInvocationContext.McpThreadInvocationScope,
    input: PreviewGateInput,
  ) =>
    broker
      .invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
        timeoutMs: STATUS_TIMEOUT_MS,
        updateCurrentTab: false,
        ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
      })
      .pipe(
        Effect.mapError(
          () =>
            new PreviewCheckpointError({
              code: "origin_unknown",
              reason:
                "Could not read the preview page's address to check it against sensitive sites. Check preview_status and try again.",
            }),
        ),
      );

  const gate: PreviewCheckpoint["Service"]["gate"] = Effect.fn("PreviewCheckpoint.gate")(
    function* (scope, input) {
      const capture = isCapture(input.tool);
      const page: PreviewGatedPage & Pick<PreviewAutomationStatus, "tabs"> =
        input.page ?? (yield* readStatus(scope, input));
      const policy = yield* store.getPolicy.pipe(
        Effect.mapError(
          (error) =>
            new PreviewCheckpointError({ code: "checkpoint_failed", reason: error.message }),
        ),
      );
      const matchUrl = (url: string | null) =>
        matchOwnOrigin(url, serverConfig) ?? matchSensitiveOrigin(url, policy.sensitiveOrigins);
      // A recording stop may target a tab other than the current one, so every thread tab counts.
      const otherTabs = input.tool === "preview_recording_stop" ? (page.tabs ?? []) : [];
      const match =
        matchHostAppPage(page) ??
        matchUrl(page.url) ??
        otherTabs.reduce<SensitiveOriginMatch | undefined>(
          (found, tab) =>
            found ?? matchHostAppPage({ url: tab.url, title: null }) ?? matchUrl(tab.url),
          undefined,
        );
      if (match === undefined || match.host === input.clearedSite) return input.clearedSite;

      if (capture) {
        const consent = yield* store
          .hasConsent(scope.thread.threadId, "screenshots")
          .pipe(Effect.orElseSucceed(() => false));
        if (consent) return match.host;
      }

      const records = yield* threadManagement
        .getThreadRecords(scope.thread.threadId, ["runs"])
        .pipe(
          Effect.mapError(
            () =>
              new PreviewCheckpointError({
                code: "parent_not_active",
                reason: "Could not read the active run for this thread.",
              }),
          ),
        );
      const activeRun = ThreadManagementService.latestActiveRun(records);
      if (
        activeRun === undefined ||
        activeRun.rootNodeId === null ||
        activeRun.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new PreviewCheckpointError({
          code: "parent_not_active",
          reason: `${match.host} is a sensitive site, and asking for approval requires an active run owned by this MCP provider session.`,
        });
      }

      const auth = yield* checkpoint
        .authorize({
          threadId: scope.thread.threadId,
          runId: activeRun.id,
          nodeId: activeRun.rootNodeId,
          providerInstanceId: scope.thread.providerInstanceId,
          tool: input.tool,
          args: {
            site: match.host,
            ...(input.action === undefined ? {} : { action: input.action }),
          },
          target: { processName: match.host },
          forceAsk: capture
            ? {
                floorRule: "sensitive_origin_capture",
                reason: `Capturing ${match.host} needs approval because it is a sensitive site and this thread has no screenshot consent.`,
              }
            : {
                floorRule: "sensitive_origin",
                reason: `${match.host} is a sensitive site, so agent actions there need approval.`,
              },
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new PreviewCheckpointError({ code: "checkpoint_failed", reason: error.message }),
          ),
        );
      if (!auth.allowed) {
        return yield* new PreviewCheckpointError({ code: "policy_denied", reason: auth.reason });
      }
      return match.host;
    },
  );

  return PreviewCheckpoint.of({ gate });
});

export const layer = Layer.effect(PreviewCheckpoint, make);
