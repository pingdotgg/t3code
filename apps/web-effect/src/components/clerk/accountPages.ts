import type { CustomPage } from "@clerk/shared/types";
import { Command } from "@effect/ui";
import { BrowserHost } from "@effect/ui/html";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

/** What the pages' own queries and commands read from the app. */
type AccountPageServices = CloudAuth.CloudAuth | DesktopHost.DesktopHost | T3Connect.T3Connect;

/** The account pages as Clerk custom pages, for its user profile modal and user button. */
export const t3ConnectAccountCustomPages = Effect.fn("t3ConnectAccountCustomPages")(function* (
  locale: string,
) {
  const context = yield* Effect.context<AccountPageServices>();
  const m = messagesFor(locale);
  const mounted = new Map<HTMLDivElement, Fiber.Fiber<never>>();
  const mountPage = (url: T3ConnectAccountPageUrl, element: HTMLDivElement) => {
    // Clerk's mount callback is a native boundary: the root lives until Clerk unmounts it.
    const fiber = Effect.runForkWith(context)(
      Effect.scoped(
        Effect.promise(() => import("./AccountPageRoot.ts")).pipe(
          Effect.flatMap(({ AccountPageRoot }) =>
            BrowserHost.mountEffect(AccountPageRoot, { page: url, locale }, element),
          ),
          Effect.andThen(Effect.never),
        ),
      ),
    );
    mounted.set(element, fiber);
  };
  const unmountPage = (element: HTMLDivElement | undefined) => {
    if (element === undefined) return;
    const fiber = mounted.get(element);
    mounted.delete(element);
    if (fiber !== undefined) Effect.runForkWith(context)(Fiber.interrupt(fiber));
  };
  return PAGES.map((page): CustomPage => ({
    label: m(page.label),
    url: page.url,
    mountIcon: (element) => {
      element.replaceChildren(createElement(page.icon, { class: "size-4" }));
    },
    unmountIcon: (element) => element?.replaceChildren(),
    mount: (element) => mountPage(page.url, element),
    unmount: unmountPage,
  }));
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
      const context = yield* Effect.context<AccountPageServices>();
      return ({ page, locale }) =>
        Effect.gen(function* () {
          const auth = yield* CloudAuth.CloudAuth;
          const customPages = yield* t3ConnectAccountCustomPages(locale ?? DEFAULT_LOCALE);
          yield* auth.openUserProfile({ startPath: `/${page}`, customPages });
        }).pipe(Effect.provideContext(context));
    }),
  );
}
