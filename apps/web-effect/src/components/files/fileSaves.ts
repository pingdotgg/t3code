import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProjectWriteFileError } from "@t3tools/contracts/project";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { isElectron } from "../../lib/desktop.ts";
import * as FilesApi from "../../services/FilesApi.ts";

export const FileSaveTarget = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  relativePath: Schema.String,
});
export type FileSaveTarget = typeof FileSaveTarget.Type;

/** Whether a file has edits not yet written, and why its last write failed. */
export const FileSaveStatus = Schema.Struct({
  pending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** A write was refused because the file has another text on disk; the edits wait for a choice. */
  changedOnDisk: Schema.Boolean,
  /** The person chose to save over that text, and the write has no answer yet. */
  overwriting: Schema.Boolean,
});
export type FileSaveStatus = typeof FileSaveStatus.Type;

const IDLE: FileSaveStatus = {
  pending: false,
  error: null,
  changedOnDisk: false,
  overwriting: false,
};

/** apps/web's autosave delay after the last keystroke. */
export const FILE_SAVE_DEBOUNCE_MS = 500;

interface Session {
  readonly target: FileSaveTarget;
  latest: string;
  revision: number;
  confirmed: number;
  lastChangeAt: number;
  saving: boolean;
  /** The text the running write sends. */
  sent: string;
  /** A flush runs every queued write back to back instead of waiting out the debounce. */
  flushing: boolean;
  /** Set when a flush lands during a write, so a failed write of the newest draft is retried once. */
  retryFailedWrite: boolean;
  error: string | null;
  /**
   * `fileContentRevision` of each text on disk the next write may replace: the text the edits were
   * made in, and any write whose answer was lost. Null once the person chose to save over a change.
   */
  replaces: Array<string> | null;
  changedOnDisk: boolean;
}

/**
 * apps/web's beforeunload check: typed text not on disk by the finished writes, or a running write
 * of text the person has changed since. An edit taken back leaves the text the file holds.
 */
const leavesUnsaved = (session: Session) => {
  if (session.revision === session.confirmed) return false;
  if (session.saving && session.latest !== session.sent) return true;
  const revision = fileContentRevision(session.latest);
  const isFileText =
    !session.changedOnDisk &&
    session.replaces !== null &&
    session.replaces.length > 0 &&
    session.replaces.every((replaced) => replaced === revision);
  return !isFileText;
};

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);
const isChangedOnDisk = (error: FilesApi.FilesRequestError) =>
  isProjectWriteFileError(error.cause) && error.cause.failure === "changed_on_disk";

const keyOf = ({ environmentId, cwd, relativePath }: FileSaveTarget) =>
  `${environmentId}\u0000${cwd}\u0000${relativePath}`;

/**
 * apps/web's fileSaveSessions: one ordered write queue per file. Edits write 500 ms after typing
 * stops; a flush writes now. The queue lives in this Layer, not in the editor, so a tab that
 * closes still finishes its write, and closing the Layer flushes and waits for every file.
 */
export class FileSaves extends Context.Service<
  FileSaves,
  {
    /** `shown` is the text the edit was made in, which is what its write may replace on disk. */
    readonly change: (
      target: FileSaveTarget,
      contents: string,
      shown: string,
    ) => Effect.Effect<void>;
    /** The person's text wins over the change on disk: writes it now, for this one write. */
    readonly saveOver: (target: FileSaveTarget) => Effect.Effect<void>;
    /** The person takes the text on disk: forgets the unsaved edits. */
    readonly discard: (target: FileSaveTarget) => Effect.Effect<void>;
    /** Writes the newest edit now, as apps/web does when the editor closes. */
    readonly flush: (target: FileSaveTarget) => Effect.Effect<void>;
    /** Schedules unsaved edits again, as apps/web does when write access returns. */
    readonly resume: (target: FileSaveTarget) => Effect.Effect<void>;
    readonly status: (target: FileSaveTarget) => Stream.Stream<FileSaveStatus>;
  }
