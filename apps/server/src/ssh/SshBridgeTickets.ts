import { AuthSessionId, SshBridgeId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as PayloadSigner from "../auth/PayloadSigner.ts";

const TICKET_SECRET_NAME = "ssh-bridge-ticket-key";

const SSH_BRIDGE_API_TICKET_TTL = Duration.minutes(5);
const SSH_BRIDGE_ASSET_TICKET_TTL = Duration.hours(1);

export type SshBridgeTicketKind = "api" | "asset";

const TicketPayload = Schema.Struct({
  v: Schema.Literal(1),
  s: AuthSessionId,
  b: SshBridgeId,
  k: Schema.Literals(["api", "asset"]),
  e: Schema.Int,
});
const decodeTicketPayload = Schema.decodeUnknownOption(Schema.fromJsonString(TicketPayload));
const encodeTicketPayload = Schema.encodeSync(Schema.fromJsonString(TicketPayload));

export interface VerifiedSshBridgeTicket {
  readonly sessionId: AuthSessionId;
  readonly bridgeId: SshBridgeId;
  readonly kind: SshBridgeTicketKind;
  readonly expiresAtMs: number;
}

export class SshBridgeTickets extends Context.Service<
  SshBridgeTickets,
  {
    readonly issue: (input: {
      readonly sessionId: AuthSessionId;
      readonly bridgeId: SshBridgeId;
    }) => Effect.Effect<{
      readonly apiTicket: string;
      readonly apiExpiresAt: DateTime.Utc;
      readonly assetTicket: string;
      readonly assetExpiresAt: DateTime.Utc;
    }>;
    readonly verify: (
      token: string,
      expected: {
        readonly bridgeId: SshBridgeId;
        readonly kind: SshBridgeTicketKind;
      },
    ) => Effect.Effect<Option.Option<VerifiedSshBridgeTicket>>;
  }
>()("t3/ssh/SshBridgeTickets") {}

const make = Effect.gen(function* () {
  const signer = yield* PayloadSigner.make(TICKET_SECRET_NAME);
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const signTicket = Effect.fn("SshBridgeTickets.signTicket")(function* (
    sessionId: AuthSessionId,
    bridgeId: SshBridgeId,
    kind: SshBridgeTicketKind,
    expiresAtMs: number,
  ) {
    const body = Base64Url.encode(
      encoder.encode(
        encodeTicketPayload({ v: 1, s: sessionId, b: bridgeId, k: kind, e: expiresAtMs }),
      ),
    );
    const sig = yield* signer.sign(body).pipe(Effect.orDie);
    return `${body}.${sig}`;
  });

  const issue = Effect.fn("SshBridgeTickets.issue")(function* (input: {
    readonly sessionId: AuthSessionId;
    readonly bridgeId: SshBridgeId;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const apiExpiresAtMs = nowMs + Duration.toMillis(SSH_BRIDGE_API_TICKET_TTL);
    const assetExpiresAtMs = nowMs + Duration.toMillis(SSH_BRIDGE_ASSET_TICKET_TTL);
    const [apiTicket, assetTicket] = yield* Effect.all([
      signTicket(input.sessionId, input.bridgeId, "api", apiExpiresAtMs),
      signTicket(input.sessionId, input.bridgeId, "asset", assetExpiresAtMs),
    ]);
    return {
      apiTicket,
      apiExpiresAt: DateTime.makeUnsafe(apiExpiresAtMs),
      assetTicket,
      assetExpiresAt: DateTime.makeUnsafe(assetExpiresAtMs),
    };
  });

  const verify = Effect.fn("SshBridgeTickets.verify")(function* (
    token: string,
    expected: {
      readonly bridgeId: SshBridgeId;
      readonly kind: SshBridgeTicketKind;
    },
  ) {
    const dot = token.indexOf(".");
    if (dot <= 0 || dot !== token.lastIndexOf(".")) return Option.none();
    const body = token.slice(0, dot);
    const signature = token.slice(dot + 1);
    if (signature.length === 0) return Option.none();
    const valid = yield* signer.verify(body, signature).pipe(Effect.orElseSucceed(() => false));
    if (!valid) return Option.none();
    const bytes = Base64Url.decode(body);
    if (Result.isFailure(bytes)) return Option.none();
    const parsed = decodeTicketPayload(decoder.decode(bytes.success));
    if (Option.isNone(parsed)) return Option.none();
    const nowMs = yield* Clock.currentTimeMillis;
    if (
      parsed.value.b !== expected.bridgeId ||
      parsed.value.k !== expected.kind ||
      parsed.value.e <= nowMs
    ) {
      return Option.none();
    }
    return Option.some({
      sessionId: parsed.value.s,
      bridgeId: parsed.value.b,
      kind: parsed.value.k,
      expiresAtMs: parsed.value.e,
    });
  });

  return SshBridgeTickets.of({ issue, verify });
});

export const layer = Layer.effect(SshBridgeTickets, make);
