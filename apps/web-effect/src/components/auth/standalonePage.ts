import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";

import { StandalonePage as Page } from "../../ui/index.ts";

/** A page that stands alone outside the app shell: pairing, agent sign-in, connect links. */
export const StandalonePage = <M, C extends View.Children<M>>(h: Html.H<M>, children: C) =>
  Page.Root(h, { children });

export const StandalonePageHeader = <M>(
  h: Html.H<M>,
  input: {
    readonly title: string;
    readonly description: View.Input<M>;
    readonly context?: string;
  },
) => Page.Header(h, input);
