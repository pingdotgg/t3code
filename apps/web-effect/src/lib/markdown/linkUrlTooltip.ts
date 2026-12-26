import type * as Html from "effect/ui/html/Html";

import { PreviewCard } from "../../ui/index.ts";

/**
 * apps/web's SharedTooltipTrigger on a markdown link: the link's URL above it. Rendered markdown
 * draws its own links, so the tooltip sits against the link's element id.
 */
export const LinkUrlTooltip = <M>(
  h: Html.H<M>,
  options: { readonly url: string; readonly anchorId: string; readonly onClose: M },
) =>
  PreviewCard.Root(h, {
    key: `link-url:${options.anchorId}`,
    props: { open: true, anchor: options.anchorId, side: "top", align: "center", sideOffset: 4 },
    onEmit: (event) => (event._tag === "RequestedClose" ? options.onClose : undefined),
    view: (card) =>
      h.div.class("contents").children(
        PreviewCard.TooltipContent(h, card, {
          children: [h.span.attr("dir", "ltr").class("wrap-anywhere").children(options.url)],
        }),
      ),
  });
