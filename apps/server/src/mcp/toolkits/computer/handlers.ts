import {
  type ComputerApp,
  ComputerActInputStrict,
  type ComputerSnapshot,
  ComputerUseError,
  type ComputerUseOperation,
  OrchestratorMcpFailure,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ComputerUse from "../../../computerUse/ComputerUse.ts";
import { computerUseAppKey } from "../../../computerUse/computerUsePolicy.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ComputerSnapshotToolkit, ComputerStandardToolkit, type ComputerToolkit } from "./tools.ts";

const SNAPSHOT_TIMEOUT_SECONDS = 30;
const OPEN_TIMEOUT = "30 seconds";

/** What the helper reads of a window; `ref` names the window itself and stays put while it lives. */
export interface HelperSnapshot {
  readonly window: { readonly title: string; readonly ref?: string };
  readonly windows: ReadonlyArray<string>;
  readonly tree?: string;
  readonly truncated?: boolean;
  readonly screenshot?: ComputerSnapshot["screenshot"];
  readonly screenshotError?: string;
}

const decodeActInput = Schema.decodeUnknownEffect(ComputerActInputStrict);

const agentName = (scope: McpInvocationContext.McpThreadInvocationScope) => {
  const instanceId: string = scope.thread.providerInstanceId;
  return PROVIDER_DISPLAY_NAMES[instanceId as ProviderDriverKind] ?? "this agent";
};

const session = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("computer");
  const computerUse = yield* ComputerUse.ComputerUse;
  return { scope, computerUse };
});

/** Resolves the app and holds the call until the user has allowed this agent to drive it. */
const approvedApp = Effect.fn("ComputerToolkit.approvedApp")(function* (
  operation: ComputerUseOperation,
  app: string,
) {
  const { scope, computerUse } = yield* session;
  if (!computerUse.supported) {
    return yield* new ComputerUseError({ operation, reason: "unsupported" });
  }
  const resolved = yield* computerUse.resolve(operation, app);
  const verdict = yield* computerUse.authorize({
    operation,
    session: `${scope.environmentId}\u0000${scope.thread.providerSessionId}\u0000${scope.thread.threadId}`,
    app: resolved,
    agent: agentName(scope),
    ask: ({ message, state, always }) =>
      McpClientInput.askApproval({ key: "computer-use", state, message, always }),
  });
  if (verdict === "asked") {
    // Never read: McpHttpServer answers this call with the question instead.
    return yield* new ComputerUseError({
      operation,
      reason: "failed",
      app: resolved.name,
      detail: "Waiting for the user's approval.",
    });
  }
  return { scope, computerUse, app: resolved };
});

type Approved = Effect.Success<ReturnType<typeof approvedApp>>;

/** An app that is not running starts hidden and without focus, so the user's screen stays theirs. */
const runningPid = Effect.fn("ComputerToolkit.runningPid")(function* (
  operation: ComputerUseOperation,
  approved: Approved,
) {
  if (approved.app.pid !== null) return approved.app.pid;
  const opened = yield* approved.computerUse.request<ComputerApp>({
    operation,
    op: "open",
    app: approved.app.name,
    params: {
      app: approved.app.path ?? approved.app.bundleId ?? approved.app.name,
      hidden: true,
      waitForWindow: true,
    },
    timeout: OPEN_TIMEOUT,
  });
  if (opened.pid === null) {
    return yield* new ComputerUseError({ operation, reason: "app_not_running", app: opened.name });
  }
  return opened.pid;
});

/** One baseline per agent thread and app; another window or a relaunch starts it over. */
const readTree = (
  approved: Approved,
  pid: number,
  snapshot: HelperSnapshot,
  full: boolean | undefined,
) =>
  snapshot.tree === undefined
    ? Effect.succeed({})
    : approved.computerUse.readTree({
        reader: `${approved.scope.environmentId}\u0000${approved.scope.thread.providerSessionId}\u0000${approved.scope.thread.threadId}\u0000computer`,
        target: computerUseAppKey(approved.app),
        document: `${pid}\u0000${snapshot.window.ref ?? snapshot.window.title}`,
        tree: snapshot.tree,
        truncated: snapshot.truncated,
        full,
      });

