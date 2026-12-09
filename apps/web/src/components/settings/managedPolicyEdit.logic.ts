import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type ManagedPolicyDocument,
  type ManagedPolicySetting,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { setNestedPath } from "@t3tools/shared/managedPolicySettings";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import type { SettingsSearchItemId } from "./settingsSearch";

/**
 * The Settings row of each setting an organization admin manages; a setting left out has no
 * policy controls. `defaultTheme` and `sidebarThreadSortOrder` have no row; the organization page
 * sets them.
 */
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

// Every settings field is a context-free codec, which the struct's field map doesn't say.
const fieldSchema = (ref: ManagedSettingRef): Schema.Codec<unknown, unknown> | undefined =>
  (
    (ref.scope === "server"
      ? ServerSettings.fields
      : ClientSettingsSchema.fields) as unknown as Readonly<
      Record<string, Schema.Codec<unknown, unknown>>
    >
  )[ref.key];

export type PolicyRule = "user" | "default" | "locked";

/** The rule on a setting, counting entries a hand-written policy sets on its fields. */
export function policyRule(document: ManagedPolicyDocument, ref: ManagedSettingRef): PolicyRule {
  const entries = Object.entries(document[policyField(ref.scope)] ?? {}).filter(
    ([path]) => path === ref.key || path.startsWith(`${ref.key}.`),
  );
  if (entries.length === 0) return "user";
  return entries.some(([, entry]) => entry.locked) ? "locked" : "default";
}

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

/**
 * Writes a Settings patch into the policy. Values are stored encoded, the way `settings.json`
 * holds them; an entry keeps its lock, and a new one starts as a default.
 */
export function withPolicyValues(
  document: ManagedPolicyDocument,
  patch: Readonly<Record<string, unknown>>,
  settingForKey: (key: string) => ManagedSettingRef | null,
): ManagedPolicyDocument {
  return Object.entries(patch).reduce((current, [key, value]) => {
    const ref = settingForKey(key);
    const schema = ref === null ? undefined : fieldSchema(ref);
    if (ref === null || schema === undefined || value === undefined) return current;
    const encoded = Schema.encodeUnknownExit(schema)(value);
    if (Exit.isFailure(encoded)) return current;
    return withPolicyEntry(current, ref, {
      value: encoded.value,
      locked: policyRule(current, ref) === "locked",
    });
  }, document);
}

// Entries on a setting's fields (`sidebarRowLayout.top`) land on its default, after any whole entry.
const decodedEntries = (
  entries: Readonly<Record<string, ManagedPolicySetting>> | undefined,
  scope: ManagedSettingScope,
  defaults: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const encoded = new Map<
    string,
    { readonly schema: Schema.Codec<unknown, unknown>; readonly value: unknown }
  >();
  const byDepth = Object.entries(entries ?? {}).toSorted(([a], [b]) => a.length - b.length);
  for (const [path, entry] of byDepth) {
    const [key = "", ...field] = path.split(".");
    const schema = fieldSchema({ scope, key });
    if (schema === undefined) continue;
    const builtIn = Schema.encodeUnknownExit(schema)(defaults[key]);
    const current = encoded.get(key);
    const base =
      current !== undefined ? current.value : Exit.isSuccess(builtIn) ? builtIn.value : undefined;
    encoded.set(key, { schema, value: setNestedPath(base, field, entry.value) });
  }
  return Object.fromEntries(
    [...encoded].flatMap(([key, { schema, value }]) => {
      const decoded = Schema.decodeUnknownExit(schema)(value);
      return Exit.isSuccess(decoded) ? [[key, decoded.value]] : [];
    }),
  );
};

/** What a new user of the organization starts with: built-in defaults under the policy's values. */
export function policyDraftSettings(document: ManagedPolicyDocument): UnifiedSettings {
  return {
    ...DEFAULT_CLIENT_SETTINGS,
    ...decodedEntries(document.clientSettings, "client", DEFAULT_CLIENT_SETTINGS),
    ...DEFAULT_SERVER_SETTINGS,
    ...decodedEntries(document.settings, "server", DEFAULT_SERVER_SETTINGS),
  } as UnifiedSettings;
}

export function withHiddenSetting(
  document: ManagedPolicyDocument,
  key: string,
  hidden: boolean,
): ManagedPolicyDocument {
  const { hiddenSettings = [], ...ui } = document.ui ?? {};
  const rest = hiddenSettings.filter((candidate) => candidate !== key);
  const next = hidden ? [...rest, key] : rest;
  const nextUi = next.length === 0 ? ui : { ...ui, hiddenSettings: next };
  const { ui: _old, ...others } = document;
  return Object.keys(nextUi).length === 0 ? others : { ...others, ui: nextUi };
}
