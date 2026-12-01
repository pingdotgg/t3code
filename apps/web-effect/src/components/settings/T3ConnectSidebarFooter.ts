import { Component, Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { LogIn, RotateCw } from "lucide";

import { userButtonAppearance } from "../../cloud/clerkAppearance.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as CloudAuth from "../../services/CloudAuth.ts";
import { LucideIcon } from "../../ui/index.ts";
import { t3ConnectAccountCustomPages } from "../clerk/accountPages.ts";
import { OpenCloudSignIn, cloudAuthSubscription } from "../cloud/t3ConnectCommands.ts";

// apps/web's T3ConnectSidebarSignIn and T3ConnectSidebarAvatar in the settings nav footer:
// "Sign in to T3 Connect" signed out, "Retry T3 Connect" when Clerk failed to load, and Clerk's
// user button (with the T3 Connect account pages) signed in.

const T3ConnectSidebarFooterMessage = UiSchema.TaggedEnum({
  ReceivedCloudAuth: { auth: CloudAuth.CloudAuthState },
  PressedSignIn: {},
});

const MountUserButton = Mount.make(
  "MountUserButton",
  { args: { locale: Schema.String } },
  (node: HTMLDivElement, { locale }) =>
    Effect.gen(function* () {
      const auth = yield* CloudAuth.CloudAuth;
      const customPages = yield* t3ConnectAccountCustomPages(locale);
      yield* auth.mountUserButton(node, {
        appearance: userButtonAppearance,
        userProfileProps: { customPages: [...customPages] },
      });
      return Component.noop;
    }),
);

const ROW =
  "flex h-8 w-full cursor-pointer items-center gap-2 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] text-left text-sm font-medium text-sidebar-muted-foreground/80 transition hover:bg-sidebar-row-hover hover:text-sidebar-foreground [&_svg]:text-(--sidebar-icon-color)";

export const T3ConnectSidebarFooter = Html.component({
  name: "T3ConnectSidebarFooter",
  props: Schema.Struct({ initialAuth: Schema.NullOr(CloudAuth.CloudAuthState) }),
  model: Schema.Struct({ auth: Schema.NullOr(CloudAuth.CloudAuthState) }),
  message: T3ConnectSidebarFooterMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) => ({ auth: $.props.initialAuth }),
    subscriptions: () => [
      cloudAuthSubscription("t3-connect-auth", (auth) =>
        T3ConnectSidebarFooterMessage.ReceivedCloudAuth({ auth }),
      ),
    ],
    update: {
      ReceivedCloudAuth: ($, { auth }) => $.evolve({ auth }),
      PressedSignIn: ($) => $.run(OpenCloudSignIn.make({})),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const status = model.auth?.status ?? "loading";
      const signIn = T3ConnectSidebarFooterMessage.PressedSignIn();
      const row = (icon: typeof LogIn, label: string) =>
        h.div.class("p-2 max-md:hidden").children(
          h.button
            .attr("type", "button")
            .class(ROW)
            .on("click", signIn)
            .children(LucideIcon(h, icon, { size: 16 }), h.span.class("truncate").children(label)),
        );
      switch (status) {
        case "failed":
          return row(RotateCw, m(msg("Retry T3 Connect")));
        case "signed-out":
          return row(LogIn, m(msg("Sign in to T3 Connect")));
        case "signed-in":
          return h.div.class("px-2 pt-1 max-md:hidden").children(
            h.div
              .key(model.auth?.account?.accountId ?? "account")
              .class("flex min-h-9 items-center")
              .onMount(MountUserButton({ locale: h.reads.i18n.locale })),
          );
        default:
          return h.div.attr("aria-hidden", "true").class("h-3 shrink-0 max-md:hidden");
      }
    },
  })
  .pipe(Component.provide([OpenCloudSignIn.layer]));
