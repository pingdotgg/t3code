import type { EditorView } from "@tiptap/pm/view";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { toastManager } from "~/components/ui/toast";
import { spaceMediaKind, type SpaceImageInsertion } from "@t2code/client-runtime/spaces";
import type { SpaceBlockId, SpacePageTarget } from "@t2code/contracts/spaces";

export type SpaceMediaChoice = "image" | "pdf" | "video";

export const SPACE_MEDIA_ACCEPT: Readonly<Record<SpaceMediaChoice, string>> = {
  image: "image/png,image/jpeg,image/gif,image/webp",
  pdf: "application/pdf",
  video: "video/mp4,video/webm",
};

export const SPACE_MEDIA_BATCH_LIMIT = 10;

export interface SpaceMediaPlaceholder {
  readonly id: string;
  readonly name: string;
  /** The root block the new block follows; null places it at the end of the page. */
  readonly anchorId: SpaceBlockId | null;
  readonly recordId: string | null;
  readonly percent: number;
  readonly status: "waiting" | "uploading" | "placing";
}

export interface SpaceMediaOwner {
  readonly add: (key: SpacePageTarget, original: File, name: string) => Promise<{ id: string }>;
  readonly addReplacement: (
    target: SpaceImageInsertion,
    blockId: SpaceBlockId,
    original: File,
    name: string,
  ) => Promise<{ id: string }>;
  readonly upload: (id: string) => Promise<unknown>;
  readonly insert: (id: string, target: SpaceImageInsertion) => Promise<unknown>;
  readonly reselectPlacement: (id: string, target: SpaceImageInsertion) => Promise<unknown>;
  readonly release: (id: string, target?: SpaceImageInsertion) => Promise<unknown>;
  readonly getSnapshot: () => {
    readonly records: readonly {
      readonly id: string;
      readonly phase: string;
      readonly placement?: { readonly block: { readonly id: SpaceBlockId } } | null;
    }[];
  };
}

export interface SpaceMediaView {
  readonly isDestroyed: boolean;
}

export type SpaceMediaStructure = "ready" | "saving" | "blocked";

export interface SpaceMediaIntakePorts<View extends SpaceMediaView = EditorView> {
  readonly owner: SpaceMediaOwner;
  readonly key: SpacePageTarget;
  readonly insertion: (view: View, anchorId: SpaceBlockId | undefined) => SpaceImageInsertion;
  /** Whether a file may be added: the page's media is writable, even while a save is in flight. */
  readonly writable: () => boolean;
  /** Whether a retained file may replace a block now. */
  readonly available: () => boolean;
  /** "saving" while an autosave is pending: a block can be placed once it clears. */
  readonly structure: () => SpaceMediaStructure;
  readonly onStructureChange: (listener: () => void) => () => void;
  /** Saves the page so a placed block's retained original can be released. */
  readonly save: () => Promise<void>;
  /** Removes the block when it is still an empty paragraph. */
  readonly dropEmptyParagraph: (view: View, blockId: SpaceBlockId) => void;
}

export interface SpaceMediaAddOptions {
  readonly anchorId?: SpaceBlockId | null;
  /** An empty paragraph (the slash command's) that the first new block replaces. */
  readonly emptyId?: SpaceBlockId | null;
}

interface Ticket {
  readonly id: string;
  readonly name: string;
  readonly file: File | null;
  readonly replaceId: SpaceBlockId | null;
  readonly emptyId: SpaceBlockId | null;
  readonly anchorId: SpaceBlockId | null;
  readonly after: Ticket | null;
  recordId: string | null;
  placedId: SpaceBlockId | null;
  percent: number;
  status: SpaceMediaPlaceholder["status"];
}

const messageOf = (error: unknown) =>
  error instanceof Error && error.message ? error.message : undefined;

/**
 * One editor's media pipeline: files from the slash menu, paste, drop or the handle menu are
 * added, uploaded and placed one at a time, each after the block the gesture named.
 */
