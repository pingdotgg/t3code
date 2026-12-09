import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { AuthGrantScope } from "./auth.ts";
import { CliArgsString, isNonBlank, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceEnvironmentVariableName } from "./providerInstance.ts";
import { isRuntimeModeAbove, RuntimeMode } from "./providerPolicy.ts";

/**
 * One server setting an administrator manages, keyed in the policy by its dot path in the
 * encoded `ServerSettings` (for example `storageCleanup.logsAfterDays`). `locked: false`
 * replaces the built-in default; `locked: true` also stops users and agents from changing it.
 */
export const ManagedPolicySetting = Schema.Struct({
  value: Schema.Unknown,
  locked: Schema.Boolean,
});
export type ManagedPolicySetting = typeof ManagedPolicySetting.Type;

/**
 * Fields an administrator pins on every instance of one driver, merged over the user's instance
 * when settings are read. `binaryPath` and `launchArgs` land in the driver's `config`, so a driver
 * without that config field rejects the policy. `locked: false` fills only what the user left empty.
 */
export const ManagedProviderInstance = Schema.Struct({
  locked: Schema.Boolean,
  environment: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ name: ProviderInstanceEnvironmentVariableName, value: Schema.String }),
    ),
  ),
  binaryPath: Schema.optionalKey(TrimmedNonEmptyString),
  launchArgs: Schema.optionalKey(CliArgsString.check(isNonBlank)),
});
export type ManagedProviderInstance = typeof ManagedProviderInstance.Type;

export const ManagedProviderLimits = Schema.Struct({
  /** Only these drivers run; instances of any other driver show as unavailable. */
  allowedDrivers: Schema.optionalKey(Schema.NonEmptyArray(ProviderDriverKind)),
  instances: Schema.optionalKey(Schema.Record(ProviderDriverKind, ManagedProviderInstance)),
});
export type ManagedProviderLimits = typeof ManagedProviderLimits.Type;

/**
 * How T3 Code updates itself. `auto` is the default: it checks, and installs only when a user
 * asks. `off` never checks, for machines that get T3 Code through MDM.
 */
export const ManagedUpdatesMode = Schema.Literals(["auto", "off"]);
export type ManagedUpdatesMode = typeof ManagedUpdatesMode.Type;

const HttpsUrl = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) => /^https:\/\/[^\s/]+/i.test(value.trim()), {
    expected: "an https URL",
  }),
);

export const ManagedUpdatesPolicy = Schema.Struct({
  mode: ManagedUpdatesMode,
  /** A generic electron-updater feed the desktop app updates from instead of GitHub. */
  feedUrl: Schema.optionalKey(HttpsUrl),
  /** `false` makes the nightly channel unavailable. */
  allowNightly: Schema.optionalKey(Schema.Boolean),
});
export type ManagedUpdatesPolicy = typeof ManagedUpdatesPolicy.Type;

/**
 * `optional` offers proxy sign-in beside pairing and T3 Connect. `required` accepts only
 * proxy-issued sessions on every network route of a headless host.
 */
export const ManagedProxySignInMode = Schema.Literals(["optional", "required"]);
export type ManagedProxySignInMode = typeof ManagedProxySignInMode.Type;

// `URL.origin` drops user info, a default port, and a path, so only the canonical form round-trips.
const HttpsOrigin = Schema.String.check(
  Schema.makeFilter(
    (value: string) => {
      try {
        const url = new URL(value);
        return url.protocol === "https:" && url.origin === value;
      } catch {
        return false;
      }
    },
    { expected: "a canonical https origin such as https://box.example.com" },
  ),
);

// Identity values are compared byte for byte, so padding is refused instead of trimmed away.
const ExactString = Schema.String.check(
  Schema.makeFilter((value: string) => value.length > 0 && value === value.trim(), {
    expected: "a non-empty string without surrounding whitespace",
  }),
);

/**
 * The gateway whose signed assertion the server verifies. Each kind fixes its header, algorithm,
 * and key endpoint; no key, secret, or key URL is configured here.
 */
