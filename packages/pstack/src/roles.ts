import * as Schema from "effect/Schema";

const DefaultSeat = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("inherit") }),
  Schema.Struct({
    kind: Schema.Literal("model"),
    model: Schema.String.check(Schema.isNonEmpty(), Schema.isPattern(/^[^\s,#]+$/)),
    effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "xhigh", "max"])),
  }),
]);

const RoleDefinition = Schema.Struct({
  label: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isTrimmed(),
    Schema.isPattern(/^[^\r\n:#]+$/),
  ),
  kind: Schema.Literals(["panel", "pool"]),
  defaults: Schema.Array(DefaultSeat).check(Schema.isMinLength(1)),
});

const RoleManifest = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  roles: Schema.Array(RoleDefinition).check(
    Schema.isMinLength(1),
    Schema.makeFilter((roles) => new Set(roles.map((role) => role.label)).size === roles.length, {
      message: "Role labels must be unique",
    }),
  ),
});

export type PstackDefaultSeat = typeof DefaultSeat.Type;
export type PstackRoleDefinition = typeof RoleDefinition.Type;

const decodeRoleManifest = Schema.decodeUnknownSync(Schema.fromJsonString(RoleManifest), {
  onExcessProperty: "error",
});

export function parsePstackRoleDefinitions(json: string): ReadonlyArray<PstackRoleDefinition> {
  return decodeRoleManifest(json).roles;
}
