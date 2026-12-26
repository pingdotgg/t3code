import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  TEAM_MACHINE_ONBOARD_ROUTE,
  TeamMachineOnboardResponse,
} from "@t3tools/contracts/teamMesh";
import { buildTailscaleHttpsBaseUrl, readTailscaleStatus } from "@t3tools/tailscale";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Socket from "effect/socket/Socket";

import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";
import { TunnelEnvelope } from "../t4/team/MachineTunnelHub.ts";

const decodeOnboardResponse = Schema.decodeUnknownEffect(TeamMachineOnboardResponse);
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(TunnelEnvelope));
const encodeEnvelope = Schema.encodeSync(Schema.fromJsonString(TunnelEnvelope));

class TeamCliError extends Schema.TaggedError<TeamCliError>()("TeamCliError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const runOutboundTunnel = Effect.fn("cli.team.runOutboundTunnel")(function* (input: {
  readonly tunnelUrl: string;
  readonly environmentId: string;
  readonly tunnelToken: string;
  readonly localBaseUrl: string;
}) {
  const httpClient = yield* HttpClient.HttpClient;
  const connectUrl = new URL(input.tunnelUrl);
  connectUrl.searchParams.set("environmentId", input.environmentId);

  yield* Console.log(`Opening outbound team tunnel to ${connectUrl.origin}…`);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const socket = yield* Socket.makeWebSocket(connectUrl.toString(), {
        openTimeout: "15 seconds",
        headers: { authorization: `Bearer ${input.tunnelToken}` },
      }).pipe(Effect.provide(upstreamWebSocketConstructor));

      const writer = yield* socket.writer;
      const { pull } = yield* socket.reader;
      const send = (envelope: TunnelEnvelope) => writer.write(encodeEnvelope(envelope));

      yield* Console.log("Connected to team hub tunnel. Press Ctrl+C to disconnect.");

      const decoder = new TextDecoder();
      const activeSockets = new Map<
        string,
        { readonly write: (bytes: Uint8Array) => Effect.Effect<void, Socket.SocketError> }
      >();

      while (true) {
        const chunks = yield* pull;
        for (const chunk of chunks) {
          const text = typeof chunk === "string" ? chunk : decoder.decode(chunk);
          const parsed = decodeEnvelope(text);
          if (Option.isNone(parsed)) continue;
          const envelope = parsed.value;
          if (envelope.type === "ping") {
            yield* send({ type: "pong" }).pipe(Effect.ignore);
            continue;
          }
          if (envelope.type === "http_request") {
            const targetUrl = `${input.localBaseUrl.replace(/\/+$/u, "")}${envelope.path}`;
            yield* Effect.gen(function* () {
              const req = HttpClientRequest.make(envelope.method as "GET")(targetUrl).pipe(
                HttpClientRequest.setHeaders(envelope.headers),
                envelope.bodyBase64 !== undefined
                  ? HttpClientRequest.bodyUint8Array(Buffer.from(envelope.bodyBase64, "base64"))
                  : (self) => self,
              );
              const res = yield* httpClient.execute(req);
              const bytes = yield* res.arrayBuffer;
              const headers: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers)) {
                if (v !== undefined) headers[k] = v;
              }
              yield* send({
                type: "http_response",
                id: envelope.id,
                status: res.status,
                headers,
                bodyBase64: Buffer.from(bytes).toString("base64"),
              });
            }).pipe(
              Effect.catch((cause) =>
                send({
                  type: "http_response",
                  id: envelope.id,
                  status: 502,
                  headers: { "content-type": "text/plain" },
                  bodyBase64: Buffer.from(`Local forward failed: ${String(cause)}`).toString(
                    "base64",
                  ),
                }).pipe(Effect.ignore),
              ),
              Effect.forkScoped,
            );
            continue;
          }
          if (envelope.type === "ws_open") {
            const wsUrl = `${input.localBaseUrl.replace(/^http/u, "ws").replace(/\/+$/u, "")}${envelope.path}`;
            yield* Effect.gen(function* () {
              const localWs = yield* Socket.makeWebSocket(wsUrl, {
                openTimeout: "10 seconds",
                ...(envelope.protocols.length > 0 ? { protocols: [...envelope.protocols] } : {}),
                headers: envelope.headers,
              }).pipe(Effect.provide(upstreamWebSocketConstructor));
              const localWriter = yield* localWs.writer;
              const localReader = yield* localWs.reader;
              activeSockets.set(envelope.id, {
                write: (bytes) => localWriter.write(bytes),
              });
              yield* send({ type: "ws_opened", id: envelope.id });
              const encoder = new TextEncoder();
              while (true) {
                const localChunks = yield* localReader.pull;
                for (const localChunk of localChunks) {
                  const bytes =
                    typeof localChunk === "string" ? encoder.encode(localChunk) : localChunk;
                  yield* send({
                    type: "ws_data",
                    id: envelope.id,
                    dataBase64: Buffer.from(bytes).toString("base64"),
                  });
                }
              }
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  activeSockets.delete(envelope.id);
                }).pipe(
                  Effect.andThen(send({ type: "ws_close", id: envelope.id }).pipe(Effect.ignore)),
                ),
              ),
              Effect.ignoreCause,
              Effect.forkScoped,
            );
            continue;
          }
          if (envelope.type === "ws_data") {
            const active = activeSockets.get(envelope.id);
            if (active !== undefined) {
              yield* active.write(Buffer.from(envelope.dataBase64, "base64")).pipe(Effect.ignore);
            }
          }
        }
      }
    }),
  );
});

