import * as Schema from "effect/Schema";

import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ThreadCiRunKey = Schema.Struct({
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  runId: PositiveInt,
});
export type ThreadCiRunKey = typeof ThreadCiRunKey.Type;

/** A CI run the thread waits for. It leaves the thread when the run or the watch ends. */
export const ThreadCiRun = Schema.Struct({
  ...ThreadCiRunKey.fields,
  url: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  /** Named `watch` like a pull request's, so the server's one index of watching threads covers both. */
  watch: Schema.Struct({ startedAt: IsoDateTime }),
});
export type ThreadCiRun = typeof ThreadCiRun.Type;
