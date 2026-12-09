import * as Schema from "effect/Schema";

export const AgentControlTarget = Schema.Struct({
  kind: Schema.Literals(["computer", "chrome"]),
  /** The Mac app, or the Chrome profile, an agent is driving. */
  name: Schema.String,
});
export type AgentControlTarget = typeof AgentControlTarget.Type;

/** What agents drive on this host right now, for the menu-bar indicator. */
export const AgentControlActivity = Schema.Struct({
  /** Actions in flight. */
  controlling: Schema.Array(AgentControlTarget),
  /** Apps and sites an agent session may use without asking again. */
  approved: Schema.Array(Schema.String),
});
export type AgentControlActivity = typeof AgentControlActivity.Type;
