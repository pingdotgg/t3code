import * as Schema from "effect/Schema";
import { ProjectId } from "./baseSchemas.ts";

const roomId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/));
const short = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const text = Schema.String.check(Schema.isMaxLength(8192));

export const ProjectConversationPost = Schema.Struct({
  name: short,
  member: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  deviceKey: Schema.optionalKey(short),
  entry: Schema.Struct({
    author: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    prompt: text,
    reply: text,
  }),
  turn: Schema.optionalKey(
    Schema.Struct({ id: short, reply: text, state: Schema.Literals(["live", "done", "stopped"]) }),
  ),
});
export type ProjectConversationPost = typeof ProjectConversationPost.Type;
const posts = Schema.Array(ProjectConversationPost).check(Schema.isMaxLength(80));
export const ProjectConversationKey = Schema.Struct({ projectId: ProjectId });
export const ProjectConversationSave = Schema.Struct({ projectId: ProjectId, roomId, posts });
export const ProjectConversationHistory = Schema.Struct({ roomId: Schema.NullOr(roomId), posts });
