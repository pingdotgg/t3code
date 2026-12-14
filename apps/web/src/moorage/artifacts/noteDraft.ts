import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type MoorageArtifact,
  MoorageArtifactChangedError,
  type MoorageNoteNode,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { useEffect, useState, useSyncExternalStore } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { reasonOf, run } from "./change";
import { artifactsEnvironment } from "./data";
import { EMPTY_NOTE } from "./kinds";

interface Written {
  readonly title: string;
  readonly note: MoorageNoteNode;
}
type Typed = Partial<Written>;
type Version = Written & { readonly revision: number };

export interface NoteState extends Written {
  /** "changed": somebody else changed what was typed here too, so a person has to choose. */
  readonly status: "saved" | "saving" | "not-saved" | "changed";
  readonly problem: string | null;
  /** Goes up when the text on screen has to give way to another one. */
  readonly replaced: number;
}

const PAUSE = 1_000;
const LONGEST_WAIT = 10_000;

const isChanged = Schema.is(MoorageArtifactChangedError);
/** The editor and the server name the same fields in another order, or leave out empty ones. */
const plain = (note: MoorageNoteNode): unknown => JSON.parse(JSON.stringify(note));
const sameNote = (a: MoorageNoteNode, b: MoorageNoteNode) => Equal.equals(plain(a), plain(b));
const versionOf = ({ title, note, revision }: MoorageArtifact): Version => ({
  title,
  note: note ?? EMPTY_NOTE,
  revision,
});

/**
 * One note while it is written. It lives outside the page, so that what was typed last is still
 * saved after the note was closed, and stays through a lost connection or a reload.
 */
class NoteDraft {
  readonly #environmentId: EnvironmentId;
  readonly #number: number;
  readonly #storeKey: string;
  readonly #listeners = new Set<() => void>();
  /** The server's text that the typed one was made from. */
  #base: Version;
  #typed: Typed = {};
  #other: Version | null = null;
  #sending = false;
  #seen: MoorageArtifact | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #typedSince = 0;
  #stopWaiting: (() => void) | null = null;
  #state: NoteState;

