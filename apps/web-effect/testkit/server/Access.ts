import {
  AuthAccessStreamError,
  type AuthAccessSnapshot,
  type AuthClientSession,
  type AuthConnectDevice,
  type AuthPairingLink,
  AuthEnvironmentScopes,
  AuthMcpClientAccess,
  AuthStandardClientScopes,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { endpoints, json, serve, type ServerContext } from "./Context.ts";

/** Who else this server has let in. */
export interface AccessOptions {
  /** Other clients' sessions; only this browser's unless set. */
  readonly clients?: ReadonlyArray<AuthClientSession>;
  /** Pairing tokens issued before the story, which a browser can pair with. */
  readonly pairingTokens?: ReadonlyArray<string>;
  /** The agent asking to sign in over MCP, as it registered; Claude Code unless set. */
  readonly mcpClientName?: string;
  /** T3 Connect devices the server let in before the story. */
  readonly connectDevices?: ReadonlyArray<AuthConnectDevice>;
  /** Pairing links the server issued before the story, such as a T3 Connect device's request. */
  readonly pairingLinks?: ReadonlyArray<AuthPairingLink>;
  /** How many access reads fail before one is answered, as a host whose access store errors. */
  readonly readFailures?: number;
}

/** A T3 Connect device the server let in at `approvedAt` (ISO), named by its label. */
export const connectDevice = (
  thumbprint: string,
  label: string,
  approvedAt: string,
): AuthConnectDevice => ({
  proofKeyThumbprint: thumbprint,
  verificationCode: "ABC-123",
  client: { label, deviceType: "tablet" },
  approvedAt: DateTime.makeUnsafe(approvedAt),
});

const ISSUED_AT = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
const EXPIRES_AT = DateTime.makeUnsafe("2026-12-27T00:00:00.000Z");

/** A T3 Connect device waiting for approval, showing `code`, named by its label. */
export const connectRequest = (id: string, label: string, code: string): AuthPairingLink => ({
  id,
  scopes: [],
  subject: "connect-device",
  createdAt: ISSUED_AT,
  expiresAt: EXPIRES_AT,
  connectDeviceRequest: { verificationCode: code, client: { label, deviceType: "mobile" } },
});

/** A client's session, connected unless the story says otherwise. */
export const clientSession = (
  sessionId: string,
  label: string,
  overrides: Partial<AuthClientSession> = {},
): AuthClientSession => ({
  sessionId: AuthSessionId.make(sessionId),
  subject: sessionId,
  scopes: [],
  method: "bearer-access-token",
  client: { label, deviceType: "tablet" },
  issuedAt: ISSUED_AT,
  expiresAt: EXPIRES_AT,
  lastConnectedAt: ISSUED_AT,
  connected: true,
  current: false,
  ...overrides,
});

const decodePairingRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ label: Schema.optional(Schema.String), scopes: AuthEnvironmentScopes }),
  ),
);
const decodeId = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.optional(Schema.String) })),
);
const decodeSessionId = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ sessionId: Schema.String })),
);
const decodeProofKey = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ proofKeyThumbprint: Schema.String })),
);
const decodeBrowserSession = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);
const decodeApproval = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ redirect_uri: Schema.optional(Schema.String) })),
);

/**
 * The server's pairing links and client sessions, streamed whole on every change: a pairing link
 * is created and revoked over HTTP, and other clients are revoked one by one or all together.
 */
