// Which of a server's secrets environments agree on. Each has its own revision, apart from the
// grant's version: a refresh elsewhere makes a newer grant without knowing a header was removed here.
import * as Schema from "effect/Schema";

import { newSignInId } from "./McpLoginSyncCrypto.ts";

/** One secret as shared: two environments that each set a header themselves have different ids. */
export const SecretRevision = Schema.Struct({
  /** Made where it was first set, and kept wherever it is synced to. */
  id: Schema.String,
  /** Goes up each time any environment sets, changes or removes it. */
  revision: Schema.Int,
  /** How many of those removed it. Changes made without knowing of a removal never undo it. */
  removals: Schema.Int,
});
type SecretRevision = typeof SecretRevision.Type;

/** Above zero when `left` is the later state of a secret. */
const compareRevisions = (left: SecretRevision, right: SecretRevision) =>
  left.removals - right.removals || left.revision - right.revision;

/** What this environment last knew of each secret, by `kind:variable`. Holds no values. */
export const TrackedSecrets = Schema.Record(
  Schema.String,
  Schema.Struct({
    ...SecretRevision.fields,
    /**
     * `elsewhere`: other environments use it, and this one passes it on without having it.
     * `declined`: the same, because one by that name was removed here.
     */
    state: Schema.Literals(["here", "removed", "elsewhere", "declined"]),
  }),
);
export type TrackedSecrets = typeof TrackedSecrets.Type;

type Values = Readonly<Record<string, string>>;

/** What to share with `secrets`. Names with a revision and no value were removed. */
export const revisionsOf = (
  tracked: TrackedSecrets,
  secrets: Values,
): Record<string, SecretRevision> =>
  Object.fromEntries(
    Object.entries(tracked).flatMap(([name, { state, ...revision }]) =>
      state === "removed" || secrets[name] !== undefined ? [[name, revision]] : [],
    ),
  );

/** Finds what the user changed here since `tracked`, and what to share for it. */
export function trackSecrets(input: {
  readonly tracked: TrackedSecrets;
  /** The secrets this server has here. */
  readonly values: Values;
  /** Every variable it has here, also one that is plain or whose secret is missing. */
  readonly configured: ReadonlySet<string>;
  /** What was last shared for this server. */
  readonly last: Values;
  /** Whether that was for this login: another's may be another account's, and isn't passed on. */
  readonly sameLogin: boolean;
}): { readonly secrets: Record<string, string>; readonly tracked: TrackedSecrets } {
  const secrets: Record<string, string> = {};
  const tracked: Record<string, TrackedSecrets[string]> = {};
  for (const [name, known] of Object.entries(input.tracked)) {
    if (input.values[name] !== undefined) continue;
    const last = input.sameLogin ? input.last[name] : undefined;
    if (known.state === "removed") {
      tracked[name] = known;
    } else if (known.state === "here" && !input.configured.has(name)) {
      tracked[name] = {
        ...known,
        revision: known.revision + 1,
        removals: known.removals + 1,
        state: "removed",
      };
    } else {
      // Declining outlives the value, which the next login may bring again.
      if (known.state === "declined") tracked[name] = known;
      else if (last !== undefined) tracked[name] = { ...known, state: "elsewhere" };
      if (last !== undefined) secrets[name] = last;
    }
  }
  for (const [name, value] of Object.entries(input.values)) {
    const known = input.tracked[name];
    const same = known?.state === "here" && (input.last[name] ?? value) === value;
    tracked[name] = {
      id: known?.id ?? newSignInId(),
      revision: known === undefined ? 1 : same ? known.revision : known.revision + 1,
      removals: known?.removals ?? 0,
      state: "here",
    };
    secrets[name] = value;
  }
  return { secrets, tracked };
}

export interface MergedSecrets {
  /** Values to set here. */
  readonly set: Record<string, string>;
  readonly removed: ReadonlySet<string>;
  readonly tracked: TrackedSecrets;
}

interface SharedSecrets {
  readonly secrets: Values;
  readonly secretRevisions?: Readonly<Record<string, SecretRevision>> | undefined;
}

