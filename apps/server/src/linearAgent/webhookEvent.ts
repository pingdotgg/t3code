import * as Schema from "effect/Schema";

/** Linear sends null for absent values (an automation's creator, a session without a comment). */
const nullable = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));

const Issue = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  title: nullable(Schema.String),
  url: nullable(Schema.String),
  teamId: nullable(Schema.String),
  team: nullable(Schema.Struct({ id: Schema.String, key: nullable(Schema.String) })),
});

const User = Schema.Struct({ id: Schema.String, name: nullable(Schema.String) });

const Comment = Schema.Struct({ body: nullable(Schema.String), userId: nullable(Schema.String) });

const AgentSession = Schema.Struct({
  id: Schema.String,
  issue: nullable(Issue),
  comment: nullable(Comment),
  creator: nullable(User),
});

const AgentActivity = Schema.Struct({
  id: nullable(Schema.String),
  body: nullable(Schema.String),
  content: nullable(
    Schema.Struct({ type: nullable(Schema.String), body: nullable(Schema.String) }),
  ),
  signal: nullable(Schema.String),
  user: nullable(Schema.Struct({ id: Schema.String })),
  userId: nullable(Schema.String),
});

export const LinearWebhookPayload = Schema.Struct({
  type: Schema.String,
  action: nullable(Schema.String),
  organizationId: nullable(Schema.String),
  webhookTimestamp: nullable(Schema.Number),
  webhookId: nullable(Schema.String),
  agentSession: nullable(AgentSession),
  agentActivity: nullable(AgentActivity),
  promptContext: nullable(Schema.String),
  guidance: nullable(Schema.Array(Schema.Struct({ body: nullable(Schema.String) }))),
  previousComments: nullable(Schema.Array(Comment)),
  appUserId: nullable(Schema.String),
  addedTeamIds: nullable(Schema.Array(Schema.String)),
  removedTeamIds: nullable(Schema.Array(Schema.String)),
  canAccessAllPublicTeams: nullable(Schema.Boolean),
});
export type LinearWebhookPayload = typeof LinearWebhookPayload.Type;

export const decodeWebhookPayload = Schema.decodeUnknownOption(LinearWebhookPayload);
