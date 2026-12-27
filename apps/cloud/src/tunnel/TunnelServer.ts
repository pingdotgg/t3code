// oxlint-disable effecttsgo/node-builtin-import -- hands raw upgrade sockets to `ws`.
import type * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import {
  CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES,
  CABRICODE_TUNNEL_MAX_FRAME_BYTES,
  CABRICODE_TUNNEL_PROOF_HEADER,
  CABRICODE_TUNNEL_PROOF_TYP,
  CabriCodeTunnelConnectProofPayload,
} from "@t3tools/contracts/cabricodeTunnel";
import { verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { WebSocketServer, type WebSocket } from "ws";

import * as DpopProofs from "../auth/DpopProofs.ts";
import * as CloudConfig from "../config.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import { refuseUpgrade } from "./refuseUpgrade.ts";
import { Tunnel } from "./Tunnel.ts";
import * as TunnelRegistry from "./TunnelRegistry.ts";

const HEARTBEAT = Duration.seconds(15);

/** Accepts the connections hosts keep open to serve their endpoint. */
export class TunnelServer extends Context.Service<
  TunnelServer,
  {
    readonly upgrade: (
      request: NodeHttp.IncomingMessage,
      socket: NodeStream.Duplex,
      head: Buffer,
    ) => void;
  }
>()("@cabricode/cloud/tunnel/TunnelServer") {}

type Refusal = { readonly status: 401 | 409 | 503; readonly detail: string };

export const layer = Layer.effect(
  TunnelServer,
  Effect.gen(function* () {
    const config = yield* CloudConfig.CloudConfig;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const registry = yield* TunnelRegistry.TunnelRegistry;
    const proofs = yield* DpopProofs.DpopProofs;
    const signature = yield* Signature.Signature;
    const runFork = yield* FiberSet.makeRuntime();
    const sockets = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: CABRICODE_TUNNEL_MAX_FRAME_BYTES,
    });

    const authorize = Effect.fn("TunnelServer.authorize")(function* (
      headers: NodeHttp.IncomingHttpHeaders,
    ) {
      const refuse = (status: Refusal["status"], detail: string) =>
        Effect.fail<Refusal>({ status, detail });
      const credential = /^Bearer (\S+)$/i.exec(headers.authorization ?? "")?.[1];
      const token = headers[CABRICODE_TUNNEL_PROOF_HEADER];
      if (credential === undefined || typeof token !== "string") {
        return yield* refuse(401, "An environment credential and a tunnel proof are required.");
      }
      const link = yield* links.authenticate(credential);
      if (link === null) {
        // A host gives up on a 401, and this one shall come back once the org does.
        if (yield* links.isSuspended({ credential })) {
          return yield* refuse(503, "The organization is suspended.");
        }
        return yield* refuse(401, "The environment is not linked.");
      }
      const verified = yield* verifyRelayJwt(CabriCodeTunnelConnectProofPayload, {
        publicKey: link.publicKey,
        token,
        typ: CABRICODE_TUNNEL_PROOF_TYP,
        issuer: `t3-env:${link.environmentId}`,
        audience: config.publicOrigin,
      }).pipe(Effect.provideService(Signature.Signature, signature), Effect.option);
      const proof = Option.getOrNull(verified);
      if (
        proof === null ||
        proof.sub !== link.environmentId ||
        proof.environmentId !== link.environmentId
      ) {
        return yield* refuse(401, "The tunnel proof is not valid.");
      }
      const { allocation } = link;
      if (
        allocation === null ||
        allocation.releasedAt !== null ||
        allocation.generation !== proof.generation ||
        allocation.tunnelId !== proof.tunnelId ||
        allocation.connectorTokenHash !== proof.connectorTokenHash
      ) {
        return yield* refuse(409, "The connector token was replaced.");
      }
      const unused = yield* proofs.consume({
        thumbprint: `tunnel-connect:${link.id}`,
        jti: proof.jti,
        iat: proof.iat,
        // Past the five minutes and the clock tolerance the signature check allows.
        expiresAtEpochSeconds: proof.iat + 7 * 60,
      });
      if (!unused) return yield* refuse(401, "The tunnel proof was already used.");
      return { link, allocation };
    });

    /** Why the connection must end now, or null while it may go on. */
    const revocation = Effect.fnUntraced(function* (endpointKey: string, generation: number) {
      const link = yield* links.getByEndpointKey(endpointKey);
      if (link === null) {
        return (yield* links.isSuspended({ endpointKey })) ? "suspended" : "revoked";
      }
      const { allocation } = link;
      return allocation?.generation !== generation || allocation.releasedAt !== null
        ? "superseded"
        : null;
    });

    const serve = Effect.fn("TunnelServer.serve")(function* (
      socket: WebSocket,
      link: EnvironmentLinks.ActiveLink,
      { generation, hostname }: { readonly generation: number; readonly hostname: string },
    ) {
      const { endpointKey } = link;
      const tunnel = new Tunnel(socket, generation);
      socket.on("close", () => registry.detach(endpointKey, tunnel));
      if (!registry.attach(endpointKey, tunnel)) return tunnel.close("superseded");
      // Again now that a revocation can find the tunnel: one may have landed during the handshake.
      const revoked = yield* revocation(endpointKey, generation);
      if (revoked) return tunnel.close(revoked);
      tunnel.send({
        type: "welcome",
        hostname,
        heartbeatMs: Duration.toMillis(HEARTBEAT),
        maxFrameBytes: CABRICODE_TUNNEL_MAX_FRAME_BYTES,
        initialWindowBytes: CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES,
      });
      yield* links.markConnected(endpointKey);
      while (socket.readyState === socket.OPEN) {
        tunnel.send({ type: "ping" });
        // The sweep on connecting is only waited for. What names a person keeps visitors out.
        if (yield* sessions.retryPending(link, tunnel)) tunnel.admitVisitors();
        yield* Effect.sleep(HEARTBEAT);
        if (!tunnel.checkAlive()) return tunnel.terminate();
        // Bans, suspensions and removed memberships end a tunnel here.
        const ended = yield* revocation(endpointKey, generation).pipe(
          // A database blip must not drop every machine.
          Effect.catch((error) =>
            Effect.logWarning("Tunnel authorization check failed", error).pipe(Effect.as(null)),
          ),
        );
        if (ended) return tunnel.close(ended);
      }
    });

    return TunnelServer.of({
      upgrade: (request, socket, head) => {
        // Until `ws` takes over, a connection reset would otherwise end the process.
        socket.on("error", () => {});
        runFork(
          authorize(request.headers).pipe(
            Effect.catchTags({
              CloudDbError: (error) =>
                Effect.logError("Tunnel authorization failed", error).pipe(
                  Effect.andThen(
                    Effect.fail<Refusal>({ status: 503, detail: "Try again shortly." }),
                  ),
                ),
            }),
            Effect.matchEffect({
              onFailure: (refusal) => Effect.sync(() => refuseUpgrade(socket, refusal)),
              onSuccess: ({ link, allocation }) =>
                Effect.callback<WebSocket>((resume) => {
                  sockets.handleUpgrade(request, socket, head, (accepted) =>
                    resume(Effect.succeed(accepted)),
                  );
                }).pipe(
                  Effect.flatMap((accepted) =>
                    serve(accepted, link, allocation).pipe(
                      Effect.catch((error) =>
                        Effect.logError("Tunnel failed", error).pipe(
                          Effect.andThen(Effect.sync(() => accepted.terminate())),
                        ),
                      ),
                    ),
                  ),
                ),
            }),
          ),
        );
      },
    });
  }),
);
