import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import type { EnvironmentId, ThreadId } from "@t2code/contracts";
import {
  SpaceKnownMark,
  type SpaceBlockId,
  type SpacePageSummary,
  type SpaceReferenceResolveInput,
} from "@t2code/contracts/spaces";
import { Schema } from "effect";
import type { SpaceReferenceController } from "@t2code/client-runtime/spaces";

export type SpaceMentionMark = Extract<
  SpaceKnownMark,
  { type: "page_mention" | "block_mention" | "thread_mention" }
>;
export type SpacePageMentionMark = Exclude<SpaceMentionMark, { type: "thread_mention" }>;
export type SpaceThreadMentionMark = Extract<SpaceMentionMark, { type: "thread_mention" }>;
export interface SpaceMentionSelection {
  readonly current: () => boolean;
  readonly insert: (mark: SpaceMentionMark, label: string) => boolean;
}
type Presentation =
  | { status: "resolved"; title: string; icon?: string }
  | { status: "unavailable" }
  | { status: "idle" };
const decode = Schema.decodeOption(SpaceKnownMark, { onExcessProperty: "error" });
export class SpaceMentionController {
  readonly #source: SpaceReferenceController;
  readonly #environmentId: EnvironmentId;
  readonly #current: () => boolean;
  readonly #titles = new Map<string, Presentation>();
  readonly #listeners = new Set<() => void>();
  #version = 0;
  constructor(
    source: SpaceReferenceController,
    environmentId: EnvironmentId,
    current: () => boolean = () => true,
  ) {
    this.#source = source;
    this.#environmentId = environmentId;
    this.#current = current;
  }
  current() {
    return this.#current() && this.#source.current();
  }
  supported() {
    return this.current() && this.#source.canSearch() && this.#source.canResolve();
  }
  getSnapshot = () => this.#version;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  #target(mark: SpaceMentionMark): SpaceReferenceResolveInput["target"] | null {
    if (
      mark.type === "thread_mention" ||
      decode(mark)._tag !== "Some" ||
      mark.target.environmentId !== this.#environmentId
    )
      return null;
    return mark.type === "page_mention"
      ? { kind: "page", pageId: mark.target.pageId }
      : mark.type === "block_mention"
        ? { kind: "block", blockId: mark.target.blockId }
        : null;
  }
  get environmentId() {
    return this.#environmentId;
  }
  canActivate(mark: SpacePageMentionMark) {
    return this.current() && this.#source.canResolve() && !!this.#target(mark);
  }
  presentation(mark: SpacePageMentionMark): Presentation {
    const target = this.#target(mark);
    return this.canActivate(mark) && target
      ? (this.#titles.get(JSON.stringify(target)) ?? { status: "idle" })
      : { status: "unavailable" };
  }
  async #resolve(target: SpaceReferenceResolveInput["target"]) {
    if (!this.current() || !this.#source.canResolve()) return null;
    const result = await this.#source.resolve(target);
    if (!this.current()) return null;
    const key = JSON.stringify(target),
      valid = result?.current();
    this.#titles.delete(key);
    this.#titles.set(
      key,
      valid && result && result.page.title.length <= 512
        ? {
            status: "resolved",
            title: result.page.title || m(msg("Untitled page")),
            ...(result.page.icon ? { icon: result.page.icon } : {}),
          }
        : { status: "unavailable" },
    );
    if (this.#titles.size > 20) this.#titles.delete(this.#titles.keys().next().value!);
    this.#version++;
    for (const listener of this.#listeners) listener();
    return valid ? result : null;
  }
  async activate(mark: SpacePageMentionMark) {
    const target = this.#target(mark);
    return target ? ((await this.#resolve(target))?.current() ?? null) : null;
  }
  /** Mentions a search hit already read from this environment; the label is the page title or block text. */
  insertHit(
    hit: {
      readonly page: SpacePageSummary;
      readonly blockId?: SpaceBlockId | undefined;
      readonly snippet: string;
    },
    selection: SpaceMentionSelection,
  ) {
    if (!this.supported() || !selection.current()) return false;
    const target = { environmentId: this.#environmentId, pageId: hit.page.id };
    const mark: SpaceMentionMark = hit.blockId
      ? { type: "block_mention", version: 1, target: { ...target, blockId: hit.blockId } }
      : { type: "page_mention", version: 1, target };
    const label = hit.blockId
      ? hit.snippet || hit.page.title || m(msg("Block"))
      : hit.page.title || m(msg("Untitled page"));
    return selection.insert(mark, label);
  }
  insertThread(
    thread: { readonly threadId: ThreadId; readonly title: string },
    selection: SpaceMentionSelection,
  ) {
    if (!this.current() || !selection.current()) return false;
    return selection.insert(
      {
        type: "thread_mention",
        version: 1,
        target: { environmentId: this.#environmentId, threadId: thread.threadId },
      },
      thread.title || m(msg("Untitled session")),
    );
  }
}
