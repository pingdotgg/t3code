import { settingsHoldCredential } from "@t3tools/client-runtime/settings-credentials";
import { ManagedPolicyDocument } from "@t3tools/contracts";
import {
  PolicyHttpApi,
  PolicyBadRequest,
  PutSecretPayload,
  type SecretMetadata,
  type AuditLogEntry,
} from "@t3tools/contracts/plana-policy";
import {
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { ManagedSettingRef } from "../components/settings/managedPolicyEdit.logic";
import { m } from "../i18n/messages";
import { CLIENT_SETTING_ADMIN, SERVER_SETTING_ADMIN } from "./policyAdminSettings";

const SETTING_BY_ROW = new Map<string, ManagedSettingRef>([
  ...Object.entries(SERVER_SETTING_ADMIN).map(
    ([key, rowId]) => [rowId, { scope: "server", key }] as const,
  ),
  ...Object.entries(CLIENT_SETTING_ADMIN).map(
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

export type RemoteSecretMeta = SecretMetadata;
export type RemoteAuditRow = AuditLogEntry;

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

const encodePolicyDocument = Schema.encodeEffect(Schema.toCodecJson(ManagedPolicyDocument));
const decodeSecretPayload = Schema.decodeUnknownEffect(PutSecretPayload);
const decodePolicyError = HttpClientResponse.schemaBodyJson(PolicyBadRequest);

// Promise boundary for the admin UI; auth and redirect options apply to every generated request.
async function policyRequest<A extends object, E>(
  conn: ControlPlaneConnection,
  request: (client: HttpApiClient.ForApi<typeof PolicyHttpApi>) => Effect.Effect<A, E>,
  savingPolicy = false,
): Promise<ControlPlaneResult<A>> {
  try {
    const token = (await conn.getBearerToken())?.trim();
    if (!token) return signedOut();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpApiClient.make(PolicyHttpApi, {
          baseUrl: conn.apiUrl,
          // Keep HTTP status failures available even when a proxy returns a non-JSON error body.
          transformClient: (client) =>
            HttpClient.mapRequest(HttpClient.filterStatusOk(client), (request) =>
              request.pipe(
                HttpClientRequest.bearerToken(token),
                HttpClientRequest.setHeader("content-type", "application/json"),
                HttpClientRequest.setHeader("x-actor", "plana-admin-ui"),
              ),
            ),
        });
        return yield* request(client);
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.result,
      ),
    );
    if (Result.isSuccess(result)) return { ok: true, ...result.success };
    const error = result.failure;
    const response = HttpClientError.isHttpClientError(error) ? error.response : undefined;
    const status = response?.status;
    if (savingPolicy) {
      if (status === 412)
        return {
          ok: false,
          conflict: true,
          error: m(
            msg("Someone saved the policy after you opened it. Reload to see their version."),
          ),
        };
      if (status === 403)
        return {
          ok: false,
          error: m(msg("You don't have permission to save this organization's policy.")),
        };
      if (status === 401)
        return {
          ok: false,
          error: m(msg("Sign in again to save this organization's policy.")),
        };
      if (response !== undefined) {
        const detail = await Effect.runPromise(decodePolicyError(response).pipe(Effect.result));
        if (Result.isSuccess(detail) && detail.success.error.trim()) {
          return { ok: false, error: detail.success.error.trim() };
        }
      }
    }
    return { ok: false, error: status === undefined ? errorMessage(error) : httpError(status) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/** The organization's policy (the service creates it from the starting policy), secrets, and audit log. */
export function fetchCompanyPolicy(
  conn: ControlPlaneConnection,
): Promise<ControlPlaneResult<CompanyPolicyState>> {
  return policyRequest(conn, (client) =>
    Effect.gen(function* () {
      const params = { orgId: conn.orgId };
      const [policy, secrets, audit] = yield* Effect.all(
        [
          client.orgs.getPolicy({ params, headers: {} }),
          client.orgs.listSecrets({ params }),
          client.orgs.listAuditLog({ params, query: {} }),
        ],
        { concurrency: "unbounded" },
      );
      // An unconditional admin read must return a document, never a cache-only 304.
      if (policy.body === undefined) return yield* Effect.fail(httpError(304));
      return {
        document: policy.body,
        etag: policy.headers.etag,
        version: policy.headers["x-policy-version"],
        secrets: secrets.secrets,
        auditEntries: audit.entries,
      };
    }),
  );
}

export function saveCompanyPolicy(input: {
  readonly conn: ControlPlaneConnection;
  readonly document: ManagedPolicyDocument;
  readonly etag: string;
}): Promise<ControlPlaneResult> {
  return policyRequest(
    input.conn,
    (client) =>
      Effect.gen(function* () {
        const payload = yield* encodePolicyDocument(input.document);
        yield* client.orgs.putPolicy({
          params: { orgId: input.conn.orgId },
          headers: { "if-match": input.etag },
          payload,
        });
        return {};
      }),
    true,
  );
}

export type SecretInput =
  | { readonly kind: "encrypted"; readonly name: string; readonly value: string }
  | {
      readonly kind: "reference";
      readonly name: string;
      readonly provider: string;
      readonly reference: string;
    };

export function saveCompanySecret(
  conn: ControlPlaneConnection,
  secret: SecretInput,
): Promise<ControlPlaneResult> {
  return policyRequest(conn, (client) =>
    Effect.gen(function* () {
      const payload = yield* decodeSecretPayload(
        secret.kind === "reference"
          ? {
              name: secret.name,
              kind: "reference",
              providerRef: { provider: secret.provider.trim(), reference: secret.reference.trim() },
            }
          : { name: secret.name, kind: "encrypted", value: secret.value },
      );
      yield* client.orgs.putSecret({ params: { orgId: conn.orgId }, payload });
      return {};
    }),
  );
}

export function deleteCompanySecret(
  conn: ControlPlaneConnection,
  name: string,
): Promise<ControlPlaneResult> {
  return policyRequest(conn, (client) =>
    client.orgs
      .deleteSecret({
        params: { orgId: conn.orgId },
        query: { name },
      })
      .pipe(Effect.as({})),
  );
}
