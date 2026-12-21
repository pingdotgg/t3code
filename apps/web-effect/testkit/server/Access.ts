import {
  type AuthAccessSnapshot,
  type AuthClientSession,
  AuthEnvironmentScopes,
  AuthPairingCredentialResult,
  AuthSessionId,
  WS_METHODS,
} from "@t3tools/contracts";
import { subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ServerContext } from "./Context.ts";

/** Who else this server has let in. */
export interface AccessOptions {
  /** Other clients' sessions; only this browser's unless set. */
  readonly clients?: ReadonlyArray<AuthClientSession>;
}

const ISSUED_AT = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
const EXPIRES_AT = DateTime.makeUnsafe("2026-12-27T00:00:00.000Z");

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
const encodeCredential = Schema.encodeSync(Schema.toCodecJson(AuthPairingCredentialResult));

/**
 * The server's pairing links and client sessions, streamed whole on every change: a pairing link
 * is created and revoked over HTTP, and other clients are revoked one by one or all together.
 */
export const install = (ctx: ServerContext, options: AccessOptions = {}) => {
  let revision = 0;
  let snapshot: AuthAccessSnapshot = {
    pairingLinks: [],
    clientSessions: [
      clientSession("this-browser", "This browser", {
        current: true,
        method: "browser-session-cookie",
        client: { deviceType: "desktop" },
      }),
      ...(options.clients ?? []),
    ],
    connectDevices: [],
  };
  const stream = subscription(ctx.host, WS_METHODS.subscribeAuthAccess, () => [
    { version: 1, revision, type: "snapshot", payload: snapshot },
  ]);
  const change = (next: AuthAccessSnapshot) => {
    snapshot = next;
    revision += 1;
    stream.push([{ version: 1, revision, type: "snapshot", payload: snapshot }]);
  };
  let links = 0;
  const pairings = ctx.route("/api/auth/pairing-token", ({ body }) => {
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
    return Effect.succeed(
      Response.json(
        encodeCredential({
          id,
          credential: `code-pairing-${links}`,
          expiresAt: EXPIRES_AT,
          ...label,
        }),
      ),
    );
  });
  ctx.route("/api/auth/pairing-links/revoke", ({ body }) => {
    const { id } = decodeId(body ?? "{}");
    change({ ...snapshot, pairingLinks: snapshot.pairingLinks.filter((link) => link.id !== id) });
    return Effect.succeed(Response.json({ revoked: true }));
  });
  const othersRevokes = ctx.route("/api/auth/clients/revoke-others", () => {
    change({
      ...snapshot,
      clientSessions: snapshot.clientSessions.filter((session) => session.current),
    });
    return Effect.succeed(Response.json({ revoked: true }));
  });
  return { pairings, othersRevokes, current: () => snapshot };
};

export type FakeAccess = ReturnType<typeof install>;
