import * as Schema from "effect/Schema";

export const actions = ["calculator", "show-note"] as const;
export type Action = (typeof actions)[number];
export const labels = {
  calculator: "Open KCalc",
  "show-note": "Show a plain-text note in Zenity",
} as const;

export const grant = Schema.Struct({
  id: Schema.NonEmptyString,
  projectId: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  action: Schema.Literals(actions),
});
export const decodeGrant = Schema.decodeUnknownEffect(Schema.fromJsonString(grant));
export const encodeGrant = Schema.encodeEffect(Schema.fromJsonString(grant));

export const filename = (projectId: string, action: Action) =>
  Buffer.from(projectId).toString("base64url") + "." + action + ".json";
