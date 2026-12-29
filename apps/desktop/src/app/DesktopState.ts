import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { DatabaseMigrationProgress } from "@t3tools/contracts/server";

import type { BackendStartupFailure } from "../backend/DesktopBackendManager.ts";

/** Startup health of the primary local backend, read by the startup recovery window. */
export type PrimaryBackendStartup =
  | { readonly _tag: "Starting" }
  | { readonly _tag: "Ready" }
  | ({ readonly _tag: "Failing" } & BackendStartupFailure);

/** Agents on the backends this app runs, which quitting would stop. */
export interface AgentWork {
  readonly working: number;
  /** Threads waiting on a person, which alone does not keep the app open. */
  readonly needsInput: number;
  /** A backend was never up yet. Threads it resumes may still start to work. */
  readonly starting: boolean;
  /** A backend did not answer or restarts, so its agents may be working. */
  readonly unknown: boolean;
}

export const NO_AGENT_WORK: AgentWork = {
  working: 0,
  needsInput: 0,
  starting: false,
  unknown: false,
};

/** Whether quitting now could cut off an agent, so the app must ask first. */
export const agentsMayWork = ({ working, unknown }: AgentWork) => working > 0 || unknown;

export class DesktopState extends Context.Service<
  DesktopState,
  {
    readonly backendReady: Ref.Ref<boolean>;
    readonly quitting: Ref.Ref<boolean>;
    // A plain quit destroyed every window and waits on shutdown; no restart or install owns the exit.
    readonly quitClosedWindows: Ref.Ref<boolean>;
    // From the lookup before the quit dialog until the app is back to normal, so also while agents
    // finish in the background. Another quit request in that time stops them.
    readonly quitPending: Ref.Ref<boolean>;
    // Set by DesktopLifecycle, so that every way to open the app also ends finishing in the background
    // and cancels a quit dialog that the app would cover.
    readonly leaveBackground: Ref.Ref<Effect.Effect<void>>;
    // Set by DesktopBackendPool, which is built after the window that also reads it.
    readonly agentWork: Ref.Ref<Effect.Effect<AgentWork>>;
    // Set by DesktopUpdates.configure, which runs before the first backend start.
    readonly canInstallUpdates: Ref.Ref<boolean>;
    /** True only while keepRunningInTray is on and a tray icon exists. */
    readonly closeToTray: Ref.Ref<boolean>;
    /** Set by DesktopTray, which depends on the window that runs this before it hides on Linux. */
    readonly restoreTrayIcon: Ref.Ref<Effect.Effect<void>>;
    readonly primaryBackendStartup: SubscriptionRef.SubscriptionRef<PrimaryBackendStartup>;
    readonly databaseMigrationProgress: Ref.Ref<DatabaseMigrationProgress | null>;
  }
>()("@t3tools/desktop/app/DesktopState") {}

const make = Effect.all({
  backendReady: Ref.make(false),
  quitting: Ref.make(false),
  quitClosedWindows: Ref.make(false),
  quitPending: Ref.make(false),
  leaveBackground: Ref.make<Effect.Effect<void>>(Effect.void),
  agentWork: Ref.make(Effect.succeed(NO_AGENT_WORK)),
  canInstallUpdates: Ref.make(false),
  closeToTray: Ref.make(false),
  restoreTrayIcon: Ref.make<Effect.Effect<void>>(Effect.void),
  primaryBackendStartup: SubscriptionRef.make<PrimaryBackendStartup>({ _tag: "Starting" }),
  databaseMigrationProgress: Ref.make<DatabaseMigrationProgress | null>(null),
});

export const layer = Layer.effect(DesktopState, make);
