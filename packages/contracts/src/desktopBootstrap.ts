import * as Schema from "effect/Schema";

import { PortSchema, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

// A supervisor must not restart a server refused by the state-directory owner.
export const SERVER_EXIT_CODE_STATE_DIR_OWNED = 78;
// A server the managed policy refused, so the desktop app blames the policy rather than the release.
export const SERVER_EXIT_CODE_MANAGED_POLICY = 77;
// The bundled server rejected the database's migration history. Retrying the same build cannot help.
export const SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE = 76;

export const LocalProviderInstallPointer = Schema.Struct({
  format: Schema.Literal(1),
  lockSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  environment: Schema.Struct({ T3CODE_PROVIDER_PLUGINS: Schema.String }),
});
export type LocalProviderInstallPointer = typeof LocalProviderInstallPointer.Type;

export const ProviderInstallPointer = Schema.Union([
  LocalProviderInstallPointer,
  Schema.Struct({
    format: Schema.Literal(2),
    local: Schema.optionalKey(LocalProviderInstallPointer),
    remotes: Schema.Array(
      Schema.Struct({ source: Schema.String, enabled: Schema.Boolean, release: Schema.Unknown }),
    ).check(Schema.isMaxLength(128)),
  }),
]);
export type ProviderInstallPointer = typeof ProviderInstallPointer.Type;

export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  // Omit in WSL to use the Linux home instead of the mapped Windows directory.
  t3Home: Schema.optional(Schema.String),
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  providerActivation: Schema.optionalKey(
    Schema.Union([Schema.Literal("none"), ProviderInstallPointer]),
  ),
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

/** Written to `<t3Home>/runtime` before update shutdown so the backend retains its managed tunnel. */
export const DESKTOP_UPDATE_RESTART_MARKER_FILE = "desktop-update-restart";

export const DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE = "desktop-update-in-progress";
export const DESKTOP_UPDATE_IN_PROGRESS_TTL_MS = 60_000;
