import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as UiAtom from "effect/ui/UiAtom";

import { storedAtom, storedJson } from "../../lib/storage.ts";

// apps/web's threadDetailsExpandedStore: whether a thread's details show all of its pull requests
// or issues, kept per thread in localStorage so the card's remounts and a reload keep it open.

export type ThreadDetailsExpandableSection = "pullRequests" | "issues";

const SECTIONS: ReadonlyArray<ThreadDetailsExpandableSection> = ["pullRequests", "issues"];

const storageKey = (ref: ScopedThreadRef, section: ThreadDetailsExpandableSection) =>
  `t3code:thread-details-expanded:v1:${threadKey(ref)}:${section}`;

const expandedAtom = Atom.family((key: string) =>
  key === "" ? Atom.make(false).pipe(Atom.keepAlive) : storedAtom(key, Schema.Boolean, () => false),
);

// A reader picks one member of a family, so each section is its own share of the same Atoms.
/** Read with `threadDetailsExpandedKey`; a draft without a thread keeps nothing. */
export const ThreadDetailsPullRequestsExpanded = UiAtom.family(expandedAtom, {
  name: "ThreadDetailsPullRequestsExpanded",
  schema: Schema.Boolean,
});

export const ThreadDetailsIssuesExpanded = UiAtom.family(expandedAtom, {
  name: "ThreadDetailsIssuesExpanded",
  schema: Schema.Boolean,
});

export const threadDetailsExpandedKey = (
  ref: ScopedThreadRef | null,
  section: ThreadDetailsExpandableSection,
) => (ref === null ? "" : storageKey(ref, section));

/** Forgets a deleted thread's lists. */
export const forgetThreadDetailsExpanded = (ref: ScopedThreadRef) =>
  Effect.forEach(
    SECTIONS,
    (section) => storedJson(storageKey(ref, section), Schema.Boolean).remove,
    {
      discard: true,
    },
  );
