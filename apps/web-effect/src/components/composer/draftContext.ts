import { ResponseContextRecord } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Subscription } from "effect/ui";

import { CitedContextRecord, ThreadMention } from "../../domain/composer/composerSchemas.ts";
import { storedJson } from "../../lib/storage.ts";

/**
 * apps/web's draft `terminalContexts`, `previewAnnotations`, `threadContexts` and `replyTo`: the
 * context a draft's chips stand for, kept beside its text so a reload still sends it.
 */
export const DraftContext = Schema.Struct({
  annotations: Schema.Array(CitedContextRecord),
  threadMentions: Schema.Array(ThreadMention),
  replyTo: Schema.NullOr(ResponseContextRecord),
});
export type DraftContext = typeof DraftContext.Type;

export const draftContextStorageKey = (key: string) => `t3code.effect.draftContext.${key}`;
const store = (key: string) => storedJson(draftContextStorageKey(key), DraftContext);

const EMPTY: DraftContext = { annotations: [], threadMentions: [], replyTo: null };

const isEmptyDraftContext = (context: DraftContext) =>
  context.annotations.length === 0 &&
  context.threadMentions.length === 0 &&
  context.replyTo === null;

export const readDraftContext = (key: string): DraftContext =>
  Option.getOrElse(store(key).read(), () => EMPTY);

export const writeDraftContext = (key: string, context: DraftContext): void =>
  store(key).write(context);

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
