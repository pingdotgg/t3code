// The T3 Connect account backup for MCP logins. Callers seal and wrap before calling; only bytes
// the relay cannot open cross this module, and it never writes local state.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { readRelayConnection } from "../../cloud/config.ts";
import { traceRelayRequest } from "../../cloud/traceRelayRequest.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { makeRelayEnvironmentClient } from "../../relay/relayEnvironmentClient.ts";

export class McpAccountBackupError extends Schema.TaggedError<McpAccountBackupError>()(
  "McpAccountBackupError",
  {
    operation: Schema.Literals([
      "publish-wrap-key",
      "upload-wrapped-keys",
      "download-wrapped-key",
      "upload-grant",
      "download-grant",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The MCP login backup request '${this.operation}' failed.`;
  }
}

export interface McpBackupGrant {
  readonly serverKey: string;
  readonly version: number;
  readonly sealed: Uint8Array;
  readonly revoked: boolean;
}

export class McpAccountBackup extends Context.Service<
  McpAccountBackup,
  {
    /** Does nothing when the environment is not linked. */
    readonly publishWrapKey: (publicKey: Uint8Array) => Effect.Effect<void, McpAccountBackupError>;
    /** Returns the environments the relay stored a wrap for. */
    readonly uploadWrappedKeys: (
      wraps: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly wrappedKey: Uint8Array;
      }>,
    ) => Effect.Effect<ReadonlyArray<EnvironmentId>, McpAccountBackupError>;
    /** `undefined` when there is none for this environment, or it is not linked. */
    readonly downloadWrappedKey: Effect.Effect<Uint8Array | undefined, McpAccountBackupError>;
    /** `stale` when the relay already holds this version or a newer one. */
    readonly uploadGrant: (
      grant: McpBackupGrant,
    ) => Effect.Effect<"stored" | "stale" | "not-linked", McpAccountBackupError>;
    /** `undefined` when there is no backup, or the environment is not linked. */
    readonly downloadGrant: (serverKey: string) => Effect.Effect<
      | (McpBackupGrant & {
          readonly environmentId: EnvironmentId;
          readonly updatedAt: string;
        })
      | undefined,
      McpAccountBackupError
    >;
  }
>()("t3/mcp/loginSync/McpAccountBackup") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const httpClient = yield* HttpClient.HttpClient;

  // Calls the relay with this environment's credential; `undefined` when it has none. Untraced:
  // each caller already has its own span.
  const call = Effect.fnUntraced(
    function* <A, E>(
      _operation: McpAccountBackupError["operation"],
      run: (
        client: Effect.Success<ReturnType<typeof makeRelayEnvironmentClient>>,
        environmentId: EnvironmentId,
      ) => Effect.Effect<A, E>,
    ) {
      const connection = yield* readRelayConnection.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      );
      if (connection === null) return undefined;
      const client = yield* makeRelayEnvironmentClient(connection).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      return yield* run(client, yield* environment.getEnvironmentId);
    },
    (effect, operation) =>
      effect.pipe(
        // A redirect must not carry the credential somewhere else.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("10 seconds"),
        Effect.mapError((cause) => new McpAccountBackupError({ operation, cause })),
        traceRelayRequest,
      ),
  );

  const decodeBytes = (operation: McpAccountBackupError["operation"], text: string) =>
    Effect.fromResult(Base64.decode(text)).pipe(
      Effect.mapError((cause) => new McpAccountBackupError({ operation, cause })),
    );

  return McpAccountBackup.of({
    publishWrapKey: Effect.fn("McpAccountBackup.publishWrapKey")(function* (publicKey) {
      yield* call("publish-wrap-key", (client, environmentId) =>
        client.server.putLoginSyncWrapKey({
          params: { environmentId },
          payload: { publicKey: Base64.encode(publicKey) },
        }),
      );
    }),

    uploadWrappedKeys: Effect.fn("McpAccountBackup.uploadWrappedKeys")(function* (wraps) {
      const response = yield* call("upload-wrapped-keys", (client, environmentId) =>
        client.server.putLoginSyncWrappedKeys({
          params: { environmentId },
          payload: {
            wraps: wraps.map((wrap) => ({
              environmentId: wrap.environmentId,
              wrappedKey: Base64.encode(wrap.wrappedKey),
            })),
          },
        }),
      );
      return response?.stored ?? [];
    }),

    downloadWrappedKey: Effect.gen(function* () {
      const response = yield* call("download-wrapped-key", (client, environmentId) =>
        client.server
          .getLoginSyncWrappedKey({ params: { environmentId } })
          .pipe(Effect.catchTags({ NotFound: () => Effect.undefined })),
      );
      return response && (yield* decodeBytes("download-wrapped-key", response.wrappedKey));
    }).pipe(Effect.withSpan("McpAccountBackup.downloadWrappedKey")),

    uploadGrant: Effect.fn("McpAccountBackup.uploadGrant")(function* (grant) {
      const result = yield* call("upload-grant", (client, environmentId) =>
        client.server
          .putLoginSyncGrant({
            params: { environmentId },
            payload: {
              serverKey: grant.serverKey,
              version: grant.version,
              ciphertext: Base64.encode(grant.sealed),
              revoked: grant.revoked,
            },
          })
          .pipe(
            Effect.as("stored" as const),
            Effect.catchTags({ Conflict: () => Effect.succeed("stale" as const) }),
          ),
      );
      return result ?? "not-linked";
    }),

    downloadGrant: Effect.fn("McpAccountBackup.downloadGrant")(function* (serverKey) {
      const record = yield* call("download-grant", (client, environmentId) =>
        client.server
          .getLoginSyncGrant({ params: { environmentId, serverKey } })
          .pipe(Effect.catchTags({ NotFound: () => Effect.undefined })),
      );
      if (!record) return undefined;
      const { ciphertext, ...grant } = record;
      return { ...grant, sealed: yield* decodeBytes("download-grant", ciphertext) };
    }),
  });
});

export const layer = Layer.effect(McpAccountBackup, make);