export const install = (ctx: ServerContext, options: AccessOptions = {}) => {
  let revision = 0;
  let snapshot: AuthAccessSnapshot = {
    pairingLinks: options.pairingLinks ?? [],
    clientSessions: [
      clientSession("this-browser", "This browser", {
        current: true,
        method: "browser-session-cookie",
        client: { deviceType: "desktop" },
      }),
      ...(options.clients ?? []),
    ],
    connectDevices: options.connectDevices ?? [],
  };
  let readFailures = options.readFailures ?? 0;
  const stream = subscription(
    ctx.host,
    WS_METHODS.subscribeAuthAccess,
    () => [{ version: 1, revision, type: "snapshot", payload: snapshot }],
    () => {
      if (readFailures === 0) return undefined;
      readFailures -= 1;
      return new AuthAccessStreamError({ message: "The access store is unavailable." });
    },
  );
  const change = (next: AuthAccessSnapshot) => {
    snapshot = next;
    revision += 1;
    stream.push([{ version: 1, revision, type: "snapshot", payload: snapshot }]);
  };
  // Tokens a browser can still pair with: each works once, as the server's one-time tokens do.
  const unspent = new Set(options.pairingTokens ?? []);
  let links = 0;
  const pairings = serve(ctx, endpoints.auth.endpoints.pairingCredential, ({ body }) => {
    const request = decodePairingRequest(body ?? "{}");
    const id = `link-${ctx.idPrefix}-${++links}`;
    const label = request.label === undefined ? {} : { label: request.label };
    change({
      ...snapshot,
      pairingLinks: [
        ...snapshot.pairingLinks,
        {
          id,
          scopes: request.scopes,
          subject: "pairing",
          ...label,
          createdAt: ISSUED_AT,
          expiresAt: EXPIRES_AT,
        },
      ],
    });
    const credential = `code-pairing-${links}`;
    unspent.add(credential);
    return Effect.succeed({ id, credential, expiresAt: EXPIRES_AT, ...label });
  });
  serve(ctx, endpoints.auth.endpoints.revokePairingLink, ({ body }) => {
    const { id } = decodeId(body ?? "{}");
    change({ ...snapshot, pairingLinks: snapshot.pairingLinks.filter((link) => link.id !== id) });
    return Effect.succeed({ revoked: true });
  });
  // Revoking a session bound to a device key ends every session of that key, as the server does.
  const clientRevokes = serve(ctx, endpoints.auth.endpoints.revokeClient, ({ body }) => {
    const { sessionId } = decodeSessionId(body ?? "{}");
    const target = snapshot.clientSessions.find((session) => session.sessionId === sessionId);
    const key = target?.proofKeyThumbprint;
    change({
      ...snapshot,
      clientSessions: snapshot.clientSessions.filter((session) =>
        key === undefined ? session.sessionId !== sessionId : session.proofKeyThumbprint !== key,
      ),
    });
    return Effect.succeed({ revoked: target !== undefined });
  });
  const deviceRevokes = serve(ctx, endpoints.auth.endpoints.revokeConnectDevice, ({ body }) => {
    const { proofKeyThumbprint } = decodeProofKey(body ?? "{}");
    const listed = (snapshot.connectDevices ?? []).some(
      (device) => device.proofKeyThumbprint === proofKeyThumbprint,
    );
    change({
      ...snapshot,
      clientSessions: snapshot.clientSessions.filter(
        (session) => session.proofKeyThumbprint !== proofKeyThumbprint,
      ),
      connectDevices: (snapshot.connectDevices ?? []).filter(
        (device) => device.proofKeyThumbprint !== proofKeyThumbprint,
      ),
    });
    return Effect.succeed({ revoked: listed });
  });
  const othersRevokes = serve(ctx, endpoints.auth.endpoints.revokeOtherClients, () => {
    const kept = snapshot.clientSessions.filter((session) => session.current);
    // The server spares only the device whose key signed the asking session.
    const keptKeys = new Set(kept.flatMap(({ proofKeyThumbprint: key }) => key ?? []));
    const devices = snapshot.connectDevices ?? [];
    const keptDevices = devices.filter((device) => keptKeys.has(device.proofKeyThumbprint));
    const revokedCount =
      snapshot.clientSessions.length - kept.length + devices.length - keptDevices.length;
    change({ ...snapshot, clientSessions: kept, connectDevices: keptDevices });
    return Effect.succeed({ revokedCount });
  });
  const browserPairings = serve(ctx, endpoints.auth.endpoints.browserSession, ({ body }) => {
    const { credential } = decodeBrowserSession(body ?? "{}");
    if (!unspent.delete(credential)) {
      return Effect.succeed(
        json(
          EnvironmentAuthInvalidError,
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: `trace-${ctx.idPrefix}`,
          }),
          { status: 401 },
        ),
      );
    }
    ctx.host.setSessionOverride(null);
    return Effect.succeed({
      authenticated: true as const,
      scopes: AuthStandardClientScopes,
      sessionMethod: "browser-session-cookie" as const,
      expiresAt: EXPIRES_AT,
    });
  });
  // This browser's owner session holds every scope, so every access level approves in one click.
  const mcpApprovals = serve(ctx, endpoints.mcpOAuth.endpoints.approval, ({ body }) => {
    const request = decodeApproval(body ?? "{}");
    return Effect.succeed({
      clientName: options.mcpClientName ?? "Claude Code",
      redirectHost: new URL(request.redirect_uri ?? "http://127.0.0.1:43123/callback").host,
      environmentHost: new URL(ctx.host.httpBaseUrl).host,
      csrfToken: `csrf-${ctx.idPrefix}`,
      oneClickAccess: AuthMcpClientAccess.literals,
    });
  });
  /** A T3 Connect device joins, as when the host lets one in without asking. */
  const connect = (device: AuthConnectDevice) =>
    Effect.sync(() =>
      change({ ...snapshot, connectDevices: [...(snapshot.connectDevices ?? []), device] }),
    );
  return {
    pairings,
    clientRevokes,
    deviceRevokes,
    othersRevokes,
    browserPairings,
    mcpApprovals,
    connect,
    current: () => snapshot,
  };
};

export type FakeAccess = ReturnType<typeof install>;
