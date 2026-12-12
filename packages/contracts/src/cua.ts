import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CuaApplication = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  bundleId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  launchPath: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  pid: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  running: Schema.optionalKey(Schema.Boolean),
  windowCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type CuaApplication = typeof CuaApplication.Type;

export class CuaApplicationsError extends Schema.TaggedError<CuaApplicationsError>()(
  "CuaApplicationsError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not list applications on this computer.";
  }
}

/** Native host descriptor, confined to the desktop/server control pipe. */
export const CuaDriverMcpConfiguration = Schema.Struct({
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  environment: Schema.Array(Schema.Struct({ name: TrimmedNonEmptyString, value: Schema.String })),
  /** The daemon's socket, so the server attaches its own SDK client privately. */
  socketPath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CuaDriverMcpConfiguration = typeof CuaDriverMcpConfiguration.Type;

export const DesktopCuaDriverRequest = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("cuaDriverRequest"),
  requestId: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type DesktopCuaDriverRequest = typeof DesktopCuaDriverRequest.Type;

export const DesktopCuaDriverReport = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("cuaDriverReport"),
    requestId: TrimmedNonEmptyString,
    status: Schema.Literal("ready"),
    mcp: CuaDriverMcpConfiguration,
  }),
  Schema.Struct({
    version: Schema.Literal(1),
    type: Schema.Literal("cuaDriverReport"),
    requestId: TrimmedNonEmptyString,
    status: Schema.Literals(["stopped", "unavailable"]),
    message: Schema.optionalKey(Schema.String),
  }),
]);
export type DesktopCuaDriverReport = typeof DesktopCuaDriverReport.Type;

export const CuaInstallState = Schema.Literals([
  "not-installed",
  "downloading",
  "extracting",
  "installed",
  "bundled",
  "unsupported",
  "error",
]);
export type CuaInstallState = typeof CuaInstallState.Type;

export const CuaInstallStatus = Schema.Struct({
  state: CuaInstallState,
  version: Schema.optionalKey(Schema.String),
  downloadedBytes: Schema.optionalKey(Schema.Number),
  totalBytes: Schema.optionalKey(Schema.Number),
  detail: Schema.optionalKey(Schema.String),
});
export type CuaInstallStatus = typeof CuaInstallStatus.Type;

/** Driver readiness is independent of the enableCua setting. */
export const CuaHostStatus = Schema.Struct({
  platform: Schema.Literals(["darwin", "linux", "win32", "other"]),
  running: Schema.Boolean,
  install: Schema.optionalKey(CuaInstallStatus),
  /** Why the last start failed, until a later start succeeds. */
  failure: Schema.optionalKey(Schema.String),
});
export type CuaHostStatus = typeof CuaHostStatus.Type;