/** Room for every held key or click on top of the helper's own reads and the settle wait. */
const actTimeout = (
  actions: ReadonlyArray<{
    readonly duration?: number | undefined;
    readonly clickCount?: number | undefined;
  }>,
) =>
  Duration.seconds(
    SNAPSHOT_TIMEOUT_SECONDS +
      actions.reduce(
        (total, action) => total + (action.duration ?? 0) * (action.clickCount ?? 1),
        0,
      ),
  );

const handlers = {
  computer_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { computerUse } = yield* session;
      if (!computerUse.supported) {
        return yield* new ComputerUseError({ operation: "status", reason: "unsupported" });
      }
      return yield* computerUse.status;
    }),
  ),
  computer_snapshot: McpToolAccess.readsAsCaller(({ app, window, mode, full }) =>
    Effect.gen(function* () {
      const approved = yield* approvedApp("snapshot", app);
      const pid = yield* runningPid("snapshot", approved);
      const snapshot = yield* approved.computerUse.request<HelperSnapshot>({
        operation: "snapshot",
        op: "snapshot",
        app: approved.app.name,
        params: {
          pid,
          ...(window === undefined ? {} : { window }),
          tree: mode !== "screenshot",
          includeImage: mode === "screenshot" || mode === "both",
        },
        timeout: Duration.seconds(SNAPSHOT_TIMEOUT_SECONDS),
      });
      const view = yield* readTree(approved, pid, snapshot, full);
      return {
        app: approved.app.name,
        bundleId: approved.app.bundleId,
        window: snapshot.window.title,
        windows: snapshot.windows,
        ...view,
        ...(snapshot.screenshot === undefined ? {} : { screenshot: snapshot.screenshot }),
        ...(snapshot.screenshotError === undefined
          ? {}
          : { screenshotError: snapshot.screenshotError }),
      } satisfies ComputerSnapshot;
    }),
  ),
  computer_act: McpToolAccess.actsAsCaller((input) =>
    decodeActInput(input).pipe(
      Effect.mapError(
        (cause) => new OrchestratorMcpFailure({ code: "invalid_request", message: cause.message }),
      ),
      Effect.flatMap(({ app, window, actions, snapshot }) =>
        Effect.gen(function* () {
          const approved = yield* approvedApp("act", app);
          const pid = yield* runningPid("act", approved);
          const after = yield* approved.computerUse.request<HelperSnapshot | null>({
            operation: "act",
            op: "act",
            app: approved.app.name,
            params: {
              pid,
              actions,
              snapshot: snapshot !== false,
              ...(window === undefined ? {} : { window }),
            },
            timeout: actTimeout(actions),
          });
          if (after === null || snapshot === false) return { app: approved.app.name };
          const view = yield* readTree(approved, pid, after, false);
          return { app: approved.app.name, window: after.window.title, ...view };
        }),
      ),
    ),
  ),
  computer_open_app: McpToolAccess.actsAsCaller(({ app }) =>
    Effect.gen(function* () {
      const approved = yield* approvedApp("open_app", app);
      const opened = yield* approved.computerUse.request<ComputerApp>({
        operation: "open_app",
        op: "open",
        app: approved.app.name,
        params: { app: approved.app.path ?? approved.app.bundleId ?? approved.app.name },
        timeout: OPEN_TIMEOUT,
      });
      return {
        name: opened.name,
        bundleId: opened.bundleId,
        pid: opened.pid,
        active: opened.active,
        hidden: opened.hidden,
      } satisfies ComputerApp;
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ComputerToolkit.tools>;

const { computer_snapshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(ComputerStandardToolkit, standardHandlers);

export const layerSnapshot = McpToolAccess.toLayer(ComputerSnapshotToolkit, { computer_snapshot });
