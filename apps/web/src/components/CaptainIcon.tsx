import { captainMarkSvg } from "@t3tools/client-runtime/captain-icon";
import type { CaptainIcon as Icon } from "@t3tools/contracts/orchestrationV2";

import { cn } from "~/lib/utils";
import { ProjectIconGlyph } from "./ProjectFavicon";

/** A captain's icon, the same artwork on every client. */
export function CaptainIcon(props: { readonly icon: Icon; readonly className: string }) {
  return props.icon.kind === "t3" ? (
    <img
      src={`data:image/svg+xml,${encodeURIComponent(captainMarkSvg(props.icon.name))}`}
      alt=""
      draggable={false}
      className={cn("shrink-0", props.className)}
    />
  ) : (
    <ProjectIconGlyph icon={props.icon} className={props.className} />
  );
}
