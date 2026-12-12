import { Command, Component } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { RuntimeModeValue } from "../../domain/composer/composerSchemas.ts";
import { storedJson } from "../../lib/storage.ts";

/**
 * apps/web composerDraftStore's runtimeMode: a thread composer's permission pick, by draft key,
 * kept until the next send saves it to the thread.
 */
export const RuntimeModePicks = storedJson(
  "t3code.effect.composer.runtimeModes",
  Schema.Record(Schema.String, RuntimeModeValue),
);

export const runtimeModePickOf = (key: string): RuntimeModeValue | null =>
  Option.getOrUndefined(RuntimeModePicks.read())?.[key] ?? null;

export const SaveRuntimeModePick = Command.make(
  "SaveRuntimeModePick",
  { args: { key: Schema.String, runtimeMode: RuntimeModeValue } },
  ({ key, runtimeMode }) =>
    Effect.sync(() => {
      RuntimeModePicks.write({ ...RuntimeModePicks.readOr({}), [key]: runtimeMode });
      return Component.noop;
    }),
);