const sentBy = (theirs: SharedSecrets) => {
  const sent: Record<string, SecretRevision> = { ...theirs.secretRevisions };
  for (const name of Object.keys(theirs.secrets))
    sent[name] ??= { id: "", revision: 1, removals: 0 };
  return Object.entries(sent);
};

/** Whether `theirs` removed a secret by the name of one here that it was never synced with. */
export const removesAnother = (tracked: TrackedSecrets, theirs: SharedSecrets): boolean =>
  sentBy(theirs).some(
    ([name, { id }]) =>
      theirs.secrets[name] === undefined &&
      tracked[name]?.state === "here" &&
      tracked[name].id !== id,
  );

/**
 * Takes each of `theirs` unless this environment knows a later change to it. A removal wins over a
 * change made at the same revision, so a removed credential never comes back by accident. It
 * removes only what it was synced with: a header another environment set itself stays there.
 */
export function mergeSecrets(tracked: TrackedSecrets, theirs: SharedSecrets): MergedSecrets {
  const merged: Record<string, TrackedSecrets[string]> = {};
  const set: Record<string, string> = {};
  const removed = new Set<string>();
  for (const [name, known] of Object.entries(tracked)) {
    // One this environment only passes on is theirs to decide.
    if (known.state !== "elsewhere") merged[name] = known;
  }
  for (const [name, revision] of sentBy(theirs)) {
    const known = merged[name];
    const value = theirs.secrets[name];
    const related = known?.id === revision.id;
    const later = known === undefined ? 0 : compareRevisions(known, revision);
    if (value === undefined) {
      if (known?.state === "here" && (!related || later > 0)) continue;
      if (known?.state === "removed" && related && later > 0) continue;
      merged[name] = { ...revision, state: "removed" };
      removed.add(name);
      continue;
    }
    if (known?.state === "declined" || (known?.state === "removed" && !related)) {
      // Passed on with the removal counted, or an environment that missed it would bring back what
      // was removed, over the one passed on.
      const removals = Math.max(revision.removals, known.removals);
      merged[name] = { ...revision, removals, state: "declined" };
      continue;
    }
    if (later > 0) continue;
    if (known?.state === "removed" && later === 0) continue;
    merged[name] = { ...revision, state: "here" };
    set[name] = value;
  }
  return { set, removed, tracked: merged };
}

/**
 * What a login's server gets when the login moves to it. `from` is what is known where it comes
 * from: a header removed there isn't set here, though a value that is only passed on may come along.
 */
export function moveSecrets(
  from: TrackedSecrets,
  known: TrackedSecrets,
  moving: SharedSecrets,
): MergedSecrets {
  const declined = (name: string) =>
    from[name]?.state === "declined" &&
    (known[name]?.state === "here" || known[name]?.state === "removed");
  const secrets = Object.fromEntries(
    Object.entries(moving.secrets).filter(([name]) => !declined(name)),
  );
  const secretRevisions = Object.fromEntries(
    Object.entries(moving.secretRevisions ?? {}).filter(([name]) => !declined(name)),
  );
  const own = Object.entries(known).filter(([, { state }]) => state !== "elsewhere");
  return mergeSecrets({ ...from, ...Object.fromEntries(own) }, { secrets, secretRevisions });
}

/**
 * Adds those of `theirs` that a server with a newer login doesn't know. What it has, or removed,
 * stays as it is. `from` is what is known where they come from. Undefined when there is none.
 */
export function addUnknownSecrets(
  tracked: TrackedSecrets,
  from: TrackedSecrets,
  theirs: SharedSecrets,
): MergedSecrets | undefined {
  const unknown = <A>(entries: Readonly<Record<string, A>> = {}): Record<string, A> =>
    Object.fromEntries(Object.entries(entries).filter(([name]) => tracked[name] === undefined));
  const added = mergeSecrets(unknown(from), {
    secrets: unknown(theirs.secrets),
    secretRevisions: unknown(theirs.secretRevisions),
  });
  if (Object.keys(added.tracked).length === 0) return undefined;
  return { ...added, tracked: { ...tracked, ...added.tracked } };
}
