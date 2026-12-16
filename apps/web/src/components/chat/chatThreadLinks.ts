import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { parseThreadLinkHref, threadLinkCandidates } from "@t3tools/shared/threadLinks";
import type { Element, Root } from "hast";
import { configuredHostedAppUrl } from "../../hostedPairing";
import { markdownTree } from "../../markdown/wordsHast";
import { readPreparedConnection } from "../../state/session";

// The renderer and both delegation scans must agree on which servers serve thread routes.
export function chatThreadLinkOrigins(environmentId: EnvironmentId | null) {
  return [
    window.location.origin,
    configuredHostedAppUrl(),
    ...(environmentId ? [readPreparedConnection(environmentId)?.httpBaseUrl ?? ""] : []),
  ];
}

export function chatThreadLinkKeys(
  markdown: string,
  environmentId: EnvironmentId,
  origins = chatThreadLinkOrigins(environmentId),
): string[] {
  if (!/(?:https?|t3-thread):/i.test(markdown)) return [];
  const keys: string[] = [];
  // Only an actual Markdown anchor can replace Stop. Ignore code, images and partial links.
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const href = child.properties.href;
      if (child.tagName === "a" && typeof href === "string") {
        const link = parseThreadLinkHref(href, origins);
        if (link) {
          for (const ref of threadLinkCandidates(link, environmentId))
            keys.push(scopedThreadKey(ref));
        }
      } else visit(child);
    }
  };
  visit(markdownTree(markdown));
  return keys;
}
