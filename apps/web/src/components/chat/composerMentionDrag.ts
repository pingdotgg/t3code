// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";

export const COMPOSER_MENTION_DRAG_TYPE = "application/x-t3code-composer-mention";

export function composerMentionFromTreePath(treePath: string): string | null {
  const relativePath = treePath.replace(/\/+$/, "");
  if (relativePath.length === 0) {
    return null;
  }
  return serializeComposerFileLink(relativePath);
}
