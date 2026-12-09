import {
  type ComputerApp,
  type ComputerStatus,
  ComputerUseError,
  type ComputerUseOperation,
  type ComputerUseSetupStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { makeTreeBaselines, type TreeBaselines } from "../mcp/TreeBaselines.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AgentControl } from "../agentControl/AgentControl.ts";
import * as ComputerUseHelper from "./ComputerUseHelper.ts";
import { computerUseAppKey, computerUseVerdict } from "./computerUsePolicy.ts";

export interface ComputerResolvedApp extends ComputerApp {
  readonly path: string | null;
}

/** How the person answered "Allow <agent> to control <app>?". */
export type ComputerUseApproval =
  | "accepted"
  | "acceptedAlways"
  | "declined"
  | "unconfirmed"
  | "asked"
  | "unavailable";

export interface ComputerUseAuthorizeInput {
  readonly operation: ComputerUseOperation;
  /** One agent session: what "allow" without "always" lasts for. */
  readonly session: string;
  readonly app: ComputerResolvedApp;
  readonly ask: (prompt: {
    readonly message: string;
    readonly state: string;
    readonly always: string | undefined;
  }) => Effect.Effect<ComputerUseApproval>;
  readonly agent: string;
}

export class ComputerUse extends Context.Service<
  ComputerUse,
  {
    readonly supported: boolean;
    readonly setupStatus: Effect.Effect<ComputerUseSetupStatus>;
    readonly status: Effect.Effect<ComputerStatus, ComputerUseError>;
    readonly resolve: (
      operation: ComputerUseOperation,
      app: string,
    ) => Effect.Effect<ComputerResolvedApp, ComputerUseError>;
    /**
     * Refuses denied apps, then lets through apps the user always allows or allowed for this
     * session, and asks about the rest. "asked" means the question is this call's answer.
     */
    readonly authorize: (
      input: ComputerUseAuthorizeInput,
    ) => Effect.Effect<"granted" | "asked", ComputerUseError>;
    readonly request: ComputerUseHelper.ComputerUseHelper["Service"]["request"];
    /** Shows a read against the tree that agent thread last read of that app, then keeps it. */
    readonly readTree: TreeBaselines["read"];
    /** Cancels what agents are doing, in apps and in Chrome, and forgets every session's approvals. */
    readonly stop: Effect.Effect<void>;
  }
>()("t3/computerUse/ComputerUse") {}

// The desktop app runs this server as its own child, so its parent is the T3 Code window process.
const launcherPids: ReadonlySet<number> = new Set(process.ppid > 1 ? [process.ppid] : []);

const UNSUPPORTED: ComputerUseSetupStatus = {
  supported: false,
  accessibility: false,
  screenRecording: false,
  apps: [],
};

export const make = Effect.gen(function* () {
  const helper = yield* ComputerUseHelper.ComputerUseHelper;
  const settings = yield* ServerSettingsService;
  const agentControl = yield* AgentControl;
  const settingsWrites = yield* Semaphore.make(1);

  const status = helper
    .request<ComputerStatus & { readonly pointer?: unknown }>({ operation: "status", op: "status" })
    .pipe(Effect.map(({ pointer: _pointer, ...status }) => status));

  const readSettings = settings.getSettings.pipe(
    Effect.mapError(
      () =>
        new ComputerUseError({
          operation: "status",
          reason: "failed",
          detail: "Could not read computer use settings.",
        }),
    ),
  );

  const setupStatus = Effect.gen(function* () {
    if (!helper.supported) return UNSUPPORTED;
    const current = yield* status;
    const policy = yield* readSettings;
    return {
      supported: true,
      accessibility: current.accessibility,
      screenRecording: current.screenRecording,
      apps: current.apps.flatMap((app) =>
        app.bundleId === null || computerUseVerdict(app, policy, launcherPids) === "denied"
          ? []
          : [{ bundleId: app.bundleId, name: app.name }],
      ),
    } satisfies ComputerUseSetupStatus;
  }).pipe(Effect.orElseSucceed(() => ({ ...UNSUPPORTED, supported: helper.supported })));

  const resolve = (operation: ComputerUseOperation, app: string) =>
    helper.request<ComputerResolvedApp>({ operation, op: "resolve", params: { app }, app });

  const allowAlways = (app: ComputerResolvedApp) =>
    settingsWrites.withPermits(1)(
      Effect.gen(function* () {
        if (app.bundleId === null) return;
        const bundleId = app.bundleId;
        const current = yield* settings.getSettings;
        if (current.computerUseAllowedApps.some((allowed) => allowed.bundleId === bundleId)) return;
        yield* settings.updateSettings({
          computerUseAllowedApps: [...current.computerUseAllowedApps, { bundleId, name: app.name }],
        });
      }),
    );

  const authorize = Effect.fn("ComputerUse.authorize")(function* (
    input: ComputerUseAuthorizeInput,
  ) {
    const { operation, app } = input;
    const fail = (reason: ComputerUseError["reason"]) =>
      new ComputerUseError({ operation, reason, app: app.name });
    const policy = yield* readSettings;
    const verdict = computerUseVerdict(app, policy, launcherPids);
    if (verdict === "denied") return yield* fail("app_denied");
    if (verdict === "terminal") return yield* fail("terminal_not_allowed");
    if (verdict === "allowed") return "granted" as const;
    const key = computerUseAppKey(app);
    if (yield* agentControl.isGranted(input.session, key)) return "granted" as const;

    const answer = yield* input.ask({
      message: `Allow ${input.agent} to control ${app.name}?`,
      state: `computer-use:${key}`,
      always: app.bundleId === null ? undefined : `Always allow ${app.name}`,
    });
    switch (answer) {
      case "acceptedAlways":
        yield* allowAlways(app).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not save an always-allowed computer use app", { cause }),
          ),
        );
        yield* agentControl.grant(input.session, key, app.name);
        return "granted" as const;
      case "accepted":
        yield* agentControl.grant(input.session, key, app.name);
        return "granted" as const;
      case "asked":
        return "asked" as const;
      case "declined":
        return yield* fail("declined");
      case "unconfirmed":
        return yield* fail("approval_unconfirmed");
      case "unavailable":
        return yield* fail("approval_unavailable");
    }
  });

  // Status and name lookups touch no app, so only requests that drive or read one are shown.
  const request: ComputerUseHelper.ComputerUseHelper["Service"]["request"] = (input) =>
    input.op === "status" || input.op === "resolve"
      ? helper.request(input)
      : agentControl.track(
          { kind: "computer", name: input.app ?? "an app" },
          helper.request(input),
          new ComputerUseError({
            operation: input.operation,
            reason: "stopped",
            ...(input.app === undefined ? {} : { app: input.app }),
          }),
        );

  // A stop from anywhere (the menu bar, the shortcut, Settings) also ends the helper's work.
  yield* agentControl.stopped.pipe(
    Stream.runForEach(() => helper.stop),
    Effect.forkScoped,
  );

  const stop = Effect.gen(function* () {
    yield* agentControl.stop;
    yield* helper.stop;
  }).pipe(Effect.withSpan("ComputerUse.stop"));

  return ComputerUse.of({
    supported: helper.supported,
    setupStatus,
    status,
    resolve,
    authorize,
    request,
    readTree: makeTreeBaselines().read,
    stop,
  });
});

export const layer = Layer.effect(ComputerUse, make);
