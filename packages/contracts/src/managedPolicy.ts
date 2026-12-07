import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { CliArgsString, isNonBlank, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { EasDeviceHostConfig, SimlockDeviceHostConfig } from "./device.ts";
import { EnvironmentTheme, environmentThemeFileHasColors } from "./environmentTheme.ts";
import { ProviderDriverKind, ProviderInstanceEnvironmentVariableName } from "./providerInstance.ts";
import { isRuntimeModeAbove, RuntimeMode } from "./providerPolicy.ts";
import {
  AntigravitySettings,
  ClaudeSettings,
  ClientSettingsSchema,
  CloudSpeechCredentials,
  CodexSettings,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
  WorkspaceMcpSettings,
  secretSettingsFields,
  type ClientSettings,
  type ClientSettingsPatch,
} from "./settings.ts";
import { isSecretReference } from "./settingsSecretValue.ts";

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
    ).check(
      Schema.makeFilter(
        (variables) => new Set(variables.map(({ name }) => name)).size === variables.length,
        { expected: "environment variables with distinct names" },
      ),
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

/** A kind of client the server may accept, mapped onto `ServerAuthPolicy`. */
export const ManagedPolicyClient = Schema.Literals(["desktop", "local-browser", "remote"]);
export type ManagedPolicyClient = typeof ManagedPolicyClient.Type;

/**
 * Parts of the interface people do not need. Hiding one never restricts anything: agents, MCP
 * tools, and scheduled tasks keep every capability. Enforced restrictions belong in `limits`.
 */
export const UiSurface = Schema.Literals([
  "git",
  "dev",
  "modelPicker",
  "accessControls",
  "workspaceDetails",
]);
export type UiSurface = typeof UiSurface.Type;

/** Which app shell clients render: the default thread sidebar, or Plana's property navigation. */
export const UiShell = Schema.Literals(["default", "plana"]);
export type UiShell = typeof UiShell.Type;

/**
 * Ids clients resolve to something else, so a policy theme with one would never paint.
 * Mirrors `UNPUBLISHABLE_THEME_IDS` in `@t3tools/shared/themePalettes`, which depends on this package.
 */
const UNPUBLISHABLE_POLICY_THEME_IDS: ReadonlySet<string> = new Set([
  "system",
  "light",
  "dark",
  "t3-chat",
  "grove",
  "ocean",
  "ember",
  "iris",
  "t3-chat-dark",
  "t3-grove",
  "t3-ocean",
  "t3-ember",
  "t3-iris",
  "t3-code",
]);

/**
 * A theme shipped with the policy. The value carries the whole palette so every client can render
 * it without the server's themes folder; `locked` stops users choosing another theme.
 */
export const ManagedPolicyTheme = Schema.Struct({
  value: EnvironmentTheme.mapFields(Struct.omit(["background"])).check(
    Schema.makeFilter((theme) => !UNPUBLISHABLE_POLICY_THEME_IDS.has(theme.id), {
      expected: "a theme id other than a built-in or reserved one",
    }),
    Schema.makeFilter(
      (theme) =>
        environmentThemeFileHasColors(theme) ||
        Object.values(theme.variants ?? {}).some(
          (colors) => colors !== undefined && Object.keys(colors).length > 0,
        ),
      { expected: "a theme with canvas and accent, or colors" },
    ),
  ),
  locked: Schema.Boolean,
});
export type ManagedPolicyTheme = typeof ManagedPolicyTheme.Type;

export const ManagedPolicyUi = Schema.Struct({
  shell: Schema.optionalKey(UiShell),
  hidden: Schema.optionalKey(Schema.Array(UiSurface)),
  /** Only these Settings paths (e.g. `"/settings/appearance"`) are shown and reachable. */
  settingsSections: Schema.optionalKey(Schema.NonEmptyArray(TrimmedNonEmptyString)),
  theme: Schema.optionalKey(ManagedPolicyTheme),
});
export type ManagedPolicyUi = typeof ManagedPolicyUi.Type;

/** Surfaces hidden by default in the Plana shell unless overridden by `ui.hidden`. */
export const PLANA_DEFAULT_HIDDEN_SURFACES: ReadonlyArray<UiSurface> = [
  "git",
  "dev",
  "modelPicker",
  "accessControls",
  "workspaceDetails",
];

/** Without a policy choosing a shell, clients render the default T3 Code shell. */
export function resolveUiShell(ui: ManagedPolicyUi | undefined): UiShell {
  return ui?.shell ?? "default";
}

export function effectiveHiddenSurfaces(ui: ManagedPolicyUi | undefined): ReadonlyArray<UiSurface> {
  if (ui?.hidden !== undefined) return ui.hidden;
  return resolveUiShell(ui) === "plana" ? PLANA_DEFAULT_HIDDEN_SURFACES : [];
}
export const BraintrustTracingAgent = Schema.Literals(["claude", "codex"]);
export type BraintrustTracingAgent = typeof BraintrustTracingAgent.Type;

const BraintrustEnvironmentSlug = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value), {
    expected: "a lowercase Braintrust environment slug (e.g. development, production)",
  }),
);

