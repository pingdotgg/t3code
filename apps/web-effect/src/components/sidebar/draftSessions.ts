import { projectKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  listSessions,
  readSession,
  readSessionText,
  restoreSessionText,
  writeSession,
} from "../composer/composerDraftFile.ts";
import { DraftId } from "../../routes.ts";
import * as ComposerApi from "../../services/ComposerApi.ts";
import { VoiceOwners } from "../composer/voiceOwners.ts";

// NewThreadView's draftComposerKey; that module loads lazily, so the sidebar keeps its own copy
// rather than pulling the page into the main chunk.
const DRAFT_COMPOSER_PREFIX = "draft:";

/** The part of a stored draft session the sidebar reads; the rest is NewThreadView's. */
const DraftSessionHead = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: Schema.NullOr(ProjectId),
  selectedBranch: Schema.optional(Schema.NullOr(Schema.String)),
  threadId: Schema.optional(ThreadId),
});
const decodeHead = Schema.decodeUnknownOption(DraftSessionHead);

export interface DraftSessionRow {
  readonly draftId: DraftId;
  /** The session's composer draft key in ComposerApi. */
  readonly composerKey: string;
  readonly projectKey: string | undefined;
  readonly branch: string | undefined;
  readonly environmentId: EnvironmentId;
  /** The thread the draft starts as, under which apps/web kept its panel and closed tabs. */
  readonly threadId: ThreadId | undefined;
}

/** Every new-thread draft session this browser keeps. */
export const listDraftSessions: Effect.Effect<ReadonlyArray<DraftSessionRow>> = Effect.sync(() =>
  listSessions().flatMap(([id, fields]) => {
    const draftId = DraftId.make(id);
    return Option.match(decodeHead(fields), {
      onNone: () => [],
      onSome: (session) => [
        {
          draftId,
          composerKey: `${DRAFT_COMPOSER_PREFIX}${draftId}`,
          projectKey:
            session.projectId === null
              ? undefined
              : projectKey({ environmentId: session.environmentId, projectId: session.projectId }),
          branch: session.selectedBranch ?? undefined,
          environmentId: session.environmentId,
          threadId: session.threadId,
        },
      ],
    });
  }),
);

/** The draft session a composer key names, if it is one. */
export const draftIdOfComposerKey = (key: string): DraftId | null =>
  key.startsWith(DRAFT_COMPOSER_PREFIX)
    ? DraftId.make(key.slice(DRAFT_COMPOSER_PREFIX.length))
    : null;

/** A draft session's project, if it has one. */
export const draftSessionProject = (draftId: DraftId) =>
  Option.match(Option.flatMap(Option.fromNullishOr(readSession(draftId)), decodeHead), {
    onNone: () => null,
    onSome: ({ environmentId, projectId }) =>
      projectId === null ? null : { environmentId, projectId },
  });

/** Forgets a discarded draft session, so it no longer opens with its pickers. */
export const removeDraftSession = (draftId: DraftId) =>
  Effect.sync(() => void writeSession(draftId, null));

/** A draft session's saved form, so a discard's undo can put it back. */
export const readDraftSession = (draftId: DraftId) => Effect.sync(() => readSessionText(draftId));

export const restoreDraftSession = (draftId: DraftId, session: string) =>
  Effect.sync(() => void restoreSessionText(draftId, session));

/**
 * apps/web's removal of a failed clone's project: its drafts holding nothing go with it, and the
 * ids of those cleared are returned. A draft with unsent work stays, to be sent to another project.
 */
export const clearEmptyProjectDraftSessions = Effect.fn("DraftSessions.clearEmptyOfProject")(
  function* (project: ScopedProjectRef) {
    const composer = yield* ComposerApi.ComposerApi;
    const voice = yield* VoiceOwners;
    const cleared: Array<DraftId> = [];
    for (const [id, session] of listSessions()) {
      if (
        session.environmentId !== project.environmentId ||
        session.projectId !== project.projectId
      ) {
        continue;
      }
      const draftId = DraftId.make(id);
      const key = `${DRAFT_COMPOSER_PREFIX}${draftId}`;
      // apps/web's draftHasUnsentWork: a dictation into the draft counts too.
      if ((yield* composer.holdsUnsentWork(key)) || (yield* voice.busy(key))) continue;
      yield* composer.saveDraft(key, { text: "", attachments: [] });
      writeSession(id, null);
      cleared.push(draftId);
    }
    return cleared;
  },
);