export const ManagedProxySignInProvider = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("aws-alb"),
    // The partition and region in it locate the load balancer's public keys. Only the
    // partitions AWS documents a key endpoint for are accepted.
    albArn: ExactString.check(
      Schema.isPattern(
        /^arn:(aws|aws-us-gov):elasticloadbalancing:[a-z0-9-]+:\d{12}:loadbalancer\/app\/\S+$/,
        { expected: "an Application Load Balancer ARN in the aws or aws-us-gov partition" },
      ),
    ),
    /** The identity provider the load balancer signs in with, such as a Cognito user pool. */
    issuer: HttpsUrl,
    clientId: ExactString,
  }),
  Schema.Struct({
    kind: Schema.Literal("cloudflare-access"),
    /** `<team>.cloudflareaccess.com`, which is also where its signing keys are read. */
    teamDomain: ExactString.check(
      Schema.isPattern(/^[a-z0-9-]+\.cloudflareaccess\.com$/, {
        expected: "a team domain such as example.cloudflareaccess.com",
      }),
    ),
    /** The Access application's AUD tag. */
    audience: ExactString,
  }),
  Schema.Struct({
    kind: Schema.Literal("google-iap"),
    /** The full resource audience, `/projects/<number>/...`. */
    audience: ExactString,
  }),
]);
export type ManagedProxySignInProvider = typeof ManagedProxySignInProvider.Type;

/** `standard` is what a paired device gets; a list grants exactly those scopes. */
export const ManagedProxySignInGrant = Schema.Union([
  Schema.Literal("standard"),
  Schema.NonEmptyArray(AuthGrantScope),
]);
export type ManagedProxySignInGrant = typeof ManagedProxySignInGrant.Type;

/** One person who may sign in, named by the provider's subject. Never an email or a display name. */
export const ManagedProxySignInAssignment = Schema.Struct({
  sub: ExactString,
  grant: ManagedProxySignInGrant,
});
export type ManagedProxySignInAssignment = typeof ManagedProxySignInAssignment.Type;

/** Trust in one identity gateway: who it signs in, and what each person may do on this machine. */
export const ManagedProxySignIn = Schema.Struct({
  mode: ManagedProxySignInMode,
  /** The address clients reach this machine at through the gateway. */
  publicOrigin: HttpsOrigin,
  provider: ManagedProxySignInProvider,
  assignments: Schema.NonEmptyArray(ManagedProxySignInAssignment).check(
    Schema.makeFilter(
      (assignments: ReadonlyArray<ManagedProxySignInAssignment>) =>
        new Set(assignments.map((assignment) => assignment.sub)).size === assignments.length,
      { expected: "assignments with unique subjects" },
    ),
  ),
});
export type ManagedProxySignIn = typeof ManagedProxySignIn.Type;

/** A kind of client the server may accept, mapped onto `ServerAuthPolicy`. */
export const ManagedPolicyClient = Schema.Literals(["desktop", "local-browser", "remote"]);
export type ManagedPolicyClient = typeof ManagedPolicyClient.Type;

/**
 * Restrictions that are not settings: users cannot opt out of them anywhere. For the boolean
 * capabilities, omitted means allowed and only `false` restricts.
 */
export const ManagedPolicyLimits = Schema.Struct({
  /** The broadest runtime mode any thread may be created in, switched to, or run turns in. */
  maxRuntimeMode: Schema.optionalKey(RuntimeMode),
  /** Clients the server accepts. Without `remote`, nothing off this machine can pair. */
  clients: Schema.optionalKey(Schema.NonEmptyArray(ManagedPolicyClient)),
  /** `false` turns T3 Connect off and unlinks this machine. */
  connect: Schema.optionalKey(Schema.Boolean),
  webhookTasks: Schema.optionalKey(Schema.Boolean),
  /** Can only turn product analytics off, never force it on. */
  telemetry: Schema.optionalKey(Schema.Boolean),
  browserCookieImport: Schema.optionalKey(Schema.Boolean),
  /** `false` turns the preview tunnel off: no client reaches this machine's loopback ports. */
  previewTunnel: Schema.optionalKey(Schema.Boolean),
  /** `false` turns a project's `worktreeLayout` commands off: none runs, approved or not. */
  worktreeLayoutCommands: Schema.optionalKey(Schema.Boolean),
  providers: Schema.optionalKey(ManagedProviderLimits),
  updates: Schema.optionalKey(ManagedUpdatesPolicy),
  /** Sign-in through the organization's identity gateway. Absent means no gateway is trusted. */
  proxySignIn: Schema.optionalKey(ManagedProxySignIn),
});
export type ManagedPolicyLimits = typeof ManagedPolicyLimits.Type;