export const ManagedPolicyBraintrustPrompts = Schema.Struct({
  /** Fallback Braintrust prompt slug used for agent sessions. */
  defaultSlug: Schema.optionalKey(TrimmedNonEmptyString),
  /** Optional Braintrust prompt slug override for Portfolio / general (scratch) threads. */
  portfolioSlug: Schema.optionalKey(TrimmedNonEmptyString),
  /** Optional Braintrust prompt slug override for Property project threads. */
  propertySlug: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ManagedPolicyBraintrustPrompts = typeof ManagedPolicyBraintrustPrompts.Type;

export const ManagedPolicyBraintrustTracing = Schema.Struct({
  /** Enable Braintrust `bt trace` config and env propagation for spawned agent processes. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Target Braintrust project for agent traces (defaults to `braintrust.project`). */
  project: Schema.optionalKey(TrimmedNonEmptyString),
  /** Agents configured for `bt trace` hooks (defaults to `["claude", "codex"]`). */
  agents: Schema.optionalKey(Schema.NonEmptyArray(BraintrustTracingAgent)),
});
export type ManagedPolicyBraintrustTracing = typeof ManagedPolicyBraintrustTracing.Type;

/**
 * Non-secret Braintrust configuration for system prompt loading and `bt trace` agent tracing.
 * `BRAINTRUST_API_KEY` must always be supplied through the server environment, never here.
 */
export const ManagedPolicyBraintrust = Schema.Struct({
  apiUrl: Schema.optionalKey(HttpsUrl),
  project: Schema.optionalKey(TrimmedNonEmptyString),
  environment: Schema.optionalKey(BraintrustEnvironmentSlug),
  prompts: Schema.optionalKey(ManagedPolicyBraintrustPrompts),
  tracing: Schema.optionalKey(ManagedPolicyBraintrustTracing),
});
export type ManagedPolicyBraintrust = typeof ManagedPolicyBraintrust.Type;

export function isUiSurfaceVisible(ui: ManagedPolicyUi | undefined, surface: UiSurface): boolean {
  return !effectiveHiddenSurfaces(ui).includes(surface);
}

export function isSettingsSectionVisible(
  ui: ManagedPolicyUi | undefined,
  pathname: string,
): boolean {
  return ui?.settingsSections === undefined || ui.settingsSections.includes(pathname);
}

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
  clientSettings: Schema.optionalKey(Schema.Record(Schema.String, ManagedPolicySetting)),
  limits: Schema.optionalKey(ManagedPolicyLimits),
  ui: Schema.optionalKey(ManagedPolicyUi),
  braintrust: Schema.optionalKey(ManagedPolicyBraintrust),
});
export type ManagedPolicyDocument = typeof ManagedPolicyDocument.Type;

