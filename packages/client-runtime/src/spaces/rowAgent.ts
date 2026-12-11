import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  SpaceDatabaseError,
  SpaceKnownPropertyConfig,
  SpaceValidationError,
  type SpaceDatabaseProperty,
  type SpacePageId,
  type SpacePropertyId,
  type SpaceRowAgentRun,
  type SpaceRowAgentRunsResult,
} from "@t2code/contracts/spaces";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { spaceAskErrorMessage, SpaceAskTargetMemory } from "./agent.ts";

const decodeConfig = Schema.decodeUnknownOption(SpaceKnownPropertyConfig.agent_button, {
  onExcessProperty: "error",
});
const isDatabaseError = Schema.is(SpaceDatabaseError);
const isValidation = Schema.is(SpaceValidationError);

export const spaceRowAgentRunKey = (pageId: SpacePageId, propertyId: SpacePropertyId) =>
  JSON.stringify([pageId, propertyId]);

/** The latest run of each button on each row, by `spaceRowAgentRunKey`. */
export function spaceRowAgentRunMap(
  result: SpaceRowAgentRunsResult,
): ReadonlyMap<string, SpaceRowAgentRun> {
  const runs = new Map<string, SpaceRowAgentRun>();
  for (const run of result.items) {
    const key = spaceRowAgentRunKey(run.pageId, run.propertyId);
    const known = runs.get(key);
    if (known === undefined || known.createdAt < run.createdAt) runs.set(key, run);
  }
  return runs;
}

/** A button property's prompt and label; null when the property is not a valid button. */
export function spaceAgentButtonConfig(
  property: SpaceDatabaseProperty,
): { readonly prompt: string; readonly label: string | null } | null {
  if (property.type !== "agent_button") return null;
  const config = decodeConfig(property.config);
  return Option.isSome(config)
    ? { prompt: config.value.prompt, label: config.value.label ?? null }
    : null;
}

export function spaceAgentButtonLabel(
  config: { readonly label: string | null } | null,
  resolve: M = mFallback,
): string {
  return config?.label ?? resolve(msg("Run agent"));
}

/** Copy for a failed run. */
export function spaceRowRunErrorMessage(error: unknown, resolve: M = mFallback): string {
  if (isDatabaseError(error)) {
    if (error.reason === "invalid_property_config")
      return resolve(msg("This button changed or has no prompt. Check its settings."));
    if (error.reason === "not_a_row") return resolve(msg("This row can't run agents."));
  }
  if (isValidation(error) && error.reason === "trashed")
    return resolve(msg("This row is in the trash."));
  return spaceAskErrorMessage(error, resolve);
}

/** The session each environment's row runs went to last; kept apart from page asks. */
export const SpaceRowRunTargetMemory = SpaceAskTargetMemory;
export type SpaceRowRunTargetMemory = typeof SpaceRowRunTargetMemory.Type;
