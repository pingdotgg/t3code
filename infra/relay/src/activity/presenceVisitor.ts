import * as Schema from "effect/Schema";

/** Set by the relay on the request it forwards. Only the relay can reach an account object. */
export const PRESENCE_VISITOR_HEADER = "x-t3-presence-visitor";

export const PresenceVisitorSchema = Schema.Union([
  Schema.Struct({ role: Schema.Literal("client") }),
  Schema.Struct({
    role: Schema.Literal("host"),
    environmentId: Schema.String,
    credentialId: Schema.String,
    relayIssuer: Schema.String,
  }),
]);
const PresenceVisitorJson = Schema.fromJsonString(PresenceVisitorSchema);
export const encodePresenceVisitor = Schema.encodeSync(PresenceVisitorJson);
export const decodePresenceVisitor = Schema.decodeUnknownOption(PresenceVisitorJson);
