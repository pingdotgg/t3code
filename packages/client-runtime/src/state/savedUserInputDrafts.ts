import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import { onThreadRequestsResolved, userInputDraftKey } from "./threadRequests.ts";

// A sanity bound: a request closed while no client had it open is never seen closing.
const MAX_SAVED_REQUESTS = 100;

const SavedAnswer = Schema.Struct({
  selectedOptionValues: Schema.optionalKey(Schema.Array(Schema.String)),
  customAnswer: Schema.optionalKey(Schema.String),
});
type SavedAnswer = typeof SavedAnswer.Type;
const SavedDocument = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    answers: Schema.Record(Schema.String, Schema.Record(Schema.String, SavedAnswer)),
    questionIndex: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  }),
);
const decodeDocument = Schema.decodeUnknownOption(SavedDocument);
const encodeDocument = Schema.encodeSync(SavedDocument);

type AnswersByRequestKey = Readonly<
  Record<string, Readonly<Record<string, PendingUserInputDraftAnswer>>>
>;

export interface UserInputDraftState {
  /** Edited answers by `userInputDraftKey`, then by question id. */
  readonly answers: AnswersByRequestKey;
  /** The question each request was left on, for a client that shows one question at a time. */
  readonly questionIndex?: Readonly<Record<string, number>>;
}

export interface SavedUserInputDraftsOptions {
  /** The saved text, or nothing when none was saved. May reject; the read is tried again later. */
  readonly read: () => string | null | undefined | PromiseLike<string | null | undefined>;
  readonly write: (text: string) => void | PromiseLike<void>;
  /** The client's own in-memory drafts. Each edit must replace the object it changes. */
  readonly get: () => UserInputDraftState;
  /** Replaces the in-memory drafts: with saved answers added, or a removed environment's dropped. */
  readonly set: (state: UserInputDraftState) => void;
}

interface Saved {
  answers: Record<string, Readonly<Record<string, SavedAnswer>>>;
  questionIndex: Record<string, number>;
}

function decode(raw: string | null | undefined): Saved {
  const document = raw ? Option.getOrUndefined(decodeDocument(raw)) : undefined;
  return {
    answers: { ...document?.answers },
    questionIndex: { ...document?.questionIndex },
  };
}

/** What a reload brings back: attachment counts are derived from the question's own draft. */
function savedAnswer(draft: PendingUserInputDraftAnswer): SavedAnswer | undefined {
  const selected = draft.selectedOptionValues ?? [];
  const custom = draft.customAnswer ?? "";
  if (selected.length === 0 && custom === "") return undefined;
  return {
    ...(selected.length > 0 ? { selectedOptionValues: selected } : {}),
    ...(custom === "" ? {} : { customAnswer: custom }),
  };
}

const isPromiseLike = <A>(value: A | PromiseLike<A>): value is PromiseLike<A> =>
  typeof value === "object" && value !== null && "then" in value;

/** Runs `run`, synchronously when it is synchronous, and reports whether it succeeded. */
function settle<A>(
  run: () => A | PromiseLike<A>,
  done: (result: { value: A } | undefined) => void,
) {
  let value: A | PromiseLike<A>;
  try {
    value = run();
  } catch {
    done(undefined);
    return;
  }
  if (isPromiseLike(value)) {
    value.then(
      (resolved) => done({ value: resolved }),
      () => done(undefined),
    );
    return;
  }
  done({ value });
}

const threadPrefix = (environmentId: string, threadId: string) =>
  `${JSON.stringify([environmentId, threadId]).slice(0, -1)},`;
const environmentPrefix = (environmentId: string) =>
  `${JSON.stringify([environmentId]).slice(0, -1)},`;

/**
 * Keeps answers to open agent questions across a reload, in storage the client supplies. Typing
 * and app start touch no storage: one read when a thread first reports a pending request, and a
 * write from `save`, which the client calls as it is hidden. Create it once at module level.
 */
