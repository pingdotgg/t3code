import { projectKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { storedJson, storedString } from "../../lib/storage.ts";
import { DraftId } from "../../routes.ts";

// NewThreadView's DRAFT_SESSION_STORAGE_PREFIX and draftComposerKey; that module loads lazily,
// so the sidebar keeps its own copy rather than pulling the page into the main chunk.
export const DRAFT_SESSION_PREFIX = "t3code.effect.draftSession.";
const DRAFT_COMPOSER_PREFIX = "draft:";

/** The part of a stored draft session the sidebar reads; the rest is NewThreadView's. */
const DraftSessionHead = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: Schema.NullOr(ProjectId),
  selectedBranch: Schema.optional(Schema.NullOr(Schema.String)),
  threadId: Schema.optional(ThreadId),
});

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

const storageKeys = (): ReadonlyArray<string> => {
  try {
    return Array.from(
      { length: window.localStorage.length },
      (_, index) => window.localStorage.key(index) ?? "",
    );
  } catch {
    return [];
  }
};

/** Every new-thread draft session this browser keeps. */
export const listDraftSessions: Effect.Effect<ReadonlyArray<DraftSessionRow>> = Effect.sync(() =>
  storageKeys().flatMap((key) => {
    if (!key.startsWith(DRAFT_SESSION_PREFIX)) return [];
    const draftId = DraftId.make(key.slice(DRAFT_SESSION_PREFIX.length));
    return Option.match(storedJson(key, DraftSessionHead).read(), {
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
  Option.match(storedJson(`${DRAFT_SESSION_PREFIX}${draftId}`, DraftSessionHead).read(), {
    onNone: () => null,
    onSome: ({ environmentId, projectId }) =>
      projectId === null ? null : { environmentId, projectId },
  });

/** Forgets a discarded draft session, so it no longer opens with its pickers. */
export const removeDraftSession = (draftId: DraftId) =>
  storedJson(`${DRAFT_SESSION_PREFIX}${draftId}`, DraftSessionHead).remove;

const rawSession = (draftId: DraftId) =>
  storedString(`${DRAFT_SESSION_PREFIX}${draftId}`, Schema.String);

/** A draft session's stored JSON as is, so a discard's undo can put it back. */
export const readDraftSession = (draftId: DraftId) =>
  Effect.map(rawSession(draftId).get, Option.getOrNull);

export const restoreDraftSession = (draftId: DraftId, session: string) =>
  rawSession(draftId).set(session);
