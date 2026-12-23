import * as Schema from "effect/Schema";

import { NonNegativeInt, PortSchema, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

// A supervisor must not restart a server refused by the state-directory owner.
export const SERVER_EXIT_CODE_STATE_DIR_OWNED = 78;
// A server the managed policy refused, so the desktop app blames the policy rather than the release.
export const SERVER_EXIT_CODE_MANAGED_POLICY = 77;
// The bundled server rejected the database's migration history. Retrying the same build cannot help.
export const SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE = 76;

export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  // Omit in WSL to use the Linux home instead of the mapped Windows directory.
  t3Home: Schema.optional(Schema.String),
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  // Derives rotating tokens instead of trusting desktopBootstrapToken indefinitely; see @t3tools/shared/desktopBootstrapToken.
  desktopBootstrapSecret: Schema.optionalKey(Schema.String),
  // Fresh per launch. A backend without a control channel proves it holds this before it counts as ready; see @t3tools/shared/desktopReadinessProof.
  desktopReadinessSecret: Schema.optionalKey(Schema.String),
  // Absent means the backend must hydrate PATH, as WSL and older desktops require.
  shellEnvironmentPrepared: Schema.optionalKey(Schema.Boolean),
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: PortSchema,
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  otlpLogsUrl: Schema.optional(Schema.String),
  desktopTelemetryFd: Schema.optionalKey(PositiveInt),
  desktopTelemetryControlFd: Schema.optionalKey(PositiveInt),
  // Whether the spawning desktop app can install updates when the server requests one.
  desktopAppUpdate: Schema.optionalKey(Schema.Boolean),
  desktopBrowserFd: Schema.optionalKey(PositiveInt),
  desktopBrowserControlFd: Schema.optionalKey(PositiveInt),
  resourceMonitorPath: Schema.optionalKey(TrimmedNonEmptyString),
});

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;

/**
 * Where the desktop app asks a backend it started what a quit would cut off. It is HTTP because WSL
 * backends have no control channel. The bearer is the current desktop bootstrap token.
 */
export const DESKTOP_AGENT_WORK_PATH = "/.well-known/t3/desktop-agent-work";

export const DesktopAgentWork = Schema.Struct({
  /** Agents with work that goes on without a person. */
  working: NonNegativeInt,
  /** Threads that wait on a person. Read only once nothing works. */
  needsInput: NonNegativeInt,
});
export type DesktopAgentWork = typeof DesktopAgentWork.Type;

/** Written to `<t3Home>/runtime` before update shutdown so the backend retains its managed tunnel. */
export const DESKTOP_UPDATE_RESTART_MARKER_FILE = "desktop-update-restart";

export const DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE = "desktop-update-in-progress";
export const DESKTOP_UPDATE_IN_PROGRESS_TTL_MS = 60_000;