>()("@t3tools/web-effect/components/files/fileSaves") {
  static readonly layer = Layer.effect(
    FileSaves,
    Effect.gen(function* () {
      const files = yield* FilesApi.FilesApi;
      const sessions = new Map<string, Session>();
      const statuses = yield* SubscriptionRef.make<ReadonlyMap<string, FileSaveStatus>>(new Map());
      const timers = yield* FiberMap.make<string>();
      const writes = yield* FiberSet.make();

      const publish = (key: string) =>
        SubscriptionRef.update(statuses, (current) => {
          const next = new Map(current);
          const session = sessions.get(key);
          const status =
            session === undefined
              ? IDLE
              : {
                  pending: session.revision !== session.confirmed,
                  error: session.error,
                  changedOnDisk: session.changedOnDisk,
                  overwriting: session.replaces === null,
                };
          if (status.pending || status.error !== null) next.set(key, status);
          else next.delete(key);
          return next;
        });

      const settle = (key: string, session: Session) =>
        Effect.suspend(() => {
          session.flushing = false;
          session.retryFailedWrite = false;
          // A saved session holds nothing; the next edit starts a fresh one.
          if (session.revision === session.confirmed && session.error === null) {
            sessions.delete(key);
          }
          return publish(key);
        });

      const schedule = (key: string, delay: number): Effect.Effect<void> =>
        FiberMap.run(
          timers,
          key,
          Effect.sleep(delay).pipe(Effect.andThen(FiberSet.run(writes, persistLatest(key)))),
        ).pipe(Effect.asVoid);

      const persistLatest = (key: string): Effect.Effect<void> =>
        Effect.suspend(() => {
          const session = sessions.get(key);
          if (session === undefined || session.saving) return Effect.void;
          if (session.revision === session.confirmed) return settle(key, session);
          // Edits that met a change on disk wait for the person to choose which text to keep.
          if (session.changedOnDisk && session.replaces !== null) {
            session.flushing = false;
            return publish(key);
          }
          session.saving = true;
          const contents = session.latest;
          session.sent = contents;
          const revision = session.revision;
          const replaces = session.replaces;
          const { cwd, relativePath } = session.target;
          return files
            .writeFile({
              cwd,
              relativePath,
              contents,
              ...(replaces === null ? {} : { ifRevisions: replaces }),
            })
            .pipe(
              Effect.match({
                onSuccess: () => {
                  // An undo back to the text that was just written leaves nothing to send.
                  session.confirmed = session.latest === contents ? session.revision : revision;
                  session.error = null;
                  // A newer draft now replaces what this write left on disk.
                  session.replaces = [fileContentRevision(contents)];
                  session.changedOnDisk = false;
                  return true;
                },
                onFailure: (error) => {
                  if (replaces === null) {
                    // The person's choice covers one write, so the question is open again.
                    session.replaces = [];
                    session.error = FilesApi.filesErrorText(error);
                  } else if (isChangedOnDisk(error)) {
                    session.changedOnDisk = true;
                    session.error = null;
                  } else {
                    session.error = FilesApi.filesErrorText(error);
                    // A write without a server answer may have arrived, and must not look like
                    // somebody else's change.
                    if (!isProjectWriteFileError(error.cause)) {
                      session.replaces = [...replaces, fileContentRevision(contents)];
                    }
                  }
                  return false;
                },
              }),
              Effect.flatMap((succeeded) =>
                Effect.gen(function* () {
                  session.saving = false;
                  const wroteLatest = revision === session.revision;
                  const retry = session.retryFailedWrite && !succeeded && wroteLatest;
                  // Keep the retry for the newest draft when an older write finished first.
                  if (wroteLatest) session.retryFailedWrite = false;
                  if (wroteLatest && !retry) return yield* settle(key, session);
                  yield* publish(key);
                  if (session.flushing) return yield* persistLatest(key);
                  const now = yield* Clock.currentTimeMillis;
                  return yield* schedule(
                    key,
                    Math.max(0, FILE_SAVE_DEBOUNCE_MS - (now - session.lastChangeAt)),
                  );
                }),
              ),
            );
        });

      const flushKey = Effect.fn("FileSaves.flushKey")(function* (key: string) {
        const session = sessions.get(key);
        if (session === undefined) return;
        yield* FiberMap.remove(timers, key);
        session.flushing = true;
        session.retryFailedWrite = session.saving;
        yield* FiberSet.run(writes, persistLatest(key));
      });

      // Runs before the fiber sets close: every unsaved file writes, and the Layer waits for it.
      yield* Effect.addFinalizer(() =>
        Effect.forEach([...sessions.keys()], flushKey, { discard: true }).pipe(
          Effect.andThen(FiberSet.awaitEmpty(writes)),
        ),
      );

      // A reload drops every draft, so save now and ask while one is not saved. No question on
      // desktop, where a prevented unload keeps the window open without a word.
      const runWrite = yield* FiberSet.runtime(writes)();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const ask = (event: BeforeUnloadEvent) => {
            for (const key of sessions.keys()) runWrite(flushKey(key));
            if (isElectron) return;
            if ([...sessions.values()].some(leavesUnsaved)) event.preventDefault();
          };
          globalThis.addEventListener?.("beforeunload", ask);
          return ask;
        }),
        (ask) => Effect.sync(() => globalThis.removeEventListener?.("beforeunload", ask)),
      );

      return FileSaves.of({
        change: Effect.fn("FileSaves.change")(function* (target, contents, shown) {
          const key = keyOf(target);
          const now = yield* Clock.currentTimeMillis;
          const session = sessions.get(key) ?? {
            target,
            latest: contents,
            revision: 0,
            confirmed: 0,
            lastChangeAt: now,
            saving: false,
            sent: contents,
            flushing: false,
            retryFailedWrite: false,
            error: null,
            replaces: [fileContentRevision(shown)],
            changedOnDisk: false,
          };
          sessions.set(key, session);
          session.flushing = false;
          session.retryFailedWrite = false;
          session.latest = contents;
          session.revision += 1;
          session.lastChangeAt = now;
          yield* publish(key);
          yield* schedule(key, FILE_SAVE_DEBOUNCE_MS);
        }),
        flush: Effect.fn("FileSaves.flush")(function* (target) {
          yield* flushKey(keyOf(target));
        }),
        saveOver: Effect.fn("FileSaves.saveOver")(function* (target) {
          const key = keyOf(target);
          const session = sessions.get(key);
          if (session === undefined) return;
          session.replaces = null;
          yield* publish(key);
          yield* flushKey(key);
        }),
        discard: Effect.fn("FileSaves.discard")(function* (target) {
          const key = keyOf(target);
          yield* FiberMap.remove(timers, key);
          sessions.delete(key);
          yield* publish(key);
        }),
        resume: Effect.fn("FileSaves.resume")(function* (target) {
          const key = keyOf(target);
          const session = sessions.get(key);
          if (session === undefined || session.revision === session.confirmed) return;
          yield* schedule(key, FILE_SAVE_DEBOUNCE_MS);
        }),
        status: (target) => {
          const key = keyOf(target);
          return SubscriptionRef.changes(statuses).pipe(
            Stream.map((all) => all.get(key) ?? IDLE),
            Stream.changesWith(
              (a, b) =>
                a.pending === b.pending &&
                a.error === b.error &&
                a.changedOnDisk === b.changedOnDisk &&
                a.overwriting === b.overwriting,
            ),
          );
        },
      });
    }),
  );
}
