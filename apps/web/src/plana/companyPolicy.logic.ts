import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { settingsHoldCredential } from "@t3tools/client-runtime/settings-credentials";
import {
  ClientSettingsSchema,
  EnvironmentTheme,
  ManagedPolicyDocument,
  ProviderDriverKind,
  ServerSettings,
  type AuditLogEntry,
  type ManagedPolicyLimits,
  type ManagedPolicySetting,
  type ManagedPolicyUi,
  type ManagedProviderInstance,
} from "@t3tools/contracts";
import {
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { SettingsSearchItemId } from "../components/settings/settingsSearch";
import { m } from "../i18n/messages";

type AdminTable<Fields> = { readonly [Key in keyof Fields]?: SettingsSearchItemId };

export const SERVER_SETTING_ADMIN = {
  responseStreamingMode: "response-streaming",
  enableProviderUpdateChecks: "provider-update-checks",
  continueThreadsAfterServerUpdate: "continue-threads-after-server-update",
  keepAwakeWhileAgentsWork: "keep-awake-while-agents-work",
  requireConnectDeviceApproval: "connect-device-approval",
  enableAgentBrowserAccess: "agent-browser-access",
  defaultAutoPull: "automatic-pull",
  defaultRuntimeMode: "default-permissions",
  enableAgentDeviceAccess: "agent-device-access",
  enableDeviceSupport: "device-hub",
  idleCompaction: "compact-idle-threads",
  snoozeLimitedThreads: "snooze-limited-threads",
  autoResumeLimitedThreads: "auto-resume-limited-threads",
  guestSharingEnabled: "guest-links",
  linkedEnvironmentsEnabled: "linked-environments-beta",
  workflowsEnabled: "workflows-beta",
  promptSuggestionsEnabled: "prompt-suggestions-beta",
  mcpGatewayEnabled: "mcp-gateway-beta",
  backgroundActivity: "background-activity",
  newWorktreesStartFromOrigin: "start-from-origin",
  branchNamingMode: "worktree-branch-naming",
  removeAgentCreditsOnMerge: "remove-agent-credits-on-merge",
  reviewGuidesEnabled: "review-guides",
} satisfies AdminTable<typeof ServerSettings.fields>;

export const CLIENT_SETTING_ADMIN = {
  notificationMode: "thread-notifications",
  chatWidth: "chat-width",
  confirmThreadArchive: "archive-confirmation",
  confirmThreadDelete: "delete-confirmation",
  fontFamilySans: "interface-font",
  sendShortcut: "send-shortcut",
  followUpBehavior: "follow-up-behavior",
  proactivePanelsEnabled: "proactive-panels",
  showSkillsInSlashMenu: "skills-in-slash-menu",
  toolCallVisibility: "tool-call-visibility",
  sidebarRowLayout: "sidebar-row-layout",
  timestampFormat: "time-format",
  language: "language",
} satisfies AdminTable<typeof ClientSettingsSchema.fields>;

const CLIENT_SETTING_PATHS_BY_ROW: ReadonlyMap<string, ReadonlyArray<string>> = (() => {
  const byRow = new Map<string, Array<string>>();
  for (const [key, rowId] of Object.entries(CLIENT_SETTING_ADMIN)) {
    const existing = byRow.get(rowId);
    if (existing) existing.push(key);
    else byRow.set(rowId, [key]);
  }
  return byRow;
})();

export function clientSettingPathsForRow(rowId: string | undefined): ReadonlyArray<string> {
  return rowId === undefined ? [] : (CLIENT_SETTING_PATHS_BY_ROW.get(rowId) ?? []);
}

/** The Settings rows a policy's `ui.hiddenSettings` hides. */
export function hiddenSettingRowIds(hiddenSettings: ReadonlyArray<string>): ReadonlySet<string> {
  const tables: ReadonlyArray<Readonly<Record<string, SettingsSearchItemId>>> = [
    SERVER_SETTING_ADMIN,
    CLIENT_SETTING_ADMIN,
  ];
  return new Set(
    hiddenSettings.flatMap((key) =>
      tables.flatMap((table) => {
        const rowId = table[key];
        return rowId ? [rowId] : [];
      }),
    ),
  );
}

type ManagedSettingScope = "server" | "client";

/** A top-level setting a policy manages: `settings.<key>` or `clientSettings.<key>`. */
export interface ManagedSettingRef {
  readonly scope: ManagedSettingScope;
  readonly key: string;
}

const policyField = (scope: ManagedSettingScope) =>
  scope === "server" ? ("settings" as const) : ("clientSettings" as const);

export function policyEntry(
  document: ManagedPolicyDocument,
  ref: ManagedSettingRef,
): ManagedPolicySetting | undefined {
  return document[policyField(ref.scope)]?.[ref.key];
}

/** Sets one setting's entry, or removes it with `undefined` so users choose for themselves. */
export function withPolicyEntry(
  document: ManagedPolicyDocument,
  ref: ManagedSettingRef,
  entry: ManagedPolicySetting | undefined,
): ManagedPolicyDocument {
  const field = policyField(ref.scope);
  // A hand-written policy may manage one field of the setting; this entry replaces those too.
  const rest = Object.fromEntries(
    Object.entries(document[field] ?? {}).filter(
      ([path]) => path !== ref.key && !path.startsWith(`${ref.key}.`),
    ),
  );
  const next = entry === undefined ? rest : { ...rest, [ref.key]: entry };
  const { [field]: _old, ...others } = document;
  return Object.keys(next).length === 0 ? others : { ...others, [field]: next };
}

/** A change to some fields, where `undefined` removes one. */
export type FieldPatch<A> = { readonly [K in keyof A]?: A[K] | undefined };

export type RemoteAuditRow = AuditLogEntry;

export interface ControlPlaneConnection {
  /** The policy service origin, from `resolvePolicyApiUrl`. */
  readonly apiUrl: string;
  /** The Clerk organization id; the policy service only accepts a token for this organization. */
  readonly orgId: string;
  /** The signed-in admin's Clerk token for `orgId`, or null when nobody is signed in. */
  readonly getBearerToken: () => Promise<string | null>;
}

export interface CompanyPolicyState {
  readonly document: ManagedPolicyDocument;
  /** For `If-Match`, so a save never overwrites a version this admin hasn't seen. */
  readonly etag: string;
  readonly version: number;
  readonly auditEntries: ReadonlyArray<RemoteAuditRow>;
}

function compactSection<T extends Record<string, unknown>>(
  current: T | undefined,
  patch: FieldPatch<T>,
): T | undefined {
  const entries = Object.entries({ ...current, ...patch }).filter(
    ([, value]) => value !== undefined,
  );
  return entries.length === 0 ? undefined : (Object.fromEntries(entries) as T);
}

export function withUi(
  document: ManagedPolicyDocument,
  patch: FieldPatch<ManagedPolicyUi>,
): ManagedPolicyDocument {
  const ui = compactSection(document.ui, patch);
  const { ui: _old, ...rest } = document;
  return ui === undefined ? rest : { ...rest, ui };
}

export function withLimits(
  document: ManagedPolicyDocument,
  patch: FieldPatch<ManagedPolicyLimits>,
): ManagedPolicyDocument {
  const limits = compactSection(document.limits, patch);
  const { limits: _old, ...rest } = document;
  return limits === undefined ? rest : { ...rest, limits };
}

/** Restricts allowed provider drivers, or clears the restriction with `undefined`. */
function withAllowedDrivers(
  document: ManagedPolicyDocument,
  allowedDrivers: readonly [ProviderDriverKind, ...ProviderDriverKind[]] | undefined,
): ManagedPolicyDocument {
  const { allowedDrivers: _old, ...providers } = document.limits?.providers ?? {};
  const next = allowedDrivers === undefined ? providers : { ...providers, allowedDrivers };
  return withLimits(document, {
    providers: Object.keys(next).length === 0 ? undefined : next,
  });
}

/**
 * Toggles `driver` in `limits.providers.allowedDrivers`. Never removes the last allowed driver
 * (the schema requires at least one), and clears `allowedDrivers` when every known driver is on.
 */
export function toggleAllowedDriver(
  document: ManagedPolicyDocument,
  driver: ProviderDriverKind,
  allowed: boolean,
  allDrivers: ReadonlyArray<ProviderDriverKind>,
): ManagedPolicyDocument {
  const current = document.limits?.providers?.allowedDrivers;
  if (allowed) {
    if (current === undefined) return document;
    const next = current.includes(driver) ? current : ([...current, driver] as const);
    const nextSet = new Set<ProviderDriverKind>(next);
    if (allDrivers.length > 0 && allDrivers.every((candidate) => nextSet.has(candidate))) {
      return withAllowedDrivers(document, undefined);
    }
    return withAllowedDrivers(document, [next[0], ...next.slice(1)]);
  }
  const base = current ?? allDrivers;
  const remaining = base.filter((candidate) => candidate !== driver);
  const first = remaining[0];
  if (first === undefined) return document;
  return withAllowedDrivers(document, [first, ...remaining.slice(1)]);
}

/** Upserts `theme` into `document.themes` (by id) and locks `defaultTheme` to it. */
export function withPublishedTheme(
  document: ManagedPolicyDocument,
  theme: EnvironmentTheme,
): ManagedPolicyDocument {
  const others = (document.themes ?? []).filter((candidate) => candidate.id !== theme.id);
  return {
    ...document,
    themes: [...others, theme],
    settings: {
      ...document.settings,
      defaultTheme: { value: theme.id, locked: true },
    },
  };
}

/** Pins `driver` to `instance`, or unpins it with `undefined`. */
export function withProviderInstance(
  document: ManagedPolicyDocument,
  driver: string,
  instance: ManagedProviderInstance | undefined,
): ManagedPolicyDocument {
  const { [driver]: _removed, ...others }: Readonly<Record<string, ManagedProviderInstance>> =
    document.limits?.providers?.instances ?? {};
  const instances = instance === undefined ? others : { ...others, [driver]: instance };
  const { instances: _old, ...providers } = document.limits?.providers ?? {};
  const next = Object.keys(instances).length === 0 ? providers : { ...providers, instances };
  return withLimits(document, {
    providers: Object.keys(next).length === 0 ? undefined : next,
  });
}

const decodeDocumentStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

const PINNED_CONFIG_FIELDS = [
  "binaryPath",
  "launchArgs",
  "authMethod",
  "gcpProject",
  "gcpLocation",
] as const;

function providerLimitsProblem(
  providers: NonNullable<ManagedPolicyDocument["limits"]>["providers"],
): string | undefined {
  if (providers === undefined) return undefined;
  for (const driver of providers.allowedDrivers ?? []) {
    if (driver !== "grok" && providerClients.get(driver) === undefined) {
      return `"${driver}" in allowedDrivers is not a known provider`;
    }
  }
  for (const [rawDriver, pin] of Object.entries(providers.instances ?? {})) {
    if (rawDriver === "grok") continue;
    const driver = ProviderDriverKind.make(rawDriver);
    const client = providerClients.get(driver);
    if (client === undefined) {
      return `"${driver}" in instances is not a known provider`;
    }
    const unsupported = PINNED_CONFIG_FIELDS.find(
      (field) => pin[field] !== undefined && !(field in client.settingsSchema.fields),
    );
    if (unsupported !== undefined) {
      return `the ${client.label} provider has no ${unsupported} setting`;
    }
    // Check case-insensitively so policies remain valid on Windows hosts as well as POSIX.
    const names = (pin.environment ?? []).map((variable) => variable.name.toUpperCase());
    if (new Set(names).size !== names.length) {
      return `instances.${driver}.environment repeats a variable`;
    }
  }
  return undefined;
}

/** Why the policy service would refuse `document`, checked with the same validators. */
export function policyDocumentProblem(document: ManagedPolicyDocument): string | undefined {
  if (Exit.isFailure(decodeDocumentStrictExit(document))) {
    return m(msg("The policy has a value that is not valid."));
  }
  const server = validateManagedServerSettings(
    document.settings ?? {},
    document.limits?.maxRuntimeMode,
    { hasCredential: settingsHoldCredential },
  );
  if (server._tag === "Invalid") return server.reason;
  const client = validateManagedClientSettings(document.clientSettings ?? {});
  if (client._tag === "Invalid") return client.reason;
  return providerLimitsProblem(document.limits?.providers);
}
