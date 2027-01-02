import { RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * apps/web's "Stop turn and send" toast for a queued skill the provider can't steer in. Its id
 * names the thread, the queued run and the attempt the user consents to stop, so the Toast
 * provider's owner can hand the action back to that thread.
 */
const PREFIX = "queued-skill-restart:";

const Restart = Schema.fromJsonString(
  Schema.Struct({
    threadKey: Schema.String,
    runId: RunId,
    targetRunId: RunId,
    attemptId: RunAttemptId,
  }),
);
export type QueuedSkillRestart = typeof Restart.Type;

const encode = Schema.encodeSync(Restart);
const decode = Schema.decodeUnknownOption(Restart);

export const queuedSkillRestartToastId = (restart: QueuedSkillRestart) =>
  `${PREFIX}${encode(restart)}`;

export const parseQueuedSkillRestartToastId = (id: string): QueuedSkillRestart | null =>
  id.startsWith(PREFIX) ? Option.getOrNull(decode(id.slice(PREFIX.length))) : null;
