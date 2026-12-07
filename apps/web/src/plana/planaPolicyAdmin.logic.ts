/* oxlint-disable t3code/no-untranslated-copy -- Plana organization admin console */
import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  ManagedPolicyDocument,
  RuntimeMode,
  ServerSettings,
  UiSurface,
  resolveUiShell,
  validateManagedClientSettings,
  validateManagedServerSettings,
  type ClientSettings,
  type ClientSettingsPatch,
  type ManagedPolicySetting,
  type ManagedPolicySummary,
  type UiShell,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { PLANA_THEME } from "@t3tools/shared/themePalettes";

import {
  PLANA_DEFAULT_CLIENT_SETTINGS,
  applyManagedClientSettings,
} from "../managedClientSettings.logic";
import { effectiveHiddenSurfaces } from "../uiSurfaces.logic";
import {
  CLIENT_SETTING_ADMIN,
  SERVER_SETTING_ADMIN,
  type AdminSettingRow,
} from "./policyAdminSettings";

export type PolicyAdminScope = "defaults" | "org" | "user";
export type PolicyAdminTab = "ui" | "limits" | "secrets" | "audit";

export type ManagedSettingScope = "server" | "client";

export type ManagedSettingControl =
  | { readonly _tag: "switch" }
  | {
      readonly _tag: "select";
      readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
    };

export interface ManagedSettingRow {
  readonly scope: ManagedSettingScope;
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly rowId: string | null;
  readonly control: ManagedSettingControl;
}

const settingControl = (key: string, schema: Schema.Top, row: AdminSettingRow) => {
  if (row.options !== undefined) {
    return {
      _tag: "select" as const,
      options: Object.entries(row.options).map(([value, label]) => ({ value, label })),
    };
  }
  const ast = schema.ast;
  if (ast._tag === "Boolean") return { _tag: "switch" as const };
  if (ast._tag === "Union") {
    const values = ast.types.map((member) =>
      member._tag === "Literal" && typeof member.literal === "string" ? member.literal : undefined,
    );
    if (values.every((value) => value !== undefined)) {
      return {
        _tag: "select" as const,
        options: values.map((value) => ({ value, label: value })),
      };
    }
  }
  throw new Error(`Admin row "${key}" needs options: its schema has no switch or select control`);
};

const adminRows = (
  scope: ManagedSettingScope,
  fields: Readonly<Record<string, Schema.Top>>,
  table: Readonly<Record<string, AdminSettingRow | null>>,
): ReadonlyArray<ManagedSettingRow> =>
  Object.entries(table).flatMap(([key, row]) => {
    const schema = fields[key];
    if (row === null || schema === undefined) return [];
    return [{ scope, key, ...row, control: settingControl(key, schema, row) }];
  });

export const MANAGED_SERVER_SETTING_ROWS = adminRows(
  "server",
  ServerSettings.fields,
  SERVER_SETTING_ADMIN,
);
export const MANAGED_CLIENT_SETTING_ROWS = adminRows(
  "client",
  ClientSettingsSchema.fields,
  CLIENT_SETTING_ADMIN,
);

export const ALL_UI_SURFACES: ReadonlyArray<{
  readonly id: UiSurface;
  readonly label: string;
}> = [
  { id: "git", label: "Git & pull requests" },
  { id: "dev", label: "Developer tools (terminal, diffs, preview)" },
  { id: "modelPicker", label: "Model & effort picker" },
  { id: "accessControls", label: "Permission mode selector" },
  { id: "workspaceDetails", label: "Workspace details panel" },
];

export const RUNTIME_MODE_OPTIONS: ReadonlyArray<{
  readonly value: RuntimeMode | "";
  readonly label: string;
}> = [
  { value: "", label: "No ceiling" },
  { value: "approval-required", label: "Supervised (approval required)" },
  { value: "auto-accept-edits", label: "Auto-accept edits" },
  { value: "auto", label: "Auto" },
  { value: "full-access", label: "Full access" },
];

