import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { CustomPage } from "@clerk/shared/types";
import * as Command from "effect/ui/Command";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { createElement, MessageSquare, Server, Smartphone, type IconNode } from "lucide";

import { DEFAULT_LOCALE, messagesFor } from "../../i18n/messages.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import type * as DesktopHost from "../../services/DesktopHost.ts";
import type * as T3Connect from "../../services/T3Connect.ts";

// apps/web/src/components/clerk/T3ConnectAccountPages.tsx: the account pages Clerk's user profile
// shows beside its own. Clerk owns each page's DOM node; each page mounts there as its own root,
// loaded on first open so the pages stay out of the main chunk.

export type T3ConnectAccountPageUrl = "mobile-clients" | "t3-connect" | "t3-chat";

const PAGES: ReadonlyArray<{
  readonly url: T3ConnectAccountPageUrl;
  readonly label: string;
  readonly icon: IconNode;
}> = [
  { url: "mobile-clients", label: msg("Mobile clients"), icon: Smartphone },
  { url: "t3-connect", label: "T3 Connect", icon: Server },
  { url: "t3-chat", label: "T3 Chat", icon: MessageSquare },
];

/** What the pages' own queries and commands read from the app, and its registry for AppClock. */
type AccountPageServices =
  | AtomRegistry.AtomRegistry
  | CloudAuth.CloudAuth
  | DesktopHost.DesktopHost
  | T3Connect.T3Connect;

/**
 * The roots of the account pages Clerk has mounted, keyed by Clerk's node. Clerk's mount and
 * unmount callbacks are a native boundary, so the roots run in a `FiberMap` that lives as long
 * as the app: Clerk's profile modal outlives whichever dialog opened it.
 */
export class AccountPageRoots extends Context.Service<
  AccountPageRoots,
  {
    /** The account pages as Clerk custom pages, for its user profile modal and user button. */
    readonly customPages: (locale: string) => ReadonlyArray<CustomPage>;
  }
>()("@t3tools/web-effect/components/clerk/accountPages/AccountPageRoots") {
  static readonly layer = Layer.effect(
    AccountPageRoots,
    Effect.gen(function* () {
      const roots = yield* FiberMap.make<HTMLDivElement>();
      const run = yield* FiberMap.runtime(roots)<AccountPageServices>();
      const pageRoot = (url: T3ConnectAccountPageUrl, locale: string, element: HTMLDivElement) =>
        Effect.promise(() => import("./AccountPageRoot.ts")).pipe(
          Effect.flatMap(({ AccountPageRoot }) =>
            BrowserHost.mountEffect(AccountPageRoot, { page: url, locale }, element),
          ),
          Effect.andThen(Effect.never),
          Effect.scoped,
        );
      return AccountPageRoots.of({
        customPages: (locale) => {
          const m = messagesFor(locale);
          return PAGES.map((page): CustomPage => ({
            label: m(page.label),
            url: page.url,
            mountIcon: (element) => {
              element.replaceChildren(createElement(page.icon, { class: "size-4" }));
            },
            unmountIcon: (element) => element?.replaceChildren(),
            mount: (element) => {
              run(element, pageRoot(page.url, locale, element));
            },
            // A run under the same key interrupts the root, then leaves the map empty.
            unmount: (element) => {
              if (element !== undefined) run(element, Effect.void);
            },
          }));
        },
      });
    }),
  );
}

/** The account pages as Clerk custom pages, for its user profile modal and user button. */
export const t3ConnectAccountCustomPages = Effect.fn("t3ConnectAccountCustomPages")(function* (
  locale: string,
) {
  const roots = yield* AccountPageRoots;
  return roots.customPages(locale);
});

/** apps/web's useT3ConnectAccountPage().open: Clerk's user profile on one of the pages. */
export class OpenT3ConnectAccountPage extends Command.Service<OpenT3ConnectAccountPage>()(
  "t3-connect/OpenT3ConnectAccountPage",
  {
    args: {
      page: Schema.Literals(["mobile-clients", "t3-connect", "t3-chat"]),
      locale: Schema.optional(Schema.String),
    },
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const auth = yield* CloudAuth.CloudAuth;
      const roots = yield* AccountPageRoots;
      return ({ page, locale }) =>
        auth.openUserProfile({
          startPath: `/${page}`,
          customPages: roots.customPages(locale ?? DEFAULT_LOCALE),
        });
    }),
  );
}
