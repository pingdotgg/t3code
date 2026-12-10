import { ManagedPolicyDocument, PolicyBadRequest, PolicyHttpApi } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import type {
  CompanyPolicyState,
  ControlPlaneConnection,
  RemoteAuditRow,
} from "./companyPolicy.logic";

export class PolicyControlPlaneError extends Schema.TaggedError<PolicyControlPlaneError>()(
  "PolicyControlPlaneError",
  {
    detail: Schema.String,
    conflict: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const encodePolicyDocument = Schema.encodeEffect(Schema.toCodecJson(ManagedPolicyDocument));
const decodePolicyError = HttpClientResponse.schemaBodyJson(PolicyBadRequest);

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const httpError = (status: number) => m(msg`The policy service answered HTTP ${{ status }}.`);

const isPolicyControlPlaneError = Schema.is(PolicyControlPlaneError);

const mapPolicyError = Effect.fn("companyPolicyState.mapPolicyError")(function* (
  error: unknown,
  savingPolicy: boolean,
) {
  if (isPolicyControlPlaneError(error)) return error;
  const response = HttpClientError.isHttpClientError(error) ? error.response : undefined;
  const status = response?.status;
  if (savingPolicy) {
    if (status === 412) {
      return new PolicyControlPlaneError({
        conflict: true,
        detail: m(
          msg("Someone saved the policy after you opened it. Reload to see their version."),
        ),
      });
    }
    if (status === 403) {
      return new PolicyControlPlaneError({
        detail: m(msg("You don't have permission to save this organization's policy.")),
      });
    }
    if (status === 401) {
      return new PolicyControlPlaneError({
        detail: m(msg("Sign in again to save this organization's policy.")),
      });
    }
    if (response !== undefined) {
      const detail = yield* decodePolicyError(response).pipe(Effect.result);
      if (Result.isSuccess(detail) && detail.success.error.trim()) {
        return new PolicyControlPlaneError({ detail: detail.success.error.trim() });
      }
    }
  }
  return new PolicyControlPlaneError({
    detail: status === undefined ? errorMessage(error) : httpError(status),
  });
});

const withApiClient = Effect.fn("companyPolicyState.withApiClient")(function* <A, E>(
  conn: ControlPlaneConnection,
  savingPolicy: boolean,
  run: (client: HttpApiClient.ForApi<typeof PolicyHttpApi>) => Effect.Effect<A, E>,
) {
  const baseHttpClient = yield* HttpClient.HttpClient;
  return yield* Effect.gen(function* () {
    const rawToken = yield* Effect.tryPromise({
      try: () => conn.getBearerToken(),
      catch: (error) => new PolicyControlPlaneError({ detail: errorMessage(error) }),
    });
    const token = rawToken?.trim();
    if (!token) {
      return yield* new PolicyControlPlaneError({
        detail: m(msg("Sign in to manage this organization.")),
      });
    }
    const client = yield* HttpApiClient.make(PolicyHttpApi, {
      baseUrl: conn.apiUrl,
      transformClient: (client) =>
        HttpClient.mapRequest(HttpClient.filterStatusOk(client), (req) =>
          req.pipe(
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.setHeader("x-actor", "plana-admin-ui"),
          ),
        ),
    });
    return yield* run(client);
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, baseHttpClient),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.catch((error) => mapPolicyError(error, savingPolicy).pipe(Effect.flatMap(Effect.fail))),
  );
});

export const fetchCompanyPolicyEffect = Effect.fn("companyPolicyState.fetchPolicy")(function* (
  conn: ControlPlaneConnection,
) {
  return yield* withApiClient(conn, false, (client) =>
    Effect.gen(function* () {
      const params = { orgId: conn.orgId };
      const [policy, audit] = yield* Effect.all(
        [
          client.orgs.getPolicy({ params, headers: {} }),
          client.orgs.listAuditLog({ params, query: {} }),
        ],
        { concurrency: "unbounded" },
      );
      if (policy.body === undefined) {
        return yield* new PolicyControlPlaneError({ detail: httpError(304) });
      }
      return {
        document: policy.body,
        etag: policy.headers.etag,
        version: policy.headers["x-policy-version"],
        auditEntries: audit.entries,
      } satisfies CompanyPolicyState;
    }),
  );
});

export const saveCompanyPolicyEffect = Effect.fn("companyPolicyState.savePolicy")(
  function* (input: {
    readonly conn: ControlPlaneConnection;
    readonly document: ManagedPolicyDocument;
    readonly etag: string;
    readonly previousAuditEntries?: ReadonlyArray<RemoteAuditRow> | undefined;
  }) {
    return yield* withApiClient(input.conn, true, (client) =>
      Effect.gen(function* () {
        const params = { orgId: input.conn.orgId };
        const payload = yield* encodePolicyDocument(input.document);
        const saved = yield* client.orgs.putPolicy({
          params,
          headers: { "if-match": input.etag },
          payload,
        });
        // Atomically adopt the saved etag/version/document even if the follow-up audit read fails.
        const audit = yield* client.orgs.listAuditLog({ params, query: {} }).pipe(
          Effect.map((response) => response.entries),
          Effect.orElseSucceed(() => input.previousAuditEntries ?? []),
        );
        return {
          document: saved.body.document,
          etag: saved.body.etag,
          version: saved.body.version,
          auditEntries: audit,
        } satisfies CompanyPolicyState;
      }),
    );
  },
);

async function runUnwrapped<A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect.pipe(Effect.provide(FetchHttpClient.layer)));
  if (Exit.isFailure(exit)) {
    throw Cause.squash(exit.cause);
  }
  return exit.value;
}

export function fetchCompanyPolicy(conn: ControlPlaneConnection): Promise<CompanyPolicyState> {
  return runUnwrapped(fetchCompanyPolicyEffect(conn));
}

export function saveCompanyPolicy(input: {
  readonly conn: ControlPlaneConnection;
  readonly document: ManagedPolicyDocument;
  readonly etag: string;
  readonly previousAuditEntries?: ReadonlyArray<RemoteAuditRow> | undefined;
}): Promise<CompanyPolicyState> {
  return runUnwrapped(saveCompanyPolicyEffect(input));
}
