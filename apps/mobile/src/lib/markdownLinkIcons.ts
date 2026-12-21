import {
  isMonochromeSourceControlIcon,
  sourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { externalLinkLabel } from "@t3tools/shared/externalLinkLabel";
import type { ImageSourcePropType } from "react-native";

import { SOURCE_CONTROL_LINK_ICON_SOURCES } from "./markdownLinkIcons.generated";

export interface MarkdownLinkIcon {
  readonly source: ImageSourcePropType;
  /** A mark drawn in the text colour takes the link's colour; a coloured mark keeps its own. */
  readonly tints: boolean;
}

// `vp run sync:link-icons` renders each host's artwork into the bundled image this reads.
export function markdownLinkIcon(host: string): MarkdownLinkIcon | null {
  const definition = sourceControlClients.findByPublicDomain(host);
  const source = definition && SOURCE_CONTROL_LINK_ICON_SOURCES[definition.kind];
  return definition?.icon && source
    ? { source, tints: isMonochromeSourceControlIcon(definition.icon) }
    : null;
}

/** How a link to a known service shows in place of its URL, or null for any other link. */
export function shortLinkPresentation(url: string) {
  const short = externalLinkLabel(url);
  if (!short) return null;
  const icon = markdownLinkIcon(short.iconHost);
  return { icon, label: icon ? short.label : short.namedLabel };
}
