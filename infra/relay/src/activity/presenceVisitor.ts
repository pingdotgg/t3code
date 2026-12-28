import * as Schema from "effect/Schema";

/** Set by the relay on the request it forwards. Only the relay can reach an account object. */
export const PRESENCE_VISITOR_HEADER = "x-t3-presence-visitor";

const PresenceVisitorJson = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ role: Schema.Literal("client") }),
    Schema.Struct({ role: Schema.Literal("host"), environmentId: Schema.String }),
  ]),
);
export const encodePresenceVisitor = Schema.encodeSync(PresenceVisitorJson);
export const decodePresenceVisitor = Schema.decodeUnknownOption(PresenceVisitorJson);
