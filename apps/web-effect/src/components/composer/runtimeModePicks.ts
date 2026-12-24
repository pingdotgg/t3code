import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { RuntimeModeValue } from "../../domain/composer/composerSchemas.ts";
import {
  draftEntryOf,
  entryWithMode,
  readDraftsState,
  runtimeModeOfEntry,
  updateDraftEntry,
} from "./composerDraftFile.ts";

/**
 * apps/web composerDraftStore's runtimeMode: a thread composer's permission pick, in its saved
 * draft, kept until the next send saves it to the thread.
 */
export const runtimeModePickOf = (key: string): RuntimeModeValue | null =>
  runtimeModeOfEntry(draftEntryOf(readDraftsState(), key));

export const SaveRuntimeModePick = Command.make(
  "SaveRuntimeModePick",
  { args: { key: Schema.String, runtimeMode: RuntimeModeValue } },
  ({ key, runtimeMode }) =>
    Effect.sync(() => {
      updateDraftEntry(key, (entry) => entryWithMode(entry, "runtimeMode", runtimeMode));
      return Component.noop;
    }),
);
