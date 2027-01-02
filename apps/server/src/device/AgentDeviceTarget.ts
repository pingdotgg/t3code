import { ensureDeviceDirectory } from "./DeviceDirectory.ts";
import { DeviceOperationError } from "@t3tools/contracts/device";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { AgentDaemonEndpoint } from "./DeviceHost.ts";
import { boundDiagnostics } from "./DeviceHubOperations.ts";

const encodeEndpoint = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      daemonBaseUrl: Schema.String,
      daemonAuthToken: Schema.String,
      stateDir: Schema.optionalKey(Schema.String),
    }),
  ),
);

const key = Effect.fn("AgentDeviceTarget.key")(function* (value: string) {
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(value))
    .pipe(Effect.orDie);
  return Hex.encode(digest).slice(0, 24);
});

/**
 * A stable file per host lets forwarded endpoints change without retargeting
 * other commands. Hosts with a daemon per device get a file per device.
 */
export const agentDeviceConfigPath = (
  stateDir: string,
  hostId: string,
  path: Path.Path,
  deviceId?: string,
) =>
  key(deviceId === undefined ? hostId : JSON.stringify([hostId, deviceId])).pipe(
    Effect.map((hash) => path.join(stateDir, "device", "hosts", `${hash}.json`)),
  );

export const agentDeviceSession = (threadId: string, hostId: string, deviceId: string) =>
  key(JSON.stringify([threadId, hostId, deviceId])).pipe(Effect.map((hash) => `t3-${hash}`));

export const writeAgentDeviceConfig = Effect.fn("AgentDeviceTarget.writeConfig")(function* (
  stateDir: string,
  file: string,
  endpoint: AgentDaemonEndpoint & { readonly stateDir?: string | undefined },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* ensureDeviceDirectory(stateDir, path.dirname(file));
  const content = yield* encodeEndpoint({
    daemonBaseUrl: endpoint.baseUrl,
    daemonAuthToken: endpoint.token,
    ...(endpoint.stateDir === undefined ? {} : { stateDir: endpoint.stateDir }),
  });
  if ((yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))) === content) return;
  yield* Effect.acquireUseRelease(
    fs.makeTempDirectory({ directory: path.dirname(file), prefix: ".endpoint-" }),
    (tempDir) =>
      Effect.gen(function* () {
        const temporary = path.join(tempDir, "config.tmp");
        yield* fs.writeFileString(temporary, content, { mode: 0o600 });
        yield* fs.rename(temporary, file);
      }),
    (tempDir) => fs.remove(tempDir, { recursive: true, force: true }).pipe(Effect.ignore),
  );
});

const AgentCloseResult = Schema.Union([
  Schema.Struct({ result: Schema.Struct({ ok: Schema.Literal(true) }) }),
  Schema.Struct({
    error: Schema.Struct({
      data: Schema.Struct({ code: Schema.Literal("SESSION_NOT_FOUND") }),
    }),
  }),
  Schema.Struct({
    error: Schema.Struct({
      message: Schema.String,
      code: Schema.optionalKey(Schema.Unknown),
      data: Schema.optionalKey(Schema.Unknown),
    }),
  }),
]);

const CLOSE_TIMEOUT_SECONDS = 15;

export class AgentDeviceCloseError extends Schema.TaggedError<AgentDeviceCloseError>()(
  "AgentDeviceCloseError",
  {
    session: Schema.String,
    reason: Schema.Literals(["refused", "timeout"]),
    diagnostics: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.reason === "timeout"
      ? `Device close timed out: agent-device did not answer within ${CLOSE_TIMEOUT_SECONDS} seconds and may still be closing its session. Call device_close again.`
      : `Device close failed: agent-device could not close its session.\n\n${this.diagnostics ?? ""}`.trimEnd();
  }
}

export const isAgentDeviceCloseError = Schema.is(AgentDeviceCloseError);

/** Ends an agent-device session on a running daemon; an already-released session succeeds. */
export const releaseAgentDeviceSession =
  (http: HttpClient.HttpClient, endpoint: AgentDaemonEndpoint) => (session: string) =>
    HttpClientRequest.post(`${endpoint.baseUrl}/rpc`).pipe(
      HttpClientRequest.bearerToken(endpoint.token),
      HttpClientRequest.bodyJson({
        jsonrpc: "2.0",
        id: session,
        method: "agent_device.command",
        params: { command: "close", session, positionals: [], flags: {} },
      }),
      Effect.flatMap((request) => http.pipe(HttpClient.withScope).execute(request)),
      // agent-device answers a refusal with HTTP 500 and an already-released session with 404.
      Effect.flatMap(HttpClientResponse.schemaBodyJson(AgentCloseResult)),
      Effect.scoped,
      Effect.timeout(Duration.seconds(CLOSE_TIMEOUT_SECONDS)),
      Effect.flatMap((body) =>
        "error" in body && "message" in body.error
          ? new AgentDeviceCloseError({
              session,
              reason: "refused",
              diagnostics: boundDiagnostics(body.error.message),
              // Schema.Defect sends an Error's name and message only, so code and data stay here.
              cause: Object.assign(new Error(body.error.message), {
                code: body.error.code,
                data: body.error.data,
              }),
            })
          : Effect.void,
      ),
      Effect.mapError((error) => {
        const cause = Cause.isTimeoutError(error)
          ? new AgentDeviceCloseError({ session, reason: "timeout", cause: error })
          : error;
        return new DeviceOperationError({
          operation: "close",
          reason: isAgentDeviceCloseError(cause) ? "command_failed" : "request_failed",
          cause,
        });
      }),
    );