/** What clients learn about the policy: enough to explain a locked control, plus client defaults/locks. */
export const ManagedPolicySummary = Schema.Struct({
  organization: TrimmedNonEmptyString,
  supportUrl: Schema.optionalKey(TrimmedNonEmptyString),
  /** Dot paths into `ServerSettings` that users cannot change. */
  lockedSettings: Schema.Array(Schema.String),
  /** Client setting defaults and locks keyed by dot path into `ClientSettings`. */
  clientSettings: Schema.optionalKey(Schema.Record(Schema.String, ManagedPolicySetting)),
  /** What the server enforces; a missing key means no limit. */
  limits: Schema.optionalKey(ManagedPolicySummaryLimits),
  ui: Schema.optionalKey(ManagedPolicyUi),
  braintrust: Schema.optionalKey(ManagedPolicyBraintrust),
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

/** Whether a `ClientSettings` path is locked by `summary`. */
export function isManagedClientSettingPath(
  summary: Pick<ManagedPolicySummary, "clientSettings"> | undefined,
  path: string,
): boolean {
  const entries = summary?.clientSettings;
  if (entries === undefined) return false;
  return Object.entries(entries).some(
    ([locked, setting]) =>
      setting.locked &&
      (locked === path || locked.startsWith(`${path}.`) || path.startsWith(`${locked}.`)),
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

/** Built-in Plana client defaults for unpersisted keys in the Plana shell. */
export const PLANA_DEFAULT_CLIENT_SETTINGS: Partial<ClientSettings> = {
  toolCallVisibility: "zen",
  language: "sv",
  // The web app bundles this face (apps/web/src/main.tsx).
  fontFamilySans: "Instrument Sans Variable",
};

const encodeClientSettingsSync = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);
const encodeServerSettingsSync = Schema.encodeSync(ServerSettings);
const decodeServerSettingsExit = Schema.decodeUnknownExit(ServerSettings);

/** Per-project stores; admins lock the top-level key and the lock reaches every project. */
export const UNMANAGEABLE_SERVER_SETTING_KEYS: ReadonlySet<string> = new Set([
  "projectSettingsOverrides",
  "projectAgentBrowserAccessOverrides",
  "projectAutoPullOverrides",
  "projectScriptOverrides",
]);

/** Startup resolves OTLP endpoints before policy loads, so a policy cannot enforce them. */
export const ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS: ReadonlySet<string> = new Set([
  "observability",
]);

/** Legacy settings derived from another key on every write; manage the source key instead. */
export const DERIVED_SERVER_SETTING_KEYS: ReadonlyMap<string, string> = new Map([
  ["compactIdleThreads", "idleCompaction"],
]);

/** Settings another key overrides when set; locking the first requires locking the second. */
const OVERRIDDEN_BY_SERVER_SETTING_KEYS: ReadonlyArray<readonly [overridden: string, by: string]> =
  [["storageCleanup.worktree", "worktreeCleanup"]];

const BUILTIN_PROVIDER_SECRET_FIELDS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  ["codex", secretSettingsFields(CodexSettings)],
  ["claudeAgent", secretSettingsFields(ClaudeSettings)],
  ["antigravity", secretSettingsFields(AntigravitySettings)],
  ["opencode", ["serverPassword"]],
]);
const SOURCE_CONTROL_HOST_SECRET_FIELD_NAMES: ReadonlyArray<string> = [
  "tokens",
  "signIns",
  "token",
  "accessToken",
  "apiToken",
];
const USAGE_LIMIT_SECRET_FIELDS = secretSettingsFields(UsageLimitSourceConfig);
const TEXT_GENERATOR_SECRET_FIELDS = secretSettingsFields(TextGeneratorConfig);
const VOICE_SECRET_FIELDS = secretSettingsFields(CloudSpeechCredentials);
const EAS_DEVICE_HOST_SECRET_FIELDS = secretSettingsFields(EasDeviceHostConfig);
const SIMLOCK_DEVICE_HOST_SECRET_FIELDS = secretSettingsFields(SimlockDeviceHostConfig);
const WORKSPACE_MCP_SECRET_FIELDS = secretSettingsFields(WorkspaceMcpSettings);
const SETTINGS_SECRET_REDACTED = "\u2022\u2022\u2022\u2022\u2022\u2022";

export interface ValidatedManagedSettingEntry {
  readonly path: string;
  readonly segments: ReadonlyArray<string>;
  readonly value: unknown;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const getNestedPath = (tree: unknown, segments: ReadonlyArray<string>): unknown => {
  let current = tree;
  for (const segment of segments) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
};

const setNestedPath = (tree: unknown, segments: ReadonlyArray<string>, value: unknown): unknown => {
  const [head, ...rest] = segments;
  if (head === undefined) return value;
  const record = isPlainRecord(tree) ? tree : {};
  return { ...record, [head]: setNestedPath(record[head], rest, value) };
};

const addsNestedKeys = (existing: unknown, value: unknown): boolean =>
  isPlainRecord(existing) &&
  isPlainRecord(value) &&
  Object.entries(value).some(([key, child]) =>
    Object.hasOwn(existing, key) ? addsNestedKeys(existing[key], child) : true,
  );

const hasPlaintextSecretValue = (value: unknown): boolean => {
  if (typeof value === "string") return value.length > 0 && value !== SETTINGS_SECRET_REDACTED;
  if (isSecretReference(value) || !isPlainRecord(value)) return false;
  return Object.values(value).some(
    (entry) => typeof entry === "string" && entry.length > 0 && entry !== SETTINGS_SECRET_REDACTED,
  );
};

const hasPlaintextSecretField = (fields: unknown, secretFields: ReadonlyArray<string>): boolean => {
  if (!isPlainRecord(fields)) return false;
  return secretFields.some(
    (field) => Object.hasOwn(fields, field) && hasPlaintextSecretValue(fields[field]),
  );
};

const hasContractsServerSettingsCredential = (settings: ServerSettings): boolean => {
  if (hasPlaintextSecretField(settings.cloudSpeechCredentials, VOICE_SECRET_FIELDS)) return true;
  if (hasPlaintextSecretField(settings.workspaceMcp, WORKSPACE_MCP_SECRET_FIELDS)) return true;
  if (
    Object.values(settings.usageLimitSources).some((source) =>
      hasPlaintextSecretField(source, USAGE_LIMIT_SECRET_FIELDS),
    )
  ) {
    return true;
  }
  if (
    Object.values(settings.textGenerators).some((generator) =>
      hasPlaintextSecretField(generator, TEXT_GENERATOR_SECRET_FIELDS),
    )
  ) {
    return true;
  }
  if (
    settings.easDeviceHosts.some((host) =>
      hasPlaintextSecretField(host, EAS_DEVICE_HOST_SECRET_FIELDS),
    )
  ) {
    return true;
  }
  if (
    settings.simlockDeviceHosts.some((host) =>
      hasPlaintextSecretField(host, SIMLOCK_DEVICE_HOST_SECRET_FIELDS),
    )
  ) {
    return true;
  }
  if (
    Object.values(settings.sourceControlHosts).some((fields) =>
      hasPlaintextSecretField(fields, SOURCE_CONTROL_HOST_SECRET_FIELD_NAMES),
    )
  ) {
    return true;
  }
  for (const instance of Object.values(settings.providerInstances)) {
    const providerFields = BUILTIN_PROVIDER_SECRET_FIELDS.get(instance.driver) ?? [];
    if (hasPlaintextSecretField(instance.config, providerFields)) return true;
    if (
      instance.environment?.some(
        (variable) =>
          variable.sensitive &&
          variable.valueRedacted !== true &&
          typeof variable.value === "string" &&
          variable.value.length > 0,
      )
    ) {
      return true;
    }
  }
  return false;
};

const jsonValuesEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => jsonValuesEqual(item, right[index]))
    );
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => Object.hasOwn(right, key) && jsonValuesEqual(left[key], right[key]))
  );
};