const joinMachineCommand = Command.make(
  "join-machine",
  {
    hubUrl: Argument.String("hub-url").pipe(
      Argument.withDescription("Public URL of the T4 team hub (e.g. https://hub.tailnet.ts.net)."),
    ),
    token: Flag.String("token").pipe(
      Flag.withDescription("One-time machine onboarding token from Company → Machines."),
    ),
    localUrl: Flag.String("local-url").pipe(
      Flag.withDefault("http://127.0.0.1:3773"),
      Flag.withDescription("Local URL of the running T4 server on this machine."),
    ),
    pairingCode: Flag.optional(
      Flag.String("pairing-code").pipe(
        Flag.withDescription("Optional peer-link pairing code for direct Tailscale hub linking."),
      ),
    ),
    tunnel: Flag.Boolean("tunnel").pipe(
      Flag.withDefault(true),
      Flag.withDescription(
        "Open an outbound reverse tunnel if not directly reachable from the hub.",
      ),
    ),
  },
  Effect.fn("cli.team.joinMachine")(function* ({ hubUrl, token, localUrl, pairingCode, tunnel }) {
    const httpClient = yield* HttpClient.HttpClient;
    const descriptorUrl = new URL("/.well-known/t3/environment", localUrl).toString();
    const descriptor = yield* httpClient.get(descriptorUrl).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
      Effect.timeout(Duration.seconds(5)),
      Effect.mapError(
        (cause) =>
          new TeamCliError({
            message: `Could not reach a running T4 server at ${localUrl}. Start T4 first and try again.`,
            cause,
          }),
      ),
    );

    const tsStatus = yield* readTailscaleStatus.pipe(Effect.option);
    const advertisedUrls: Array<string> = [];
    if (Option.isSome(tsStatus) && tsStatus.value.running === true) {
      if (tsStatus.value.magicDnsName !== null) {
        advertisedUrls.push(
          buildTailscaleHttpsBaseUrl({ magicDnsName: tsStatus.value.magicDnsName }).replace(
            /\/+$/u,
            "",
          ),
        );
      }
      const localPort = new URL(localUrl).port || "3773";
      for (const ip of tsStatus.value.tailnetIpv4Addresses) {
        advertisedUrls.push(`http://${ip}:${localPort}`);
      }
    }

    const onboardUrl = `${hubUrl.replace(/\/+$/u, "")}${TEAM_MACHINE_ONBOARD_ROUTE}`;
    const payload = {
      token,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      urls: advertisedUrls,
      ...(Option.isSome(pairingCode) ? { peerPairingCode: pairingCode.value } : {}),
      requestTunnel: tunnel,
    };

    const response = yield* HttpClientRequest.post(onboardUrl).pipe(
      HttpClientRequest.bodyJsonUnsafe(payload),
      (req) => httpClient.execute(req),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((res) => res.json),
      Effect.flatMap(decodeOnboardResponse),
      Effect.mapError(
        (cause) =>
          new TeamCliError({
            message: `Failed to register machine with team hub at ${hubUrl}.`,
            cause,
          }),
      ),
    );

    yield* Console.log(
      `Joined "${descriptor.label}" (${descriptor.environmentId}) to team hub ${hubUrl}.`,
    );

    if (response.tunnelUrl !== undefined && response.tunnelToken !== undefined) {
      return yield* runOutboundTunnel({
        tunnelUrl: response.tunnelUrl,
        environmentId: descriptor.environmentId,
        tunnelToken: response.tunnelToken,
        localBaseUrl: localUrl,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new TeamCliError({
              message: "Team hub tunnel disconnected.",
              cause,
            }),
        ),
      );
    }
  }),
).pipe(
  Command.withDescription(
    "Onboard this machine to a T4 team hub over Tailscale or an outbound reverse tunnel.",
  ),
);

export const teamCommand = Command.make("team").pipe(
  Command.withDescription("Join and manage machines on a T4 multiplayer team hub."),
  Command.withSubcommands([joinMachineCommand]),
);