/** The limits clients see: what the server enforces, which can be broader than the file says. */
export const ManagedPolicySummaryLimits = Schema.Struct({
  maxRuntimeMode: Schema.optionalKey(RuntimeMode),
  clients: Schema.optionalKey(Schema.NonEmptyArray(ManagedPolicyClient)),
  /** `false` also when `clients` leaves out `remote`, since Connect is remote access. */
  connect: Schema.optionalKey(Schema.Boolean),
  webhookTasks: Schema.optionalKey(Schema.Boolean),
  telemetry: Schema.optionalKey(Schema.Boolean),
  browserCookieImport: Schema.optionalKey(Schema.Boolean),
  previewTunnel: Schema.optionalKey(Schema.Boolean),
  worktreeLayoutCommands: Schema.optionalKey(Schema.Boolean),
  providers: Schema.optionalKey(
    Schema.Struct({
      /** Absent means every driver is allowed. */
      allowedDrivers: Schema.optionalKey(Schema.NonEmptyArray(ProviderDriverKind)),
      /**
       * Per driver, the instance fields users cannot change, as dot paths into the instance
       * envelope: `config.binaryPath`, `config.launchArgs`, `environment.<NAME>`. A bare
       * `environment` means every variable, as under `maxRuntimeMode`, where each driver's
       * launch configuration belongs to the administrator.
       */
      lockedInstanceFields: Schema.optionalKey(
        Schema.Record(ProviderDriverKind, Schema.Array(Schema.String)),
      ),
    }),
  ),
  /** No `feedUrl`: it can carry a token, and only the desktop app, which reads the file, uses it. */
  updates: Schema.optionalKey(ManagedUpdatesPolicy.mapFields(Struct.omit(["feedUrl"]))),
  /** Only the mode: the provider and who is assigned stay on the server. */
  proxySignIn: Schema.optionalKey(Schema.Struct({ mode: ManagedProxySignInMode })),
});
export type ManagedPolicySummaryLimits = typeof ManagedPolicySummaryLimits.Type;

/**
 * The machine-wide policy file an administrator deploys. Decoded with excess properties
 * rejected: a key this build does not know might be a restriction it cannot enforce, and
 * starting anyway would look managed without being managed.
 */
export const ManagedPolicyDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  /** Shown to users as "Managed by <organization>". */
  organization: TrimmedNonEmptyString,
  supportUrl: Schema.optionalKey(TrimmedNonEmptyString),
  settings: Schema.optionalKey(Schema.Record(Schema.String, ManagedPolicySetting)),
  limits: Schema.optionalKey(ManagedPolicyLimits),
});
export type ManagedPolicyDocument = typeof ManagedPolicyDocument.Type;

/** What clients learn about the policy: enough to explain a locked control, no values. */
export const ManagedPolicySummary = Schema.Struct({
  organization: TrimmedNonEmptyString,
  supportUrl: Schema.optionalKey(TrimmedNonEmptyString),
  /** Dot paths into `ServerSettings` that users cannot change. */
  lockedSettings: Schema.Array(Schema.String),
  /** What the server enforces; a missing key means no limit. */
  limits: Schema.optionalKey(ManagedPolicySummaryLimits),
});
export type ManagedPolicySummary = typeof ManagedPolicySummary.Type;

/** The message every surface shows when the policy stops an update. */
export function managedUpdatesMessage(organization: string): string {
  return `${organization} manages T3 Code updates.`;
}

/** The message when the policy allows only stable releases. */
export function managedNightlyDeniedMessage(organization: string): string {
  return `${managedUpdatesMessage(organization)} Only stable releases can be installed.`;
}

