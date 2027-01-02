import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Subscription from "effect/ui/Subscription";

import type { ShortcutContext } from "../lib/keybindings.ts";
import { composerOwnsPress } from "./composer/shortcutOwner.ts";
import { focusedActiveElement } from "../lib/ownerWindow.ts";

/** Named values a keybinding `when` clause reads, as one part of a thread publishes them. */
export const ShortcutValues = Schema.Record(Schema.String, Schema.Boolean);
export type ShortcutValues = typeof ShortcutValues.Type;

/**
 * Who publishes a part of a thread's shortcut context: the thread view (its terminal drawer,
 * right panel and turn), the right panel (whether it shows a preview) and the composer (whether
 * it is empty, needs a modifier to send, or has its model picker open).
 */
export type ShortcutSource = "thread" | "panel" | "composer";

export interface ThreadShortcutContextShape {
  /** Every part the thread's newest publishers give, merged; now and on every change. */
  readonly watch: (threadId: string) => Stream.Stream<ShortcutValues>;
  /** Shows `values` as the thread's `source` part while the returned stream runs. */
  readonly publish: (
    threadId: string,
    source: ShortcutSource,
    values: ShortcutValues,
  ) => Stream.Stream<never>;
}

const SOURCES: ReadonlyArray<ShortcutSource> = ["thread", "panel", "composer"];

const make = (): ThreadShortcutContextShape => {
  type Entry = { readonly source: ShortcutSource; readonly values: ShortcutValues };
  const published = new Map<string, Array<Entry>>();
  const watchers = new Map<string, Set<(values: ShortcutValues) => void>>();
  const merged = (threadId: string): ShortcutValues => {
    const entries = published.get(threadId) ?? [];
    return Object.assign(
      {},
      ...SOURCES.map(
        (source) => entries.findLast((entry) => entry.source === source)?.values ?? {},
      ),
    );
  };
  const notify = (threadId: string) => {
    const values = merged(threadId);
    for (const watcher of watchers.get(threadId) ?? []) watcher(values);
  };
  return {
    watch: (threadId) =>
      Stream.callback<ShortcutValues>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const watcher = (values: ShortcutValues) => Queue.offerUnsafe(queue, values);
            const set = watchers.get(threadId) ?? new Set();
            set.add(watcher);
            watchers.set(threadId, set);
            watcher(merged(threadId));
            return watcher;
          }),
          (watcher) =>
            Effect.sync(() => {
              const set = watchers.get(threadId);
              set?.delete(watcher);
              if (set?.size === 0) watchers.delete(threadId);
            }),
        ),
      ),
    publish: (threadId, source, values) =>
      Stream.callback<never>(() =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const entry: Entry = { source, values };
            published.set(threadId, [...(published.get(threadId) ?? []), entry]);
            notify(threadId);
            return entry;
          }),
          (entry) =>
            Effect.sync(() => {
              const remaining = (published.get(threadId) ?? []).filter((item) => item !== entry);
              if (remaining.length === 0) published.delete(threadId);
              else published.set(threadId, remaining);
              notify(threadId);
            }),
        ),
      ),
  };
};

/**
 * apps/web's getShortcutContext for one thread: what the parts of its chat publish, for every
 * shortcut handled in that chat's scope (its composer, thread keys, right panel and terminal).
 * One per window, so nothing provides it.
 */
export class ThreadShortcutContext extends Context.Reference<ThreadShortcutContextShape>(
  "@t3tools/web-effect/components/ThreadShortcutContext",
  { defaultValue: make },
) {}

/** A stable key for a publication, so a subscription restarts only when the values change. */
export const shortcutValuesKey = (values: ShortcutValues) =>
  Object.keys(values)
    .sort()
    .map((name) => `${name}=${values[name] === true ? 1 : 0}`)
    .join(",");

/**
 * apps/web's composerFocus: focus is in a composer's prompt, in the pane whose shortcuts these are
 * (the side chat with thread id `sideChat`, or the main chat when null).
 */
export const composerFocusIn = (sideChat: string | null): boolean => {
  const active = typeof document === "undefined" ? null : focusedActiveElement();
  if (typeof Element === "undefined" || !(active instanceof Element)) return false;
  return active.closest("[data-composer-key]") !== null && composerOwnsPress(sideChat, active);
};

/**
 * What a shortcut in the chat's scope reads, as apps/web's getShortcutContext: the parts the chat
 * published, then where focus sits now. `turnRunning` and `draftThreadRoute` come from the reader.
 */
export const chatShortcutContext = (
  published: ShortcutValues,
  sideChat: string | null,
  own: ShortcutContext,
): ShortcutContext => ({
  terminalOpen: false,
  previewOpen: false,
  rightPanelOpen: false,
  modelPickerOpen: false,
  composerEmpty: false,
  composerRequiresModifier: false,
  ...published,
  composerFocus: composerFocusIn(sideChat),
  ...own,
});

/**
 * apps/web's threadShortcutContext, which the sidebar and terminal drawer read: the thread's
 * terminal drawer, preview and right panel, and its model picker.
 */
export const threadPanelsContext = (published: ShortcutValues): ShortcutContext => ({
  terminalOpen: published["terminalOpen"] === true,
  previewOpen: published["previewOpen"] === true,
  rightPanelOpen: published["rightPanelOpen"] === true,
  modelPickerOpen: published["modelPickerOpen"] === true,
});

/** apps/web's pull request and issue pages' getShortcutContext: no terminal, preview or picker. */
export const PAGE_SHORTCUT_CONTEXT: ShortcutContext = {
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  modelPickerOpen: false,
};

/**
 * apps/web's PULL_REQUESTS_PANEL_REF and ISSUES_PANEL_REF: the pages' own panels, whose shortcut
 * context App reads in place of a thread's.
 */
export const pagePanelShortcutId = (page: "PullRequests" | "Issues") =>
  page === "PullRequests" ? "pull-requests-panel" : "issues-panel";

/** Publishes whether the page's panel is open, for App's shortcuts limited to an open panel. */
export const publishPagePanelOpen = (page: "PullRequests" | "Issues", open: boolean) =>
  Subscription.make(`page-panel:${page}`, open, () =>
    Stream.unwrap(
      Effect.map(ThreadShortcutContext, (context) =>
        context.publish(pagePanelShortcutId(page), "panel", { rightPanelOpen: open }),
      ),
    ),
  );

/** A component's subscription to a thread's shortcut context, as `toMessage` wraps it. */
export const watchShortcutContext = <M>(
  threadId: string,
  toMessage: (values: ShortcutValues) => M,
) =>
  Stream.unwrap(
    Effect.map(ThreadShortcutContext, (context) =>
      context.watch(threadId).pipe(Stream.map(toMessage)),
    ),
  );
