import { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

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
});
export type FileSaveStatus = typeof FileSaveStatus.Type;

const IDLE: FileSaveStatus = { pending: false, error: null };

/** apps/web's autosave delay after the last keystroke. */
export const FILE_SAVE_DEBOUNCE_MS = 500;

interface Session {
  readonly target: FileSaveTarget;
  latest: string;
  revision: number;
  confirmed: number;
  lastChangeAt: number;
  saving: boolean;
  /** A flush runs every queued write back to back instead of waiting out the debounce. */
  flushing: boolean;
  /** Set when a flush lands during a write, so a failed write of the newest draft is retried once. */
  retryFailedWrite: boolean;
  error: string | null;
}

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
    readonly change: (target: FileSaveTarget, contents: string) => Effect.Effect<void>;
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
              : { pending: session.revision !== session.confirmed, error: session.error };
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
          session.saving = true;
          const contents = session.latest;
          const revision = session.revision;
          const { cwd, relativePath } = session.target;
          return files.writeFile({ cwd, relativePath, contents }).pipe(
            Effect.match({
              onSuccess: () => {
                session.confirmed = revision;
                session.error = null;
                return true;
              },
              onFailure: (error) => {
                session.error = FilesApi.filesErrorText(error);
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

      return FileSaves.of({
        change: Effect.fn("FileSaves.change")(function* (target, contents) {
          const key = keyOf(target);
          const now = yield* Clock.currentTimeMillis;
          const session = sessions.get(key) ?? {
            target,
            latest: contents,
            revision: 0,
            confirmed: 0,
            lastChangeAt: now,
            saving: false,
            flushing: false,
            retryFailedWrite: false,
            error: null,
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
            Stream.changesWith((a, b) => a.pending === b.pending && a.error === b.error),
          );
        },
      });
    }),
  );
}
