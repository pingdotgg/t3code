import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { Subscription } from "effect/ui";

import { DraftContext } from "../../domain/composer/composerSchemas.ts";
import { storedJson } from "../../lib/storage.ts";

export const draftContextStorageKey = (key: string) => `t3code.effect.draftContext.${key}`;
const store = (key: string) => storedJson(draftContextStorageKey(key), DraftContext);

const EMPTY: DraftContext = { annotations: [], threadMentions: [], replyTo: null };

export const isEmptyDraftContext = (context: DraftContext) =>
  context.annotations.length === 0 &&
  context.threadMentions.length === 0 &&
  context.replyTo === null;

export const readDraftContext = (key: string): DraftContext =>
  Option.getOrElse(store(key).read(), () => EMPTY);

export const writeDraftContext = (key: string, context: DraftContext): void =>
  store(key).write(context);

export const removeDraftContext = (key: string) => store(key).remove;

/**
 * Saves the draft's context whenever it changes, as apps/web's persisted draft does; an emptied
 * one, as after a send, leaves nothing behind.
 */
export const persistDraftContext = (key: string | null, context: DraftContext) =>
  key !== null &&
  Subscription.make("draft-context", `${key}\u0000${JSON.stringify(context)}`, () =>
    Stream.fromEffect(
      isEmptyDraftContext(context) ? store(key).remove : store(key).set(context),
    ).pipe(Stream.drain),
  );