export interface PolicyAdminDraft {
  /** Preserved untouched fields from a fetched document so saving never strips unedited rules. */
  readonly baseDocument?: ManagedPolicyDocument | undefined;
  /** ETag of the fetched org policy for optimistic concurrency (`If-Match`), or `null` if none exists yet. */
  readonly baseEtag?: string | null | undefined;
  readonly organization: string;
  readonly supportUrl: string;
  readonly shell: UiShell;
  readonly hidden: ReadonlyArray<UiSurface>;
  /** Setting keys whose Settings rows users do not see. */
  readonly hiddenSettings: ReadonlyArray<string>;
  readonly maxRuntimeMode: RuntimeMode | "";
  readonly telemetryAllowed: boolean;
  readonly connectAllowed: boolean;
  readonly webhookTasksAllowed: boolean;
  readonly clientSettings: Readonly<Record<string, ManagedPolicySetting>>;
  /** The policy's server `settings`. */
  readonly settings: Readonly<Record<string, ManagedPolicySetting>>;
}

export function createInitialPolicyDraft(
  activePolicy: ManagedPolicySummary | undefined,
): PolicyAdminDraft {
  // A brand-new policy starts as Plana's; an existing one keeps what it says.
  const ui = activePolicy === undefined ? { shell: "plana" as const } : activePolicy.ui;
  return {
    organization: activePolicy?.organization ?? "Plana",
    supportUrl: activePolicy?.supportUrl ?? "",
    shell: resolveUiShell(ui),
    hidden: [...effectiveHiddenSurfaces(ui)],
    hiddenSettings: [...(activePolicy?.ui?.hiddenSettings ?? [])],
    maxRuntimeMode: activePolicy?.limits?.maxRuntimeMode ?? "",
    telemetryAllowed: activePolicy?.limits?.telemetry !== false,
    connectAllowed: activePolicy?.limits?.connect !== false,
    webhookTasksAllowed: activePolicy?.limits?.webhookTasks !== false,
    clientSettings: { ...activePolicy?.clientSettings },
    settings:
      activePolicy === undefined ? { defaultTheme: { value: PLANA_THEME.id, locked: false } } : {},
  };
}

export function withSettingHidden(
  draft: PolicyAdminDraft,
  key: string,
  hidden: boolean,
): PolicyAdminDraft {
  const rest = draft.hiddenSettings.filter((candidate) => candidate !== key);
  return { ...draft, hiddenSettings: hidden ? [...rest, key] : rest };
}

/** Sets or, with `undefined`, clears the org rule for one setting row. */
export function withDraftSetting(
  draft: PolicyAdminDraft,
  row: ManagedSettingRow,
  entry: ManagedPolicySetting | undefined,
): PolicyAdminDraft {
  const field = row.scope === "server" ? "settings" : "clientSettings";
  const { [row.key]: _old, ...rest } = draft[field];
  return { ...draft, [field]: entry === undefined ? rest : { ...rest, [row.key]: entry } };
}

export function draftToPolicyDocument(draft: PolicyAdminDraft): ManagedPolicyDocument {
  const base = draft.baseDocument;
  const organization = draft.organization.trim() || "Plana";
  const supportUrl = draft.supportUrl.trim();

  // Preserve unmanaged limit fields (clients, providers, updates, previewTunnel, etc.) from base.
  const {
    maxRuntimeMode: _oldMax,
    telemetry: _oldTelemetry,
    connect: _oldConnect,
    webhookTasks: _oldWebhook,
    ...preservedLimits
  } = base?.limits ?? {};
  const mergedLimits = {
    ...preservedLimits,
    ...(draft.maxRuntimeMode !== "" ? { maxRuntimeMode: draft.maxRuntimeMode } : {}),
    ...(!draft.telemetryAllowed ? { telemetry: false } : {}),
    ...(!draft.connectAllowed ? { connect: false } : {}),
    ...(!draft.webhookTasksAllowed ? { webhookTasks: false } : {}),
  };
  const hasLimits = Object.keys(mergedLimits).length > 0;

  const clientEntries = Object.fromEntries(
    Object.entries(draft.clientSettings).filter(([, entry]) => entry.value !== undefined),
  );
  const hasClientSettings = Object.keys(clientEntries).length > 0;

  return {
    schemaVersion: 1,
    organization,
    ...(supportUrl ? { supportUrl } : {}),
    ...(Object.keys(draft.settings).length > 0 ? { settings: { ...draft.settings } } : {}),
    ui: {
      ...(base?.ui?.settingsSections !== undefined
        ? { settingsSections: base.ui.settingsSections }
        : {}),
      shell: draft.shell,
      hidden: [...draft.hidden],
      ...(draft.hiddenSettings.length > 0 ? { hiddenSettings: [...draft.hiddenSettings] } : {}),
    },
    ...(hasClientSettings ? { clientSettings: clientEntries } : {}),
    ...(hasLimits ? { limits: mergedLimits } : {}),
  };
}

const decodeDocumentStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

export function validatePolicyDraft(draft: PolicyAdminDraft): string | undefined {
  const document = draftToPolicyDocument(draft);
  const decoded = decodeDocumentStrictExit(document);
  if (Exit.isFailure(decoded)) {
    return "Policy draft does not match ManagedPolicyDocument schema.";
  }
  const serverCheck = validateManagedServerSettings(
    document.settings ?? {},
    document.limits?.maxRuntimeMode,
  );
  if (serverCheck._tag === "Invalid") {
    return serverCheck.reason;
  }
  const clientCheck = validateManagedClientSettings(document.clientSettings ?? {});
  if (clientCheck._tag === "Invalid") {
    return clientCheck.reason;
  }
  return undefined;
}

export type EffectiveOriginLabel =
  | "Builtin"
  | "Plana default"
  | "Org default"
  | "User"
  | "Locked by org";

export interface PreviewResolutionRow {
  readonly key: string;
  readonly value: unknown;
  readonly origin: EffectiveOriginLabel;
  readonly locked: boolean;
}

export function resolvePreviewRows(input: {
  readonly draft: PolicyAdminDraft;
  readonly userOverrides: ClientSettingsPatch;
}): ReadonlyArray<PreviewResolutionRow> {
  const summary: ManagedPolicySummary = {
    organization: input.draft.organization.trim() || "Plana",
    lockedSettings: [],
    clientSettings: input.draft.clientSettings,
    ui: { shell: input.draft.shell, hidden: [...input.draft.hidden] },
  };
  const persisted: ClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    ...input.userOverrides,
  };
  const persistedKeys = new Set(Object.keys(input.userOverrides));
  const resolved = applyManagedClientSettings({
    persisted,
    persistedKeys,
    policy: summary,
    shell: input.draft.shell,
  });

  return MANAGED_CLIENT_SETTING_ROWS.map((field) => {
    const orgEntry = input.draft.clientSettings[field.key];
    const hasUser = field.key in input.userOverrides;
    const hasPlanaDefault =
      input.draft.shell === "plana" && field.key in PLANA_DEFAULT_CLIENT_SETTINGS;
    let origin: EffectiveOriginLabel = "Builtin";
    if (orgEntry?.locked) {
      origin = "Locked by org";
    } else if (hasUser) {
      origin = "User";
    } else if (orgEntry) {
      origin = "Org default";
    } else if (hasPlanaDefault) {
      origin = "Plana default";
    }
    return {
      key: field.key,
      value: (resolved as Readonly<Record<string, unknown>>)[field.key],
      origin,
      locked: orgEntry?.locked === true,
    };
  });
}

export function policyDocumentToDraft(document: ManagedPolicyDocument): PolicyAdminDraft {
  const shell = resolveUiShell(document.ui);
  return {
    baseDocument: document,
    organization: document.organization,
    supportUrl: document.supportUrl ?? "",
    shell,
    hidden: [...effectiveHiddenSurfaces(document.ui)],
    hiddenSettings: [...(document.ui?.hiddenSettings ?? [])],
    maxRuntimeMode: document.limits?.maxRuntimeMode ?? "",
    telemetryAllowed: document.limits?.telemetry !== false,
    connectAllowed: document.limits?.connect !== false,
    webhookTasksAllowed: document.limits?.webhookTasks !== false,
    clientSettings: { ...document.clientSettings },
    settings: { ...document.settings },
  };
}