/**
 * Shared server-settings policy validator used by both managed hosts and the cloud control plane.
 * Enforces manageability, override pairs, nullable parents, round-trip types, credential hygiene,
 * record-adding defaults, and runtime-mode ceiling constraints.
 */
export function validateManagedServerSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
  maxRuntimeMode?: RuntimeMode | undefined,
  options?: {
    readonly hasCredential?: (decoded: ServerSettings) => boolean;
  },
):
  | {
      readonly _tag: "Valid";
      readonly entries: Readonly<Record<string, ManagedPolicySetting>>;
      readonly defaults: ReadonlyArray<ValidatedManagedSettingEntry>;
      readonly locks: ReadonlyArray<ValidatedManagedSettingEntry>;
      readonly decoded: ServerSettings;
      readonly builtIn: unknown;
    }
  | { readonly _tag: "Invalid"; readonly reason: string } {
  const defaults: Array<ValidatedManagedSettingEntry> = [];
  const locks: Array<ValidatedManagedSettingEntry> = [];

  for (const [path, setting] of Object.entries(settings)) {
    const segments = path.split(".");
    const [head] = segments;
    if (head === undefined || segments.some((segment) => segment.length === 0)) {
      return { _tag: "Invalid", reason: `"${path}" is not a settings path` };
    }
    if (!Object.hasOwn(ServerSettings.fields, head) || UNMANAGEABLE_SERVER_SETTING_KEYS.has(head)) {
      return { _tag: "Invalid", reason: `"${path}" is not a setting this version can manage` };
    }
    if (ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS.has(head)) {
      return {
        _tag: "Invalid",
        reason: `"${path}" is resolved at startup from each user's environment, settings file and desktop bootstrap input, which a policy cannot override`,
      };
    }
    const source = DERIVED_SERVER_SETTING_KEYS.get(head);
    if (source !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"${head}" follows "${source}"; manage "${source}" instead`,
      };
    }
    (setting.locked ? locks : defaults).push({ path, segments, value: setting.value });
  }

  for (const lock of locks) {
    const unheld = OVERRIDDEN_BY_SERVER_SETTING_KEYS.find(
      ([overridden, by]) =>
        (lock.path.startsWith(overridden) || overridden.startsWith(`${lock.path}.`)) &&
        !locks.some((other) => other.path === by),
    );
    if (unheld !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"${lock.path}" can be overridden by "${unheld[1]}"; lock "${unheld[1]}" too`,
      };
    }
    const [head, instanceId] = lock.segments;
    if (head === "providerInstances" && instanceId !== undefined && lock.segments.length > 2) {
      return {
        _tag: "Invalid",
        reason: `"${lock.path}" is one field of a provider instance whose fields override each other; lock "providerInstances.${instanceId}" as a whole, or pin fields with limits.providers.instances`,
      };
    }
  }

  const builtIn = encodeServerSettingsSync(DEFAULT_SERVER_SETTINGS);
  const all = [...defaults, ...locks];
  if (all.length === 0) {
    return {
      _tag: "Valid",
      entries: settings,
      defaults,
      locks,
      decoded: DEFAULT_SERVER_SETTINGS,
      builtIn,
    };
  }

  const insideNullable = all.find((entry) =>
    entry.segments
      .slice(0, -1)
      .some((_, index) =>
        Exit.isSuccess(
          decodeServerSettingsExit(
            setNestedPath(builtIn, entry.segments.slice(0, index + 1), null),
          ),
        ),
      ),
  );
  if (insideNullable !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${insideNullable.path}" is inside a setting that can be empty; manage "${insideNullable.segments[0]}" as a whole`,
    };
  }

  const applied = all.reduce<unknown>(
    (tree, entry) => setNestedPath(tree, entry.segments, entry.value),
    builtIn,
  );
  const decoded = decodeServerSettingsExit(applied);
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed setting has a value of the wrong type" };
  }
  const roundTrip = encodeServerSettingsSync(decoded.value);
  const lost = all.find(
    (entry) => !jsonValuesEqual(getNestedPath(roundTrip, entry.segments), entry.value),
  );
  if (lost !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${lost.path}" is not a setting this version can manage, or its value is invalid`,
    };
  }
  if (
    hasContractsServerSettingsCredential(decoded.value) ||
    options?.hasCredential?.(decoded.value) === true
  ) {
    return {
      _tag: "Invalid",
      reason:
        "a managed setting holds a credential, which every user can read in the policy; deploy credentials another way",
    };
  }
  const addsEntry = defaults.find((entry) => {
    const existing = getNestedPath(builtIn, entry.segments);
    return existing === undefined
      ? entry.segments.length > 1
      : addsNestedKeys(existing, entry.value);
  });
  if (addsEntry !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${addsEntry.path}" adds entries users could not remove; lock it instead`,
    };
  }
  if (
    all.some((entry) => entry.path === "defaultRuntimeMode") &&
    isRuntimeModeAbove(decoded.value.defaultRuntimeMode, maxRuntimeMode)
  ) {
    return {
      _tag: "Invalid",
      reason: `"defaultRuntimeMode" is above "limits.maxRuntimeMode"`,
    };
  }
  return {
    _tag: "Valid",
    entries: settings,
    defaults,
    locks,
    decoded: decoded.value,
    builtIn,
  };
}

