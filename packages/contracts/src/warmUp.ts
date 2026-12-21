import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const WARM_UP_DEFAULT_PROMPT = "ping";
export const WARM_UP_INTERVAL_MS = 5 * 60 * 60 * 1000;
export const WARM_UP_MAX_PROMPT_CHARS = 4_000;

export const WarmUpEntryId = TrimmedNonEmptyString.pipe(Schema.brand("WarmUpEntryId"));
export type WarmUpEntryId = typeof WarmUpEntryId.Type;

export const WarmUpPrompt = TrimmedNonEmptyString.check(
  Schema.isMaxLength(WARM_UP_MAX_PROMPT_CHARS),
);
export type WarmUpPrompt = typeof WarmUpPrompt.Type;

export const WarmUpEntryStatus = Schema.Literals(["idle", "running", "succeeded", "failed"]);
export type WarmUpEntryStatus = typeof WarmUpEntryStatus.Type;

export const WarmUpEntry = Schema.Struct({
  entryId: WarmUpEntryId,
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  selected: Schema.Boolean,
  warmOnStart: Schema.Boolean,
  warmEvery5h: Schema.Boolean,
  sortOrder: NonNegativeInt,
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastSuccessAt: Schema.NullOr(IsoDateTime),
  lastStatus: WarmUpEntryStatus,
  lastError: Schema.NullOr(Schema.String),
  nextRunAt: Schema.NullOr(IsoDateTime),
  consecutiveFailures: NonNegativeInt,
  unsupportedReason: Schema.optionalKey(TrimmedNonEmptyString),
  disabled: Schema.optionalKey(Schema.Boolean),
  missing: Schema.optionalKey(Schema.Boolean),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type WarmUpEntry = typeof WarmUpEntry.Type;

export const WarmUpConfig = Schema.Struct({
  prompt: WarmUpPrompt,
  updatedAt: IsoDateTime,
});
export type WarmUpConfig = typeof WarmUpConfig.Type;

export const WarmUpSnapshot = Schema.Struct({
  config: WarmUpConfig,
  entries: Schema.Array(WarmUpEntry),
});
export type WarmUpSnapshot = typeof WarmUpSnapshot.Type;

export const WARM_UP_WS_METHODS = {
  getState: "warmUp.getState",
  subscribe: "warmUp.subscribe",
  setPrompt: "warmUp.setPrompt",
  upsertEntry: "warmUp.upsertEntry",
  deleteEntry: "warmUp.deleteEntry",
  setAllSelected: "warmUp.setAllSelected",
  runNow: "warmUp.runNow",
} as const;

export const WarmUpGetStateInput = Schema.Struct({});
export type WarmUpGetStateInput = typeof WarmUpGetStateInput.Type;

export const WarmUpSetPromptInput = Schema.Struct({
  prompt: WarmUpPrompt,
});
export type WarmUpSetPromptInput = typeof WarmUpSetPromptInput.Type;

export const WarmUpUpsertEntryInput = Schema.Struct({
  entryId: Schema.optionalKey(WarmUpEntryId),
  instanceId: ProviderInstanceId,
  model: Schema.optionalKey(TrimmedNonEmptyString),
  selected: Schema.optionalKey(Schema.Boolean),
  warmOnStart: Schema.optionalKey(Schema.Boolean),
  warmEvery5h: Schema.optionalKey(Schema.Boolean),
});
export type WarmUpUpsertEntryInput = typeof WarmUpUpsertEntryInput.Type;

export const WarmUpDeleteEntryInput = Schema.Struct({
  entryId: WarmUpEntryId,
});
export type WarmUpDeleteEntryInput = typeof WarmUpDeleteEntryInput.Type;

export const WarmUpSetAllSelectedInput = Schema.Struct({
  selected: Schema.Boolean,
});
export type WarmUpSetAllSelectedInput = typeof WarmUpSetAllSelectedInput.Type;

export const WarmUpRunNowInput = Schema.Struct({
  entryIds: Schema.optionalKey(Schema.Array(WarmUpEntryId).check(Schema.isMaxLength(256))),
});
export type WarmUpRunNowInput = typeof WarmUpRunNowInput.Type;

export const WarmUpRunNowResult = Schema.Struct({
  startedEntryIds: Schema.Array(WarmUpEntryId),
  snapshot: WarmUpSnapshot,
});
export type WarmUpRunNowResult = typeof WarmUpRunNowResult.Type;

export class WarmUpError extends Schema.TaggedError<WarmUpError>()("WarmUpError", {
  message: TrimmedNonEmptyString,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
