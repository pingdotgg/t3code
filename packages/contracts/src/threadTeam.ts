import * as Schema from "effect/Schema";

import { ModelSelection } from "./modelSelection.ts";

export const THREAD_TEAM_MAX_MEMBERS = 8;

/**
 * Models the thread's agent leads: it hands them work with `delegate_task` and reviews it. The
 * thread's own model is the lead and is never listed. Empty or absent: the thread has no team.
 */
export const ThreadTeam = Schema.Array(ModelSelection).check(
  Schema.isMaxLength(THREAD_TEAM_MAX_MEMBERS),
);
export type ThreadTeam = typeof ThreadTeam.Type;
