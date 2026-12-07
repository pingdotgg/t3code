import { PanelsTopLeftIcon } from "lucide-react";
import { createElement, lazy, Suspense } from "react";

// All lucide icons load as one chunk, only once a server lists a linked view.
const LucideViewIcon = lazy(() =>
  import("../../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: function LucideViewIcon(props: { name: string }) {
      return createElement(lucideIconByName(props.name) ?? PanelsTopLeftIcon);
    },
  })),
);

/** A linked view's icon by its Lucide name, with a generic panel icon while it loads or if unknown. */
export function LinkedViewIcon(props: { name: string }) {
  return (
    <Suspense fallback={<PanelsTopLeftIcon />}>
      <LucideViewIcon name={props.name} />
    </Suspense>
  );
}
