import type { Html } from "@effect/ui/html";

import { withBaseClass } from "./internal.ts";

export const Label = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.label.attr("data-slot", "label"),
    "inline-flex items-center gap-2 text-sm/4 font-medium text-foreground",
  );
