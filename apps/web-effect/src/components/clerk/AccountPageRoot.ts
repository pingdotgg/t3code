import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Toast } from "../../ui/index.ts";
import { CopyTraceId, traceIdOfToast } from "./accountCommands.ts";
import { MobileClientsUserProfilePage } from "./MobileClientsUserProfilePage.ts";
import { T3ChatUserProfilePage } from "./T3ChatUserProfilePage.ts";
import { T3ConnectUserProfilePage } from "./T3ConnectUserProfilePage.ts";

// One account page as its own app root inside the element Clerk's user profile modal mounts for
// it, with the language and toasts App gives the rest of the UI.

export const AccountPageUrl = Schema.Literals(["mobile-clients", "t3-connect", "t3-chat"]);
export type AccountPageUrl = typeof AccountPageUrl.Type;

const AccountPageRootMessage = UiSchema.TaggedEnum({
  PressedCopyTraceId: { traceId: Schema.String },
});

export const AccountPageRoot = Html.component({
  name: "AccountPageRoot",
  props: Schema.Struct({ page: AccountPageUrl, locale: Schema.String }),
  model: Schema.Null,
  message: AccountPageRootMessage,
})
  .make({
    init: () => null,
    update: {
      PressedCopyTraceId: ($, { traceId }) => $.run(CopyTraceId.make({ traceId })),
    },
    view: (h) => {
      const { page, locale } = h.props;
      const m = messagesFor(locale);
      return I18n(h, {
        key: "i18n",
        props: { locale },
        view: () =>
          Toast.Provider(h, {
            resolve: m,
            action: (toast) => {
              const traceId = traceIdOfToast(toast.id);
              return traceId === null
                ? null
                : {
                    label: m(msg("Copy trace ID")),
                    onPress: AccountPageRootMessage.PressedCopyTraceId({ traceId }),
                  };
            },
            children: [
              h.div
                .class("contents")
                .children(
                  page === "mobile-clients"
                    ? MobileClientsUserProfilePage(h, { props: {} })
                    : page === "t3-chat"
                      ? T3ChatUserProfilePage(h, { props: {} })
                      : T3ConnectUserProfilePage(h, { props: {} }),
                ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide([]));