export interface RemoteSecretMeta {
  readonly id: string;
  readonly name: string;
  readonly kind: "encrypted" | "reference";
  readonly userId: string | null;
  readonly providerRef: { readonly provider: string; readonly reference: string } | null;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface RemoteAuditRow {
  readonly id: string;
  readonly scope: string;
  readonly action: string;
  readonly key: string;
  readonly actor: string;
  readonly summary: string;
  readonly createdAt: string;
}

export interface ControlPlaneConnection {
  readonly apiUrl: string;
  readonly orgId: string;
  readonly adminToken: string;
  readonly userId: string;
}

const makeAuthHeaders = (adminToken: string): Record<string, string> => ({
  authorization: `Bearer ${adminToken.trim()}`,
  "content-type": "application/json",
  "x-actor": "plana-admin-ui",
});

export function isAllowedControlPlaneApiUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function controlPlaneTargetKey(
  conn: {
    readonly apiUrl: string;
    readonly orgId: string;
    readonly userId: string;
  },
  scope: PolicyAdminScope,
): string {
  return `${conn.apiUrl}|${conn.orgId.trim()}|${conn.userId.trim()}|${scope}`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export async function fetchControlPlaneState(
  conn: ControlPlaneConnection,
  scope: PolicyAdminScope,
): Promise<
  | {
      readonly ok: true;
      readonly targetKey: string;
      readonly policyExists: boolean;
      readonly draft: PolicyAdminDraft;
      readonly userOverrides: ClientSettingsPatch;
      readonly secrets: ReadonlyArray<RemoteSecretMeta>;
      readonly auditEntries: ReadonlyArray<RemoteAuditRow>;
    }
  | { readonly ok: false; readonly error: string }
> {
  try {
    if (!isAllowedControlPlaneApiUrl(conn.apiUrl)) {
      return {
        ok: false,
        error: "Policy API URL must use https:// before sending bearer tokens.",
      };
    }
    const encodedOrg = encodeURIComponent(conn.orgId.trim() || "acme");
    const encodedUser = encodeURIComponent(conn.userId.trim() || "default");
    const headers = makeAuthHeaders(conn.adminToken);
    const [policyRes, userRes, secretsRes, auditRes] = await Promise.all([
      fetch(`${conn.apiUrl}/v1/orgs/${encodedOrg}/policy`, { headers, redirect: "error" }),
      fetch(`${conn.apiUrl}/v1/orgs/${encodedOrg}/users/${encodedUser}/settings`, {
        headers,
        redirect: "error",
      }),
      fetch(
        `${conn.apiUrl}/v1/orgs/${encodedOrg}/secrets${scope === "user" ? `?userId=${encodedUser}` : ""}`,
        { headers, redirect: "error" },
      ),
      fetch(`${conn.apiUrl}/v1/orgs/${encodedOrg}/audit`, { headers, redirect: "error" }),
    ]);

    for (const [label, res] of [
      ["user settings", userRes],
      ["secrets", secretsRes],
      ["audit log", auditRes],
    ] as const) {
      if (!res.ok) {
        return { ok: false, error: `Failed to load ${label} (HTTP ${res.status}).` };
      }
    }
    if (!policyRes.ok && policyRes.status !== 404) {
      return { ok: false, error: `Failed to load org policy (HTTP ${policyRes.status}).` };
    }

    const policyExists = policyRes.ok;
    const baseEtag = policyExists ? (policyRes.headers.get("etag") ?? null) : null;
    const draft = policyExists
      ? {
          ...policyDocumentToDraft((await policyRes.json()) as ManagedPolicyDocument),
          baseEtag,
        }
      : { ...createInitialPolicyDraft(undefined), baseEtag: null };
    const userOverrides =
      ((await userRes.json()) as { settings?: ClientSettingsPatch }).settings ?? {};
    const secrets =
      ((await secretsRes.json()) as { secrets?: ReadonlyArray<RemoteSecretMeta> }).secrets ?? [];
    const auditEntries =
      ((await auditRes.json()) as { entries?: ReadonlyArray<RemoteAuditRow> }).entries ?? [];

    return {
      ok: true,
      targetKey: controlPlaneTargetKey(conn, scope),
      policyExists,
      draft,
      userOverrides,
      secrets,
      auditEntries,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function publishControlPlaneState(input: {
  readonly conn: ControlPlaneConnection;
  readonly scope: PolicyAdminScope;
  readonly policyDocument: ManagedPolicyDocument;
  readonly expectedEtag?: string | null | undefined;
  readonly userOverrides: ClientSettingsPatch;
}): Promise<
  { readonly ok: true; readonly message: string } | { readonly ok: false; readonly error: string }
> {
  try {
    if (!isAllowedControlPlaneApiUrl(input.conn.apiUrl)) {
      return {
        ok: false,
        error: "Policy API URL must use https:// before sending bearer tokens.",
      };
    }
    const encodedOrg = encodeURIComponent(input.conn.orgId.trim() || "acme");
    const headers = makeAuthHeaders(input.conn.adminToken);
    if (input.scope === "user") {
      const encodedUser = encodeURIComponent(input.conn.userId.trim() || "default");
      const res = await fetch(
        `${input.conn.apiUrl}/v1/orgs/${encodedOrg}/users/${encodedUser}/settings`,
        { method: "PUT", headers, body: JSON.stringify(input.userOverrides), redirect: "error" },
      );
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      return {
        ok: true,
        message: `Saved user overrides for ${input.conn.userId}. Clients do not apply them yet.`,
      };
    }
    const preconditionHeaders: Record<string, string> =
      input.expectedEtag === null
        ? { "if-none-match": "*" }
        : input.expectedEtag !== undefined
          ? { "if-match": input.expectedEtag }
          : {};
    const res = await fetch(`${input.conn.apiUrl}/v1/orgs/${encodedOrg}/policy`, {
      method: "PUT",
      headers: { ...headers, ...preconditionHeaders },
      body: JSON.stringify(input.policyDocument),
      redirect: "error",
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: errBody.error ?? `HTTP ${res.status}` };
    }
    return {
      ok: true,
      message: `Published org policy for "${input.conn.orgId}".`,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function saveControlPlaneSecret(input: {
  readonly conn: ControlPlaneConnection;
  readonly scope: PolicyAdminScope;
  readonly name: string;
  readonly kind: "encrypted" | "reference";
  readonly value: string;
  readonly provider: string;
  readonly reference: string;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  try {
    if (!isAllowedControlPlaneApiUrl(input.conn.apiUrl)) {
      return {
        ok: false,
        error: "Policy API URL must use https:// before sending secrets.",
      };
    }
    const encodedOrg = encodeURIComponent(input.conn.orgId.trim() || "acme");
    const headers = makeAuthHeaders(input.conn.adminToken);
    const body =
      input.kind === "reference"
        ? {
            name: input.name,
            kind: "reference",
            userId: input.scope === "user" ? input.conn.userId.trim() : null,
            providerRef: {
              provider: input.provider.trim(),
              reference: input.reference.trim(),
            },
          }
        : {
            name: input.name,
            kind: "encrypted",
            userId: input.scope === "user" ? input.conn.userId.trim() : null,
            value: input.value,
          };
    const res = await fetch(`${input.conn.apiUrl}/v1/orgs/${encodedOrg}/secrets`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function deleteControlPlaneSecret(input: {
  readonly conn: ControlPlaneConnection;
  readonly scope: PolicyAdminScope;
  readonly name: string;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  try {
    if (!isAllowedControlPlaneApiUrl(input.conn.apiUrl)) {
      return {
        ok: false,
        error: "Policy API URL must use https:// before sending bearer tokens.",
      };
    }
    const encodedOrg = encodeURIComponent(input.conn.orgId.trim() || "acme");
    const userQuery =
      input.scope === "user" ? `&userId=${encodeURIComponent(input.conn.userId.trim())}` : "";
    const res = await fetch(
      `${input.conn.apiUrl}/v1/orgs/${encodedOrg}/secrets?name=${encodeURIComponent(input.name)}${userQuery}`,
      { method: "DELETE", headers: makeAuthHeaders(input.conn.adminToken), redirect: "error" },
    );
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
