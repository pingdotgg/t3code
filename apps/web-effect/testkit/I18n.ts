import type * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import { Toast } from "../src/ui/index.ts";
import { I18n } from "../src/i18n/I18n.ts";

/**
 * Mounts `component` under the language and Toast owners App gives every page, for a Play; events
 * pass up. A `locale` other than English needs `loadLocale` first.
 */
export const underI18n = <Props, Events, R>(
  component: Component.Mountable.Members<Props, Events, R> &
    Component.Mountable.Call<Props, Events, R>,
  locale?: string,
) =>
  Html.component({
    name: "UnderI18n",
    props: component.props,
    model: Schema.Null,
    message: component.events,
    events: component.events,
  }).make({
    init: () => null,
    update: ($, event) => $.emit(event),
    view: (h) =>
      I18n(h, {
        props: { locale },
        view: () =>
          Toast.Provider(h, {
            children: [component(h, { props: h.props, onEmit: (event: Events) => event })],
          }),
      }),
  });
