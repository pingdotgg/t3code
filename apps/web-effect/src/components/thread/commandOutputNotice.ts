import type * as Html from "effect/ui/html/Html";
import { msg, type M } from "gt-i18n";

import { CopyButton } from "../../ui/index.ts";

/**
 * apps/web's CommandOutputNotice: the provider kept only a preview of the output, and where it
 * saved the rest, when it says, can be copied.
 */
export const CommandOutputNotice = <Msg>(h: Html.H<Msg>, m: M, path: string | null) =>
  h.div
    .class(
      "flex flex-wrap items-center gap-x-2 pt-1 font-sans text-muted-foreground whitespace-normal",
    )
    .children(
      m(msg("Output truncated")),
      path ? CopyButton(h, { text: path, label: m(msg("Copy log path")), tooltip: path }) : null,
    );