  constructor(environmentId: EnvironmentId, artifact: MoorageArtifact) {
    this.#environmentId = environmentId;
    this.#number = artifact.number;
    this.#storeKey = `moorage:note:${environmentId}:${artifact.number}`;
    const left = this.#readStored();
    this.#base = left?.base ?? versionOf(artifact);
    this.#typed = left?.typed ?? {};
    this.#state = {
      ...this.#base,
      ...this.#typed,
      status: left === null ? "saved" : "not-saved",
      problem: null,
      replaced: 0,
    };
  }

  readonly read = () => this.#state;

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    drafts.set(this.#storeKey, this);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size > 0) return;
      if (this.#timer !== undefined) this.#save();
      this.#letGo();
    };
  };

  write(changes: Typed) {
    this.#typed = { ...this.#typed, ...changes };
    const { status } = this.#state;
    this.#show({ ...changes, status: status === "saved" ? "saving" : status });
    if (this.#other !== null) return this.store();
    if (this.#timer === undefined) this.#typedSince = Date.now();
    const waited = Date.now() - this.#typedSince;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(this.#save, Math.min(PAUSE, Math.max(0, LONGEST_WAIT - waited)));
  }

  /** The server's note as it was read last. */
  follow(artifact: MoorageArtifact) {
    this.#seen = artifact;
    if (this.#sending) return;
    if (artifact.revision > (this.#other ?? this.#base).revision) this.#meet(versionOf(artifact));
    else if (this.#state.status === "not-saved" && artifact.removedAt === null) this.#save();
  }

  readonly retry = () => this.#save();

  readonly keepMine = () => {
    if (this.#other === null) return;
    this.#base = this.#other;
    this.#other = null;
    this.#save();
  };

  readonly takeOther = () => {
    if (this.#other === null) return;
    this.#base = this.#other;
    this.#other = null;
    this.#typed = {};
    this.#saved(true);
  };

  /** Keeps what is not saved yet in this browser. */
  store() {
    if (Object.keys(this.#typed).length === 0) return;
    try {
      localStorage.setItem(
        this.#storeKey,
        JSON.stringify({ base: this.#base, typed: this.#typed }),
      );
    } catch {
      // No room: the text is still on screen and still tried again.
    }
  }

  #readStored(): { readonly base: Version; readonly typed: Typed } | null {
    try {
      return JSON.parse(localStorage.getItem(this.#storeKey) ?? "null");
    } catch {
      return null;
    }
  }

  #show(changes: Partial<NoteState>) {
    this.#state = { ...this.#state, ...changes };
    for (const listener of this.#listeners) listener();
  }

  #saved(replace = false) {
    localStorage.removeItem(this.#storeKey);
    this.#show({
      title: this.#base.title,
      status: "saved",
      problem: null,
      ...(replace ? { note: this.#base.note, replaced: this.#state.replaced + 1 } : {}),
    });
    this.#letGo();
  }

  #letGo() {
    const idle = this.#listeners.size === 0 && !this.#sending && this.#timer === undefined;
    if (idle && this.#state.status !== "not-saved") drafts.delete(this.#storeKey);
  }

  #save = () => {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#sending || this.#other !== null) return;
    const { title, note } = this.#typed;
    // A note can't be without a name; leaving the field gives it one.
    const changes: Typed = {
      ...(title === undefined || title.trim() === "" ? {} : { title: title.trim() }),
      ...(note === undefined ? {} : { note }),
    };
    if (Object.keys(changes).length === 0) {
      this.#show({ status: "saved", problem: null });
      return;
    }
    const phase = environmentPresentations.connectionPhaseAtom(this.#environmentId);
    if (appAtomRegistry.get(phase) !== "connected") {
      this.#failed("The server can't be reached. It is saved as soon as it is back.");
      return;
    }
    this.#stopWaiting?.();
    this.#stopWaiting = null;
    void this.#send(changes);
  };

  async #send(changes: Typed) {
    this.#sending = true;
    this.#show({ status: "saving", problem: null });
    const result = await run(artifactsEnvironment.update, {
      environmentId: this.#environmentId,
      input: { number: this.#number, expectedRevision: this.#base.revision, ...changes },
    });
    if (result._tag === "Success") {
      this.#sending = false;
      this.#settle(result.value.revision, changes);
      return;
    }
    const error = squashAtomCommandFailure(result);
    const now = isChanged(error) ? await this.#readNow() : null;
    this.#sending = false;
    if (now === null) this.#failed(reasonOf(error));
    // The answer to an earlier save was lost, and that save is what changed the note.
    else if (
      (changes.title === undefined || changes.title === now.title) &&
      (changes.note === undefined || sameNote(changes.note, now.note))
    )
      this.#settle(now.revision, changes);
    else this.#meet(now);
  }

  async #readNow() {
    const result = await executeAtomQuery(
      appAtomRegistry,
      artifactsEnvironment.artifact({
        environmentId: this.#environmentId,
        input: { number: this.#number },
      }),
      { reportFailure: false, reportDefect: false, refresh: true },
    );
    return result._tag === "Success" ? versionOf(result.value) : null;
  }

  #settle(revision: number, sent: Typed) {
    this.#base = { ...this.#base, ...sent, revision };
    const { title, note } = this.#typed;
    this.#typed = {
      ...(title === undefined || title.trim() === sent.title ? {} : { title }),
      ...(note === undefined || note === sent.note ? {} : { note }),
    };
    if (Object.keys(this.#typed).length === 0) this.#saved();
    else if (this.#timer === undefined) this.#save();
    // What somebody else changed while this was on its way.
    if (!this.#sending && this.#seen !== null && this.#seen.revision > revision)
      this.#meet(versionOf(this.#seen));
  }

  /** Another text than the one this one was made from. */
  #meet(other: Version) {
    const { title, note } = this.#typed;
    const clashes =
      (title !== undefined && other.title !== this.#base.title) ||
      (note !== undefined && !sameNote(other.note, this.#base.note));
    if (clashes) {
      this.#other = other;
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.store();
      this.#show({ status: "changed", problem: null });
      return;
    }
    const replace = note === undefined && !sameNote(other.note, this.#base.note);
    this.#base = other;
    if (title === undefined && note === undefined) {
      this.#saved(replace);
      return;
    }
    this.#show({
      ...(title === undefined ? { title: other.title } : {}),
      ...(replace ? { note: other.note, replaced: this.#state.replaced + 1 } : {}),
    });
    this.#save();
  }

  #failed(problem: string) {
    this.store();
    this.#show({ status: "not-saved", problem });
    this.#stopWaiting ??= appAtomRegistry.subscribe(
      environmentPresentations.connectionPhaseAtom(this.#environmentId),
      (phase) => {
        if (phase === "connected") this.#save();
      },
    );
  }
}

const drafts = new Map<string, NoteDraft>();

globalThis.window?.addEventListener("pagehide", () => {
  for (const draft of drafts.values()) draft.store();
});

function draftOf(environmentId: EnvironmentId, artifact: MoorageArtifact) {
  const key = `moorage:note:${environmentId}:${artifact.number}`;
  const known = drafts.get(key);
  if (known) return known;
  const draft = new NoteDraft(environmentId, artifact);
  drafts.set(key, draft);
  return draft;
}

/** The note as it stands on screen, and what writes to it. One per note: key its reader by number. */
export function useNoteDraft(environmentId: EnvironmentId, artifact: MoorageArtifact) {
  const [draft] = useState(() => draftOf(environmentId, artifact));
  const state = useSyncExternalStore(draft.subscribe, draft.read);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the draft, which lives outside React, what the server holds now
  useEffect(() => draft.follow(artifact), [draft, artifact]);
  return { draft, state };
}