/**
 * Validate `clientSettings` against `ClientSettingsSchema` with a round-trip check so unknown
 * nested keys or wrong types fail policy validation instead of silently dropping on clients.
 */
export function validateManagedClientSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
):
  | { readonly _tag: "Valid"; readonly entries: Readonly<Record<string, ManagedPolicySetting>> }
  | { readonly _tag: "Invalid"; readonly reason: string } {
  const entries = Object.entries(settings);
  if (entries.length === 0) return { _tag: "Valid", entries: {} };

  const parsed: Array<{
    readonly path: string;
    readonly segments: ReadonlyArray<string>;
    readonly setting: ManagedPolicySetting;
  }> = [];

  for (const [path, setting] of entries) {
    const segments = path.split(".");
    const [head] = segments;
    if (head === undefined || segments.some((segment) => segment.length === 0)) {
      return { _tag: "Invalid", reason: `"clientSettings.${path}" is not a settings path` };
    }
    if (!Object.hasOwn(ClientSettingsSchema.fields, head)) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${path}" is not a client setting this version can manage`,
      };
    }
    parsed.push({ path, segments, setting });
  }

  const builtIn = encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);
  const applied = parsed.reduce<unknown>(
    (tree, entry) => setNestedPath(tree, entry.segments, entry.setting.value),
    builtIn,
  );
  const decoded = decodeClientSettingsExit(applied);
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed client setting has a value of the wrong type" };
  }
  const roundTrip = encodeClientSettingsSync(decoded.value);
  const lost = parsed.find(
    (entry) => !jsonValuesEqual(getNestedPath(roundTrip, entry.segments), entry.setting.value),
  );
  if (lost !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"clientSettings.${lost.path}" is not a client setting this version can manage, or its value is invalid`,
    };
  }
  const lockedByHead = new Map<string, Array<(typeof parsed)[number]>>();
  for (const entry of parsed) {
    if (!entry.setting.locked) continue;
    const head = entry.segments[0];
    if (head === undefined) continue;
    const group = lockedByHead.get(head);
    if (group === undefined) {
      lockedByHead.set(head, [entry]);
    } else {
      group.push(entry);
    }
  }
  for (const [head, group] of lockedByHead) {
    if (!group.some((entry) => entry.segments.length > 1)) continue;
    const lockedApplied = group.reduce<unknown>(
      (tree, entry) => setNestedPath(tree, entry.segments, entry.setting.value),
      builtIn,
    );
    const lockedDecoded = decodeClientSettingsExit(lockedApplied);
    if (Exit.isFailure(lockedDecoded)) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${head}" locks nested fields that depend on unlocked siblings; lock the required fields or "${head}" as a whole`,
      };
    }
    const lockedRoundTrip = encodeClientSettingsSync(lockedDecoded.value);
    const dropped = group.find(
      (entry) =>
        !jsonValuesEqual(getNestedPath(lockedRoundTrip, entry.segments), entry.setting.value),
    );
    if (dropped !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${head}" locks nested fields that depend on unlocked siblings; lock the required fields or "${head}" as a whole`,
      };
    }
  }
  return { _tag: "Valid", entries: settings };
}

