import * as Schema from "effect/Schema";

export const BootServiceStartTrigger = Schema.Literals(["boot", "login"]);

export const BootServiceUnavailableReason = Schema.Literals([
  "desktop-app-hosted",
  "dev-server",
  "unsupported-platform",
  "no-service-manager",
]);

export const BootServiceFailureReason = Schema.Literals([
  "user-manager-unavailable",
  "linger-unavailable",
  "runtime-download-failed",
  "other-home-installed",
  "update-pending",
  "another-server-running",
  "command-failed",
]);

export const BootServiceStatus = Schema.Union([
  Schema.TaggedStruct("unavailable", { reason: BootServiceUnavailableReason }),
  Schema.TaggedStruct("off", {
    startsAt: BootServiceStartTrigger,
    turnOnRestartsServer: Schema.Boolean,
  }),
  Schema.TaggedStruct("installing", { startsAt: BootServiceStartTrigger }),
  Schema.TaggedStruct("on", { startsAt: BootServiceStartTrigger, version: Schema.String }),
  Schema.TaggedStruct("needs-lingering", {
    startsAt: Schema.Literal("boot"),
    lingerCommand: Schema.String,
  }),
  Schema.TaggedStruct("failed", {
    startsAt: BootServiceStartTrigger,
    reason: BootServiceFailureReason,
    detail: Schema.NullOr(Schema.String),
    turnOnRestartsServer: Schema.Boolean,
  }),
]);
export type BootServiceStatus = typeof BootServiceStatus.Type;

export const BootServiceSetEnabledInput = Schema.Struct({ enabled: Schema.Boolean });

export class BootServiceControlError extends Schema.TaggedError<BootServiceControlError>()(
  "BootServiceControlError",
  {
    reason: Schema.Union([BootServiceUnavailableReason, Schema.Literal("busy")]),
    message: Schema.String,
  },
) {}

/** Linux needs lingering even when the service is installed and enabled. */
export function bootServiceStartsUnattended(status: BootServiceStatus): boolean {
  return status._tag === "on";
}
