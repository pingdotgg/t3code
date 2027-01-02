import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Subscription from "effect/ui/Subscription";

import type { DraftContext } from "../../domain/composer/composerSchemas.ts";
import { readContext, writeContext } from "./composerDraftFile.ts";

const EMPTY: DraftContext = { annotations: [], threadMentions: [], replyTo: null };

export const isEmptyDraftContext = (context: DraftContext) =>
  context.annotations.length === 0 &&
  context.threadMentions.length === 0 &&
  context.replyTo === null;

export const readDraftContext = (key: string): DraftContext => readContext(key);

export const writeDraftContext = (key: string, context: DraftContext): void =>
  void writeContext(key, context);

export const removeDraftContext = (key: string) => Effect.sync(() => writeDraftContext(key, EMPTY));

/**
 * Saves the draft's context whenever it changes, as apps/web's persisted draft does; an emptied
 * one, as after a send, leaves nothing behind.
 */
export const persistDraftContext = (key: string | null, context: DraftContext) =>
  key !== null &&
  Subscription.make("draft-context", `${key}\u0000${JSON.stringify(context)}`, () =>
    Stream.fromEffect(Effect.sync(() => writeDraftContext(key, context))).pipe(Stream.drain),
  );