const isExplicitlyPersistedKey = (
  persistedKeys: ReadonlySet<string> | undefined,
  path: string,
): boolean => {
  if (persistedKeys === undefined) return false;
  const head = path.split(".")[0];
  return persistedKeys.has(path) || (head !== undefined && persistedKeys.has(head));
};

/** Resolve effective `ClientSettings` across builtin, Plana, org defaults, user prefs, and org locks. */
export function applyManagedClientSettings(input: {
  readonly persisted: ClientSettings;
  readonly persistedKeys?: ReadonlySet<string> | undefined;
  readonly policy: Pick<ManagedPolicySummary, "clientSettings"> | undefined;
  readonly shell: UiShell;
}): ClientSettings {
  const { persisted, persistedKeys, policy, shell } = input;
  const managedEntries = policy?.clientSettings;
  const hasPlanaDefaults = shell === "plana";
  const hasManagedEntries = managedEntries !== undefined && Object.keys(managedEntries).length > 0;

  if (!hasPlanaDefaults && !hasManagedEntries) {
    return persisted;
  }

  const builtInEncoded: unknown = encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);
  let currentEncoded: unknown = encodeClientSettingsSync(persisted);
  let currentDecoded: ClientSettings = persisted;
  let changed = false;

  interface GroupedOverlay {
    readonly segments: ReadonlyArray<string>;
    readonly value: unknown;
    readonly locked: boolean;
  }

  // Group overlays by top-level key so related fields (e.g. a tagged union's `_tag` + dimensions)
  // validate together while a conflicting group still cannot discard unrelated locks.
  const groups = new Map<string, Array<GroupedOverlay>>();
  const addOverlay = (segments: ReadonlyArray<string>, value: unknown, locked: boolean) => {
    const head = segments[0];
    if (head === undefined) return;
    const list = groups.get(head);
    if (list === undefined) {
      groups.set(head, [{ segments, value, locked }]);
    } else {
      list.push({ segments, value, locked });
    }
  };

  if (hasPlanaDefaults) {
    for (const [key, value] of Object.entries(PLANA_DEFAULT_CLIENT_SETTINGS)) {
      if (value === undefined || isExplicitlyPersistedKey(persistedKeys, key)) continue;
      if (
        (persisted as Record<string, unknown>)[key] ===
        (DEFAULT_CLIENT_SETTINGS as Record<string, unknown>)[key]
      ) {
        addOverlay([key], value, false);
      }
    }
  }

  if (managedEntries !== undefined) {
    for (const [path, setting] of Object.entries(managedEntries)) {
      if (setting.locked || isExplicitlyPersistedKey(persistedKeys, path)) continue;
      addOverlay(path.split("."), setting.value, false);
    }
    for (const [path, setting] of Object.entries(managedEntries)) {
      if (!setting.locked) continue;
      addOverlay(path.split("."), setting.value, true);
    }
  }

  const tryApply = (base: unknown, entries: ReadonlyArray<GroupedOverlay>): boolean => {
    const candidate = entries.reduce<unknown>(
      (tree, entry) => setNestedPath(tree, entry.segments, entry.value),
      base,
    );
    const decoded = decodeClientSettingsExit(candidate);
    if (Exit.isSuccess(decoded)) {
      currentEncoded = candidate;
      currentDecoded = decoded.value;
      changed = true;
      return true;
    }
    return false;
  };

  for (const [head, entries] of groups) {
    if (tryApply(currentEncoded, entries)) continue;
    const lockedEntries = entries.filter((entry) => entry.locked);
    if (lockedEntries.length === 0) continue;
    if (
      isPlainRecord(builtInEncoded) &&
      tryApply(setNestedPath(currentEncoded, [head], builtInEncoded[head]), entries)
    ) {
      continue;
    }
    if (lockedEntries.length < entries.length) {
      if (tryApply(currentEncoded, lockedEntries)) continue;
      if (isPlainRecord(builtInEncoded)) {
        tryApply(setNestedPath(currentEncoded, [head], builtInEncoded[head]), lockedEntries);
      }
    }
  }

  return changed ? currentDecoded : persisted;
}

/** Drop locked client setting keys so user writes cannot override a locked policy value. */
export function filterUnlockedClientSettingsPatch(
  patch: ClientSettingsPatch,
  policy: ManagedPolicySummary | undefined,
): ClientSettingsPatch {
  if (policy?.clientSettings === undefined) return patch;
  const allowed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!isManagedClientSettingPath(policy, key)) {
      allowed[key] = value;
    }
  }
  return allowed as ClientSettingsPatch;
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