export class SpaceMediaIntake<View extends SpaceMediaView = EditorView> {
  readonly #ports: SpaceMediaIntakePorts<View>;
  readonly #listeners = new Set<() => void>();
  readonly #waiters = new Set<() => void>();
  #tickets: readonly Ticket[] = [];
  #snapshot: readonly SpaceMediaPlaceholder[] = [];
  #queue: Promise<void> = Promise.resolve();
  #sequence = 0;
  #view: View | null = null;

  constructor(ports: SpaceMediaIntakePorts<View>) {
    this.#ports = ports;
  }

  /** The editor view the intake places blocks in; set while the editor is mounted. */
  attach(view: View) {
    this.#view = view;
  }
  detach(view: View) {
    if (this.#view !== view) return;
    this.#view = null;
    for (const wake of this.#waiters) wake();
  }
  #insertion(anchorId: SpaceBlockId | undefined) {
    const view = this.#view;
    if (!view || view.isDestroyed) throw new Error("The editor is not available");
    return this.#ports.insertion(view, anchorId);
  }

  getSnapshot = () => this.#snapshot;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #anchorOf(ticket: Ticket): SpaceBlockId | null {
    return ticket.after ? (ticket.after.placedId ?? this.#anchorOf(ticket.after)) : ticket.anchorId;
  }
  #emit() {
    this.#snapshot = this.#tickets.map((ticket) => ({
      id: ticket.id,
      name: ticket.name,
      anchorId: this.#anchorOf(ticket),
      recordId: ticket.recordId,
      percent: ticket.percent,
      status: ticket.status,
    }));
    for (const listener of this.#listeners) listener();
  }
  #set(ticket: Ticket, status: Ticket["status"], percent: number) {
    ticket.status = status;
    ticket.percent = percent;
    this.#emit();
  }

  /** Adds the files after the anchor block; unsupported types and files past the limit are reported. */
  add(files: readonly File[], options: SpaceMediaAddOptions = {}) {
    if (!this.#ports.writable()) {
      toastManager.add({ type: "error", title: m(msg("That action isn't available here")) });
      return;
    }
    const supported = files.filter((file) => spaceMediaKind(file.type) !== null);
    if (supported.length < files.length)
      toastManager.add({ type: "error", title: m(msg("This file type can't be added to a page")) });
    if (supported.length > SPACE_MEDIA_BATCH_LIMIT)
      toastManager.add({
        type: "error",
        title: m(msg("Only the first 10 files were added")),
      });
    let previous: Ticket | null = null;
    for (const file of supported.slice(0, SPACE_MEDIA_BATCH_LIMIT)) {
      const ticket: Ticket = {
        id: `upload-${++this.#sequence}`,
        name: file.name,
        file,
        replaceId: null,
        emptyId: previous ? null : (options.emptyId ?? null),
        anchorId: options.anchorId ?? null,
        after: previous,
        recordId: null,
        placedId: null,
        percent: 0,
        status: "waiting",
      };
      this.#enqueue(ticket);
      previous = ticket;
    }
  }

  /** Swaps the file of a media block, which keeps its place and caption. */
  replace(blockId: SpaceBlockId, file: File) {
    if (spaceMediaKind(file.type) === null) {
      toastManager.add({ type: "error", title: m(msg("This file type can't be added to a page")) });
      return;
    }
    if (!this.#ports.available()) {
      toastManager.add({ type: "error", title: m(msg("That action isn't available here")) });
      return;
    }
    this.#enqueue({
      id: `upload-${++this.#sequence}`,
      name: file.name,
      file,
      replaceId: blockId,
      emptyId: null,
      anchorId: blockId,
      after: null,
      recordId: null,
      placedId: null,
      percent: 0,
      status: "waiting",
    });
  }

  /** Continues a retained upload from where it stopped, placing it at the end of the page. */
  resume(recordId: string, name: string) {
    this.#enqueue({
      id: `upload-${++this.#sequence}`,
      name,
      file: null,
      replaceId: null,
      emptyId: null,
      anchorId: null,
      after: null,
      recordId,
      placedId: null,
      percent: 0,
      status: "waiting",
    });
  }

  /** Opens the file picker for one kind of media, then adds the chosen files. */
  pick(choice: SpaceMediaChoice, options: SpaceMediaAddOptions = {}) {
    this.#choose(SPACE_MEDIA_ACCEPT[choice], true, (files) => this.add(files, options));
  }
  pickReplacement(blockId: SpaceBlockId) {
    this.#choose(Object.values(SPACE_MEDIA_ACCEPT).join(","), false, (files) => {
      const [file] = files;
      if (file) this.replace(blockId, file);
    });
  }
  #choose(accept: string, multiple: boolean, use: (files: readonly File[]) => void) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.hidden = true;
    const done = () => input.remove();
    input.addEventListener(
      "change",
      () => {
        const files = Array.from(input.files ?? []);
        done();
        if (files.length) use(files);
      },
      { once: true },
    );
    input.addEventListener("cancel", done, { once: true });
    document.body.append(input);
    input.click();
  }

  #enqueue(ticket: Ticket) {
    this.#tickets = [...this.#tickets, ticket];
    this.#emit();
    this.#queue = this.#queue.then(() => this.#process(ticket));
  }

  async #process(ticket: Ticket) {
    const { owner } = this.#ports;
    try {
      this.#set(ticket, "uploading", 10);
      if (ticket.file) {
        const record = ticket.replaceId
          ? await owner.addReplacement(
              this.#insertion(undefined),
              ticket.replaceId,
              ticket.file,
              ticket.name,
            )
          : await owner.add(this.#ports.key, ticket.file, ticket.name);
        ticket.recordId = record.id;
      }
      const recordId = ticket.recordId;
      if (!recordId) throw new Error("The upload has no retained original");
      const phase = owner.getSnapshot().records.find((record) => record.id === recordId)?.phase;
      if (phase === "original" || phase === "minting" || phase === "upload") {
        this.#set(ticket, "uploading", 40);
        await owner.upload(recordId);
      }
      this.#set(ticket, "placing", 80);
      await this.#place(ticket, recordId);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: m(msg("Couldn't add the file")),
        description: messageOf(error),
      });
    } finally {
      this.#tickets = this.#tickets.filter((candidate) => candidate !== ticket);
      this.#emit();
    }
  }

  /** Waits, without polling, for a pending save to clear; gives up when the editor goes away. */
  #settled() {
    const { structure, onStructureChange } = this.#ports;
    if (structure() !== "saving") return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wake = () => {
        this.#waiters.delete(wake);
        unsubscribe();
        resolve();
      };
      const unsubscribe = onStructureChange(() => {
        if (structure() !== "saving") wake();
      });
      this.#waiters.add(wake);
    });
  }

  /** A refused position proof is retried once against the current page before the file waits for the user. */
  async #place(ticket: Ticket, recordId: string) {
    const { owner } = this.#ports;
    await this.#settled();
    const insertion = this.#insertion(this.#anchorOf(ticket) ?? undefined);
    try {
      await owner.insert(recordId, insertion);
    } catch (error) {
      const retained = owner.getSnapshot().records.find((record) => record.id === recordId);
      if (retained?.phase !== "preparing") throw error;
      await owner.reselectPlacement(recordId, insertion);
      await owner.insert(recordId, this.#insertion(this.#anchorOf(ticket) ?? undefined));
    }
    ticket.placedId =
      owner.getSnapshot().records.find((record) => record.id === recordId)?.placement?.block.id ??
      null;
    if (ticket.emptyId && this.#view) this.#ports.dropEmptyParagraph(this.#view, ticket.emptyId);
    try {
      await this.#ports.save();
      await owner.release(recordId, insertion);
    } catch {
      // The block is in the page; the retained original stays listed until a save lets it go.
    }
  }
}