/** Whether `path` is locked itself, sits inside a locked setting, or contains one. */
export function isManagedSettingPath(
  summary: Pick<ManagedPolicySummary, "lockedSettings"> | undefined,
  path: string,
): boolean {
  if (summary === undefined) return false;
  return summary.lockedSettings.some(
    (locked) => locked === path || locked.startsWith(`${path}.`) || path.startsWith(`${locked}.`),
  );
}

/** The one shape users see when policy refuses something: "Example Corp's policy does not allow webhook tasks." */
export function managedPolicyDeniedMessage(organization: string, capability: string): string {
  return `${organization}'s policy does not allow ${capability}.`;
}

const RUNTIME_MODE_LABELS: Record<RuntimeMode, string> = {
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

/** "Example Corp limits threads to Auto-accept edits." */
export function managedRuntimeModeCeilingMessage(organization: string, ceiling: RuntimeMode) {
  return `${organization} limits threads to ${RUNTIME_MODE_LABELS[ceiling]}.`;
}

/** Why `mode` is unavailable on an environment with `summary`, or undefined when it is allowed. */
export function managedRuntimeModeDenial(
  summary: ManagedPolicySummary | undefined,
  mode: RuntimeMode,
): string | undefined {
  const ceiling = summary?.limits?.maxRuntimeMode;
  return summary !== undefined && ceiling !== undefined && isRuntimeModeAbove(mode, ceiling)
    ? managedRuntimeModeCeilingMessage(summary.organization, ceiling)
    : undefined;
}

/**
 * `mode` when the policy allows it, else the broadest of `modes` (narrowest first) that it does:
 * where a thread or task above the ceiling switches down to. Undefined when none is allowed.
 */
export function clampManagedRuntimeMode(
  summary: ManagedPolicySummary | undefined,
  mode: RuntimeMode,
  modes: ReadonlyArray<RuntimeMode> = RuntimeMode.literals,
): RuntimeMode | undefined {
  const ceiling = summary?.limits?.maxRuntimeMode;
  if (!isRuntimeModeAbove(mode, ceiling)) return mode;
  return modes.findLast((candidate) => !isRuntimeModeAbove(candidate, ceiling));
}

const CAPABILITY_LABELS = {
  remoteClients: "connecting from other devices",
  connect: "T3 Connect",
  webhookTasks: "webhook tasks",
  browserCookieImport: "importing browser cookies",
  previewTunnel: "opening this machine's local servers on other devices",
  worktreeLayoutCommands: "project worktree layout commands",
} as const;

/** Why a capability is unavailable on an environment with `summary`, or undefined when allowed. */
export function managedCapabilityDenial(
  summary: ManagedPolicySummary | undefined,
  capability: keyof typeof CAPABILITY_LABELS,
): string | undefined {
  const limits = summary?.limits;
  if (summary === undefined || limits === undefined) return undefined;
  const denied =
    capability === "remoteClients"
      ? limits.clients !== undefined && !limits.clients.includes("remote")
      : limits[capability] === false;
  return denied
    ? managedPolicyDeniedMessage(summary.organization, CAPABILITY_LABELS[capability])
    : undefined;
}

/** Whether the preview tunnel serves: the setting is on and no policy switches it off. */
export function allowsPreviewTunnel(config: {
  readonly settings: { readonly enablePreviewTunnel: boolean };
  readonly managedPolicy?: ManagedPolicySummary | undefined;
}): boolean {
  return (
    config.settings.enablePreviewTunnel && config.managedPolicy?.limits?.previewTunnel !== false
  );
}

/** Whether the policy lets `driver` run; clients name it with their own provider label. */
export function isManagedDriverAllowed(
  summary: ManagedPolicySummary | undefined,
  driver: ProviderDriverKind,
): boolean {
  const allowed = summary?.limits?.providers?.allowedDrivers;
  return allowed === undefined || allowed.includes(driver);
}

/** Why updates are unavailable on an environment with `summary`, or undefined when allowed. */
export function managedUpdatesDenial(summary: ManagedPolicySummary | undefined) {
  return summary?.limits?.updates?.mode === "off"
    ? managedUpdatesMessage(summary.organization)
    : undefined;
}
