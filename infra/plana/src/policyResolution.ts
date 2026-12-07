import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  ManagedPolicyDocument,
  PLANA_DEFAULT_CLIENT_SETTINGS,
  PLANA_DEFAULT_HIDDEN_SURFACES,
  applyManagedClientSettings,
  effectiveHiddenSurfaces,
  resolveUiShell,
  validateManagedClientSettings,
  validateManagedServerSettings,
  type ClientSettings,
  type ClientSettingsPatch,
  type ManagedPolicySetting,
  type UiShell,
  type UiSurface,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

export class PolicyValidationError extends Schema.TaggedError<PolicyValidationError>()(
  "PolicyValidationError",
  {
    message: Schema.String,
  },
) {}

const decodePolicyStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);

export { PLANA_DEFAULT_CLIENT_SETTINGS, PLANA_DEFAULT_HIDDEN_SURFACES };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Strictly validate an org `ManagedPolicyDocument` using the exact shared contracts validators. */
export const validateOrgPolicyDocument = Effect.fn("PolicyResolution.validateOrgPolicyDocument")(
  function* (raw: unknown) {
    const decoded = decodePolicyStrictExit(raw);
    if (Exit.isFailure(decoded)) {
      const err = Cause.squash(decoded.cause);
      const detail = Schema.isSchemaError(err)
        ? err.message.replace(/\s*\n\s*/g, " ")
        : String(err);
      return yield* new PolicyValidationError({
        message: `Invalid ManagedPolicyDocument: ${detail}`,
      });
    }
    const document = decoded.value;
    const serverValidation = validateManagedServerSettings(
      document.settings ?? {},
      document.limits?.maxRuntimeMode,
    );
    if (serverValidation._tag === "Invalid") {
      return yield* new PolicyValidationError({ message: serverValidation.reason });
    }
    const clientValidation = validateManagedClientSettings(document.clientSettings ?? {});
    if (clientValidation._tag === "Invalid") {
      return yield* new PolicyValidationError({ message: clientValidation.reason });
    }
    return document;
  },
);

/** Validate a user's synced `ClientSettingsPatch` so unknown/wrong-type fields are rejected. */
export const validateUserClientSettingsPatch = Effect.fn(
  "PolicyResolution.validateUserClientSettingsPatch",
)(function* (raw: unknown) {
  if (!isRecord(raw)) {
    return yield* new PolicyValidationError({
      message: "User settings payload must be a JSON object.",
    });
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(ClientSettingsSchema.fields, key)) {
      return yield* new PolicyValidationError({
        message: `Unknown user client setting "${key}".`,
      });
    }
  }
  const merged = { ...encodeClientSettings(DEFAULT_CLIENT_SETTINGS), ...raw };
  const decoded = decodeClientSettingsExit(merged);
  if (Exit.isFailure(decoded)) {
    return yield* new PolicyValidationError({
      message: "One or more user client settings have an invalid value.",
    });
  }
  const values: Record<string, unknown> = decoded.value;
  return Object.fromEntries(
    Object.keys(raw).map((key) => [key, values[key]]),
  ) as ClientSettingsPatch;
});

export type SettingOrigin = "builtin" | "plana_default" | "org_default" | "user" | "org_locked";

export interface ResolvedField {
  readonly value: unknown;
  readonly origin: SettingOrigin;
  readonly locked: boolean;
}

export interface EffectiveUserConfig {
  readonly orgId: string;
  readonly userId: string;
  readonly shell: UiShell;
  readonly hiddenSurfaces: ReadonlyArray<UiSurface>;
  readonly settingsSectionAllowlist: ReadonlyArray<string> | null;
  readonly clientSettings: ClientSettings;
  readonly origins: Readonly<Record<string, ResolvedField>>;
  readonly policyVersion: number | null;
}

/** Resolve the 5-layer cascade (builtin -> Plana -> org defaults -> user -> org locks) with field origins. */
export function resolveEffectiveUserConfig(input: {
  readonly orgId: string;
  readonly userId: string;
  readonly orgPolicy: ManagedPolicyDocument | null;
  readonly policyVersion: number | null;
  readonly userSettings: ClientSettingsPatch | null;
}): EffectiveUserConfig {
  const ui = input.orgPolicy?.ui;
  const shell = resolveUiShell(ui);
  const hiddenSurfaces: ReadonlyArray<UiSurface> = effectiveHiddenSurfaces(ui);

  const userEntries = input.userSettings ?? {};
  const persistedKeys = new Set(Object.keys(userEntries));
  const persisted: ClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    ...userEntries,
  };
  const resolved = applyManagedClientSettings({
    persisted,
    persistedKeys,
    policy: input.orgPolicy?.clientSettings
      ? { clientSettings: input.orgPolicy.clientSettings }
      : undefined,
    shell,
  });

  const encodedResolved = encodeClientSettings(resolved) as Record<string, unknown>;
  const orgEntries: Readonly<Record<string, ManagedPolicySetting>> =
    input.orgPolicy?.clientSettings ?? {};
  const origins: Record<string, ResolvedField> = {};

  for (const [key, value] of Object.entries(encodedResolved)) {
    const matchingOrgEntries = Object.entries(orgEntries).filter(
      ([path]) => path === key || path.startsWith(`${key}.`),
    );
    const hasLockedOrgEntry = matchingOrgEntries.some(([, entry]) => entry.locked);
    const hasOrgEntry = matchingOrgEntries.length > 0;
    const hasUser = Object.hasOwn(userEntries, key);
    const hasPlanaDefault = shell === "plana" && Object.hasOwn(PLANA_DEFAULT_CLIENT_SETTINGS, key);
    let origin: SettingOrigin = "builtin";
    let locked = false;
    if (hasLockedOrgEntry) {
      origin = "org_locked";
      locked = true;
    } else if (hasUser) {
      origin = "user";
    } else if (hasOrgEntry) {
      origin = "org_default";
    } else if (hasPlanaDefault) {
      origin = "plana_default";
    }
    origins[key] = { value, origin, locked };
  }

  return {
    orgId: input.orgId,
    userId: input.userId,
    shell,
    hiddenSurfaces,
    settingsSectionAllowlist: ui?.settingsSections ? [...ui.settingsSections] : null,
    clientSettings: resolved,
    origins,
    policyVersion: input.policyVersion,
  };
}
