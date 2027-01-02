import { SecretReference } from "@t3tools/contracts/secretReference";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as UiAtom from "effect/ui/UiAtom";

/** apps/web's PastedKey: a key pasted into a draft, waiting to be secured, removed or pasted as is. */
export const PendingKey = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  value: Schema.Redacted(Schema.String),
  /** The line as pasted, which Paste as is puts in the draft. */
  text: Schema.Redacted(Schema.String),
  /** Saved by reading this through a secret provider; `value` then holds the reference text. */
  reference: Schema.optional(SecretReference),
});
export type PendingKey = typeof PendingKey.Type;
export const PendingKeys = Schema.Array(PendingKey);
export type PendingKeys = typeof PendingKeys.Type;

/** A key as detected, before it joins a draft's list. */
export interface DetectedKey {
  readonly name: string;
  readonly value: Redacted.Redacted<string>;
  readonly text: Redacted.Redacted<string>;
  readonly reference?: SecretReference | undefined;
}

const NONE: PendingKeys = [];

// Pending values must survive composer remounts but never enter persisted drafts or undo history.
// They stay `Redacted`, so no history state or log holds them.
const pendingKeysAtom = Atom.make<Readonly<Record<string, PendingKeys>>>({}).pipe(Atom.keepAlive);

const ownerKeysAtom = Atom.family((owner: string) =>
  Atom.writable(
    (get): PendingKeys => get(pendingKeysAtom)[owner] ?? NONE,
    (ctx, next: PendingKeys) => {
      const { [owner]: _previous, ...rest } = ctx.get(pendingKeysAtom);
      ctx.set(pendingKeysAtom, next.length > 0 ? { ...rest, [owner]: next } : rest);
    },
  ).pipe(Atom.keepAlive),
);

/** The keys pasted into a draft, by the composer's draft key. */
export const DraftPendingKeys = UiAtom.family(ownerKeysAtom, {
  name: "DraftPendingKeys",
  schema: PendingKeys,
});

/** The drafts holding pending keys, which the sidebar lists as drafts. */
export const pendingKeyOwnersAtom = Atom.map(pendingKeysAtom, (byOwner) => Object.keys(byOwner));

/** apps/web's clearPendingKeysWhere for one draft: a discarded draft's keys go with it. */
export const clearPendingKeys = (registry: AtomRegistry.AtomRegistry, owner: string) =>
  registry.set(ownerKeysAtom(owner), NONE);

/** A moved thread's keys go to the draft it continues as, unless that draft holds its own. */
export const movePendingKeys = (registry: AtomRegistry.AtomRegistry, from: string, to: string) => {
  const keys = registry.get(ownerKeysAtom(from));
  if (keys.length === 0 || registry.get(ownerKeysAtom(to)).length > 0) return;
  registry.set(ownerKeysAtom(to), keys);
  registry.set(ownerKeysAtom(from), NONE);
};

export const hasPendingKeys = (registry: AtomRegistry.AtomRegistry, owner: string) =>
  registry.get(ownerKeysAtom(owner)).length > 0;

/** apps/web's clearPendingKeysWhere: every matching draft's keys go, as its machine is removed. */
export const clearPendingKeysWhere = (
  registry: AtomRegistry.AtomRegistry,
  matches: (draftKey: string) => boolean,
) => {
  for (const owner of registry.get(pendingKeyOwnersAtom)) {
    if (matches(owner)) clearPendingKeys(registry, owner);
  }
};

export const appendPendingKeys = (
  current: PendingKeys,
  incoming: ReadonlyArray<DetectedKey>,
): PendingKeys => {
  const firstId = (current.at(-1)?.id ?? 0) + 1;
  return [...current, ...incoming.map((key, index) => ({ ...key, id: firstId + index }))];
};

/** Two names the same, or one the draft's saved references already use. */
export const hasDuplicateKeyNames = (keys: PendingKeys, savedNames: ReadonlyArray<string>) => {
  const names = new Set(savedNames);
  return keys.some((key) => {
    if (names.has(key.name)) return true;
    names.add(key.name);
    return false;
  });
};

/** The same pasted key, unrenamed: a save that finishes after an edit lands nothing. */
export const samePendingKey = (left: PendingKey, right: PendingKey) =>
  left.id === right.id &&
  left.name === right.name &&
  Redacted.value(left.value) === Redacted.value(right.value);

/** apps/web's `pastedSecretFiles` check: the server keeps pasted keys in files. */
export const storesPastedSecretsOf = (
  config: AsyncResult.AsyncResult<{ readonly pastedSecretFiles?: boolean }, unknown>,
) => Option.getOrNull(AsyncResult.value(config))?.pastedSecretFiles === true;
