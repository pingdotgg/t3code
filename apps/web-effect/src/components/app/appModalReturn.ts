import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { withoutCitationHash } from "../../lib/markdown/citations.ts";
import { storedSessionJson } from "../../lib/storage.ts";
import type { AppRoute } from "../../routes.ts";

type Tag = AppRoute["_tag"];

/** Settings, Usage and Wrapped open as modals over the last main-app view. */
const MODAL_PAGES: ReadonlySet<string> = new Set<Tag>([
  "Settings",
  "SettingsSection",
  "Usage",
  "Wrapped",
]);
/** Pages that render without the app shell, so they are never a page to return to. */
const SHELL_LESS_PAGES: ReadonlySet<string> = new Set<Tag>([
  "Pair",
  "ConnectCli",
  "ConnectAgent",
  "ApproveAgent",
  "Guest",
]);
const UTILITY_PAGES: ReadonlySet<string> = new Set<Tag>([
  "ProjectLanding",
  "PullRequests",
  "Issues",
  "Workflows",
]);

const HistoryEntry = Schema.Struct({ index: Schema.Number, url: Schema.String });
type HistoryEntry = typeof HistoryEntry.Type;

// Modal entries left as forward history when a modal closed on the document's first entry. Kept
// in session storage because going Back past that entry and Forward again reloads the document.
const dismissedEntries = storedSessionJson(
  "t3code.effect.dismissedAppModalEntries",
  Schema.Array(HistoryEntry),
);

const entryOf = (location: Router.Location): HistoryEntry => ({
  index: location.index,
  url: location.url + location.hash,
});

const sameEntry = (a: HistoryEntry) => (b: HistoryEntry) => a.index === b.index && a.url === b.url;

/**
 * apps/web's mainAppLocation: leaves Settings or Usage for the page that opened it, by going back
 * through history so closing never adds a Back stop.
 */
export class CloseAppModal extends Command.Service<CloseAppModal>()("t3/CloseAppModal", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const router = yield* Router.Router;
      const initialIndex = router.location().index;
      let mainUrl: string | null = null;
      let returnUrl: string | null = null;
      let returnIndex: number | null = null;
      let modalEntries: Array<HistoryEntry> = [];
      let previous: Router.Location | null = null;
      // The project importer opened straight from a modal, and the page that modal opened over.
      let importerOverModal: { readonly index: number; readonly returnIndex: number } | null = null;
      let pendingPush: { readonly index: number; readonly url: string } | null = null;
      let dismissed = dismissedEntries.readOr([]);
      const dismiss = (entries: ReadonlyArray<HistoryEntry>) => {
        dismissed = entries.slice(-50);
        dismissedEntries.write(dismissed);
      };

      // A Go to an entry index; the Router offers it only as the retry of a blocked one.
      const moveTo = (index: number) => router.retry({ _tag: "Go", index });

      const record = Effect.fn("CloseAppModal.record")(function* (location: Router.Location) {
        const from = previous;
        previous = location;
        const entry = entryOf(location);
        // A push drops every forward entry, and a replace its own.
        const kept =
          location.action === "push"
            ? dismissed.filter((e) => e.index < entry.index)
            : location.action === "replace"
              ? dismissed.filter((e) => e.index !== entry.index)
              : dismissed;
        if (kept.length !== dismissed.length) dismiss(kept);
        const tag = location.route._tag;
        const importer = importerOverModal;
        // A hash change within the importer keeps it.
        importerOverModal =
          importer !== null && location.index === importer.index && tag === "Welcome"
            ? importer
            : null;
        if (pendingPush !== null) {
          const { index, url } = pendingPush;
          pendingPush = null;
          if (location.index === index) {
            yield* router.navigate(url);
            return;
          }
        }
        // Leaving that importer forward closes the modal too: step back to the page it opened
        // over and push again, so the modal's entries are dropped as when it closes.
        if (
          importer !== null &&
          location.action === "replace" &&
          location.index === importer.index &&
          tag !== "Welcome"
        ) {
          pendingPush = { index: importer.returnIndex, url: entry.url };
          yield* moveTo(importer.returnIndex);
          return;
        }
        // Forward onto a dismissed modal returns to the page it closed to instead of reopening it.
        if (location.action === "pop" && from !== null && dismissed.some(sameEntry(entry))) {
          yield* moveTo(from.index);
          return;
        }
        if (MODAL_PAGES.has(tag)) {
          modalEntries.push(entry);
          return;
        }
        if (SHELL_LESS_PAGES.has(tag)) return;
        if (
          tag === "Welcome" &&
          modalEntries.length > 0 &&
          returnIndex !== null &&
          returnIndex >= initialIndex
        ) {
          importerOverModal = { index: entry.index, returnIndex };
        }
        modalEntries = [];
        const hash = withoutCitationHash(location.hash);
        returnUrl = location.url + hash;
        // Only an entry that is exactly the return location can be stepped back to.
        returnIndex = hash === location.hash ? location.index : null;
        if (!UTILITY_PAGES.has(tag)) mainUrl = returnUrl;
      });

      yield* router.changes.pipe(Stream.runForEach(record), Effect.forkScoped);

      return () =>
        Effect.gen(function* () {
          const url = returnUrl ?? mainUrl ?? "/";
          const target = returnIndex;
          const steps = router.location().index - (target ?? Number.NaN);
          if (target === null || target < initialIndex || !(steps > 0)) {
            yield* router.navigate(url, { replace: true });
            return Component.noop;
          }
          // Stepping back past this document's first entry reloads the page, so return to that
          // entry itself: the modal stays a forward stop rather than becoming a duplicate back stop.
          if (target === initialIndex) {
            dismiss([...dismissed, ...modalEntries]);
            yield* moveTo(target);
            return Component.noop;
          }
          // Go back to the entry before the return page and push it again: only a push drops the
          // modal's entries from forward history, and reusing the old entry avoids a duplicate stop.
          yield* moveTo(target - 1);
          yield* router.changes.pipe(
            Stream.filter((location) => location.index === target - 1),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* router.navigate(url);
          return Component.noop;
        });
    }),
  );
}
