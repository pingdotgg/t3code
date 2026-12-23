import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { makeSavedUserInputDrafts } from "@t3tools/client-runtime/state/saved-user-input-drafts";
import * as Atom from "effect/reactivity/Atom";

import { writeFileAtomically } from "../lib/atomic-file";
import { appAtomRegistry } from "./atom-registry";

export const userInputDraftsByRequestKeyAtom = Atom.make<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("mobile:user-input-drafts"));

/** Counts saved answers arriving, so an answer field that mounted before them shows them. */
export const userInputDraftsRestoredAtom = Atom.make(0).pipe(Atom.keepAlive);

async function savedUserInputDraftsFile() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, "composer-drafts");
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, "question-answers.json");
}

/** Open questions' answers, kept across a relaunch. Saved as the app leaves the foreground. */
export const savedUserInputDrafts = makeSavedUserInputDrafts({
  read: async () => {
    const file = await savedUserInputDraftsFile();
    return file.exists ? file.text() : undefined;
  },
  write: async (text) => writeFileAtomically(await savedUserInputDraftsFile(), text),
  get: () => ({ answers: appAtomRegistry.get(userInputDraftsByRequestKeyAtom) }),
  set: ({ answers }) => {
    appAtomRegistry.set(userInputDraftsByRequestKeyAtom, { ...answers });
    appAtomRegistry.update(userInputDraftsRestoredAtom, (count) => count + 1);
  },
});
