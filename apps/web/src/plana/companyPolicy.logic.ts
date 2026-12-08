import { settingsHoldCredential } from "@t3tools/client-runtime/settings-credentials";
import { ManagedPolicyDocument } from "@t3tools/contracts";
import {
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { ManagedSettingRef } from "../components/settings/managedPolicyEdit.logic";
import { m } from "../i18n/messages";
import { CLIENT_SETTING_ADMIN, SERVER_SETTING_ADMIN } from "./policyAdminSettings";

const manageableKeys = (table: Readonly<Record<string, string | null>>) =>
  Object.entries(table).flatMap(([key, rowId]) => (rowId === null ? [] : [[key, rowId] as const]));

const SETTING_BY_ROW = new Map<string, ManagedSettingRef>([
  ...manageableKeys(SERVER_SETTING_ADMIN).map(
    ([key, rowId]) => [rowId, { scope: "server", key }] as const,
  ),
  ...manageableKeys(CLIENT_SETTING_ADMIN).map(
    ([key, rowId]) => [rowId, { scope: "client", key }] as const,
  ),
]);
const SETTING_BY_KEY = new Map<string, ManagedSettingRef>(
  [...SETTING_BY_ROW.values()].map((ref) => [ref.key, ref]),
);

/** The setting an admin manages from a Settings row, or null when that row isn't manageable. */
export function settingForRow(rowId: string | undefined): ManagedSettingRef | null {
  return rowId === undefined ? null : (SETTING_BY_ROW.get(rowId) ?? null);
}

export function settingForKey(key: string): ManagedSettingRef | null {
  return SETTING_BY_KEY.get(key) ?? null;
}

const decodeDocumentStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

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
  return client._tag === "Invalid" ? client.reason : undefined;
}

export interface RemoteSecretMeta {
  readonly id: string;
  readonly name: string;
  readonly kind: "encrypted" | "reference";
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

/** The policy service's origin, from `VITE_PLANA_POLICY_URL`; null when this build has none. */
export function resolvePolicyApiUrl(): string | null {
  return normalizeSecureRelayUrl(
    (import.meta.env.VITE_PLANA_POLICY_URL as string | undefined) ?? "",
  );
}

export interface ControlPlaneConnection {
  /** The policy service origin, from `resolvePolicyApiUrl`. */
  readonly apiUrl: string;
  /** The Clerk organization id; the policy service only accepts a token for this organization. */
  readonly orgId: string;
  /** The signed-in admin's Clerk token for `orgId`, or null when nobody is signed in. */
  readonly getBearerToken: () => Promise<string | null>;
}

type ControlPlaneResult<A extends object = {}> =
  | ({ readonly ok: true } & A)
  | { readonly ok: false; readonly error: string; readonly conflict?: true };

const makeAuthHeaders = async (
  conn: ControlPlaneConnection,
): Promise<Record<string, string> | null> => {
  const token = (await conn.getBearerToken())?.trim();
  if (!token) return null;
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "x-actor": "plana-admin-ui",
  };
};

const orgUrl = (conn: ControlPlaneConnection, path: string) =>
  `${conn.apiUrl}/v1/orgs/${encodeURIComponent(conn.orgId)}${path}`;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const httpError = (status: number) => m(msg`The policy service answered HTTP ${{ status }}.`);

const signedOut = () => ({
  ok: false as const,
  error: m(msg("Sign in to manage this organization.")),
});

export interface CompanyPolicyState {
  readonly document: ManagedPolicyDocument;
  /** For `If-Match`, so a save never overwrites a version this admin hasn't seen. */
  readonly etag: string;
  readonly version: number;
  readonly secrets: ReadonlyArray<RemoteSecretMeta>;
  readonly auditEntries: ReadonlyArray<RemoteAuditRow>;
}

/** The organization's policy (the service creates it from the starting policy), secrets, and audit log. */
export async function fetchCompanyPolicy(
  conn: ControlPlaneConnection,
): Promise<ControlPlaneResult<CompanyPolicyState>> {
  try {
    const headers = await makeAuthHeaders(conn);
    if (headers === null) return signedOut();
    const [policyRes, secretsRes, auditRes] = await Promise.all([
      fetch(orgUrl(conn, "/policy"), { headers, redirect: "error" }),
      fetch(orgUrl(conn, "/secrets"), { headers, redirect: "error" }),
      fetch(orgUrl(conn, "/audit"), { headers, redirect: "error" }),
    ]);
    for (const res of [policyRes, secretsRes, auditRes]) {
      if (!res.ok) return { ok: false, error: httpError(res.status) };
    }
    return {
      ok: true,
      document: (await policyRes.json()) as ManagedPolicyDocument,
      etag: policyRes.headers.get("etag") ?? "",
      version: Number(policyRes.headers.get("x-policy-version") ?? 0),
      secrets:
        ((await secretsRes.json()) as { secrets?: ReadonlyArray<RemoteSecretMeta> }).secrets ?? [],
      auditEntries:
        ((await auditRes.json()) as { entries?: ReadonlyArray<RemoteAuditRow> }).entries ?? [],
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function saveCompanyPolicy(input: {
  readonly conn: ControlPlaneConnection;
  readonly document: ManagedPolicyDocument;
  readonly etag: string;
}): Promise<ControlPlaneResult> {
  try {
    const headers = await makeAuthHeaders(input.conn);
    if (headers === null) return signedOut();
    const res = await fetch(orgUrl(input.conn, "/policy"), {
      method: "PUT",
      headers: { ...headers, "if-match": input.etag },
      body: JSON.stringify(input.document),
      redirect: "error",
    });
    if (res.status === 412) {
      return {
        ok: false,
        conflict: true,
        error: m(msg("Someone saved the policy after you opened it. Reload to see their version.")),
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        error: m(msg("You don't have permission to save this organization's policy.")),
      };
    }
    if (res.status === 401) {
      return {
        ok: false,
        error: m(msg("Sign in again to save this organization's policy.")),
      };
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: unknown };
      const detail =
        typeof body.error === "string" && body.error.trim().length > 0
          ? body.error.trim()
          : httpError(res.status);
      return { ok: false, error: detail };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export type SecretInput =
  | { readonly kind: "encrypted"; readonly name: string; readonly value: string }
  | {
      readonly kind: "reference";
      readonly name: string;
      readonly provider: string;
      readonly reference: string;
    };

export async function saveCompanySecret(
  conn: ControlPlaneConnection,
  secret: SecretInput,
): Promise<ControlPlaneResult> {
  try {
    const headers = await makeAuthHeaders(conn);
    if (headers === null) return signedOut();
    const body =
      secret.kind === "reference"
        ? {
            name: secret.name,
            kind: "reference",
            providerRef: { provider: secret.provider.trim(), reference: secret.reference.trim() },
          }
        : { name: secret.name, kind: "encrypted", value: secret.value };
    const res = await fetch(orgUrl(conn, "/secrets"), {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
    });
    return res.ok ? { ok: true } : { ok: false, error: httpError(res.status) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export async function deleteCompanySecret(
  conn: ControlPlaneConnection,
  name: string,
): Promise<ControlPlaneResult> {
  try {
    const headers = await makeAuthHeaders(conn);
    if (headers === null) return signedOut();
    const res = await fetch(orgUrl(conn, `/secrets?name=${encodeURIComponent(name)}`), {
      method: "DELETE",
      headers,
      redirect: "error",
    });
    return res.ok ? { ok: true } : { ok: false, error: httpError(res.status) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