export function makeSavedUserInputDrafts(options: SavedUserInputDraftsOptions) {
  let clean = options.get();
  // Saved entries no thread has claimed yet. Undefined until the first read.
  let unclaimed: Saved | undefined;
  let reading = false;
  let writing = false;
  // Storage keys this client restored or wrote; one that left memory is deleted by the next save.
  const known = new Set<string>();
  let staleInStorage = false;
  // The last announcement per thread while the read is in flight.
  const announcedWhileReading = new Map<string, ReadonlySet<string>>();

  const isClean = (state: UserInputDraftState) =>
    state.answers === clean.answers && state.questionIndex === clean.questionIndex;

  /** Moves a thread's saved entries into memory when their request is still pending. */
  const claim = (prefix: string, pendingKeys: ReadonlySet<string>) => {
    if (unclaimed === undefined) return;
    const current = options.get();
    const answers = { ...current.answers };
    const questionIndex = { ...current.questionIndex };
    let restored = false;
    for (const key of Object.keys(unclaimed.answers)) {
      if (!key.startsWith(prefix)) continue;
      known.add(key);
      if (pendingKeys.has(key)) {
        // Edits made before the read win over what was saved.
        answers[key] = { ...unclaimed.answers[key], ...answers[key] };
        restored = true;
      } else {
        staleInStorage = true;
      }
      delete unclaimed.answers[key];
    }
    for (const key of Object.keys(unclaimed.questionIndex)) {
      if (!key.startsWith(prefix)) continue;
      known.add(key);
      const index = unclaimed.questionIndex[key];
      if (!pendingKeys.has(key)) {
        staleInStorage = true;
      } else if (index !== undefined && !Object.hasOwn(questionIndex, key)) {
        questionIndex[key] = index;
        restored = true;
      }
      delete unclaimed.questionIndex[key];
    }
    if (!restored) return;
    const wasClean = isClean(current);
    options.set({
      answers,
      ...(current.questionIndex === undefined && Object.keys(questionIndex).length === 0
        ? {}
        : { questionIndex }),
    });
    if (wasClean) clean = options.get();
  };

  /** Rewrites what storage holds. `change` returns false to leave it as it is. */
  const rewrite = (change: (stored: Saved) => boolean, done: (succeeded: boolean) => void) => {
    const apply = (raw: string | null | undefined) => {
      const stored = decode(raw);
      if (!change(stored)) return undefined;
      const questionIndex = Object.fromEntries(
        Object.entries(stored.questionIndex).slice(-MAX_SAVED_REQUESTS),
      );
      return options.write(
        encodeDocument({
          version: 1,
          answers: Object.fromEntries(Object.entries(stored.answers).slice(-MAX_SAVED_REQUESTS)),
          ...(Object.keys(questionIndex).length > 0 ? { questionIndex } : {}),
        }),
      );
    };
    settle(
      () => {
        const read = options.read();
        return isPromiseLike(read) ? read.then(apply) : apply(read);
      },
      (result) => done(result !== undefined),
    );
  };

  onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
    const prefix = threadPrefix(environmentId, threadId);
    const pendingKeys = new Set(
      pendingRequestIds.map((requestId) => userInputDraftKey(environmentId, threadId, requestId)),
    );
    if (unclaimed !== undefined) {
      claim(prefix, pendingKeys);
      return;
    }
    // Nothing open, nothing to bring back: most threads never cost a read.
    if (!reading && pendingRequestIds.length === 0) return;
    announcedWhileReading.set(prefix, pendingKeys);
    if (reading) return;
    reading = true;
    settle(options.read, (result) => {
      reading = false;
      const announced = [...announcedWhileReading];
      announcedWhileReading.clear();
      if (result === undefined) return;
      unclaimed = decode(result.value);
      for (const [announcedPrefix, keys] of announced) claim(announcedPrefix, keys);
    });
  });

  return {
    /** Writes the answers when they changed since the last save. Costs two comparisons when not. */
    save(): void {
      const current = options.get();
      if (writing || (!staleInStorage && isClean(current))) return;
      writing = true;
      staleInStorage = false;
      const indexes = current.questionIndex ?? {};
      const gone = [...known].filter(
        (key) => !Object.hasOwn(current.answers, key) && !Object.hasOwn(indexes, key),
      );
      rewrite(
        (stored) => {
          for (const key of known) {
            if (!Object.hasOwn(current.answers, key)) delete stored.answers[key];
            if (!Object.hasOwn(indexes, key)) delete stored.questionIndex[key];
          }
          for (const [key, drafts] of Object.entries(current.answers)) {
            // Per question, so another window's answers to the same request are kept.
            const request: Record<string, SavedAnswer> = { ...stored.answers[key] };
            for (const [questionId, draft] of Object.entries(drafts)) {
              const answer = savedAnswer(draft);
              if (answer) request[questionId] = answer;
              else delete request[questionId];
            }
            // Re-inserted last, so the bound drops the requests edited longest ago.
            delete stored.answers[key];
            if (Object.keys(request).length > 0) stored.answers[key] = request;
          }
          for (const [key, index] of Object.entries(indexes)) {
            delete stored.questionIndex[key];
            if (index > 0) stored.questionIndex[key] = index;
          }
          return true;
        },
        (succeeded) => {
          writing = false;
          if (!succeeded) {
            staleInStorage ||= gone.length > 0;
            return;
          }
          clean = current;
          for (const key of gone) known.delete(key);
          for (const key of Object.keys(current.answers)) known.add(key);
          for (const key of Object.keys(indexes)) known.add(key);
        },
      );
    },

    /** Forgets a removed environment's answers, in memory and in storage. */
    removeEnvironment(environmentId: EnvironmentId): void {
      const prefix = environmentPrefix(environmentId);
      const drop = <T>(record: Record<string, T>): boolean => {
        let dropped = false;
        for (const key of Object.keys(record)) {
          if (!key.startsWith(prefix)) continue;
          delete record[key];
          dropped = true;
        }
        return dropped;
      };
      const current = options.get();
      const answers = { ...current.answers };
      const questionIndex = { ...current.questionIndex };
      // Both maps are filtered, so no short-circuit.
      if ([drop(answers), drop(questionIndex)].some(Boolean)) {
        options.set({
          answers,
          ...(current.questionIndex === undefined ? {} : { questionIndex }),
        });
      }
      if (unclaimed !== undefined) {
        drop(unclaimed.answers);
        drop(unclaimed.questionIndex);
      }
      rewrite(
        (stored) => [drop(stored.answers), drop(stored.questionIndex)].some(Boolean),
        () => undefined,
      );
    },
  };
}
