import MagicString from "magic-string";

import { brandEdits } from "../../packages/shared/src/installIdentity.ts";

const APP_MODULE = /\.(?:[cm]?[jt]sx?|json)(?:\?|$)/;
// Tests hold upstream's names and links as data (pasted text, fixtures), never as shipped copy.
const TEST_MODULE = /\.(?:test|spec)\.[cm]?[jt]sx?(?:\?|$)/;

/**
 * Rewrites upstream's product names and site links in every first-party module of a bundle
 * (see `brandText`), so the fork's builds say The Hub without editing upstream's copy. Shared by
 * the web (Vite) build and the server and desktop (tsdown) packs.
 */
export function installIdentityBrandingTransform() {
  return {
    name: "t3code:install-identity-branding-transform",
    transform(code: string, id: string) {
      if (
        id.startsWith("\0") ||
        id.includes("/node_modules/") ||
        !APP_MODULE.test(id) ||
        TEST_MODULE.test(id)
      ) {
        return null;
      }
      const edits = brandEdits(code);
      if (edits.length === 0) return null;
      const branded = new MagicString(code);
      for (const edit of edits) branded.overwrite(edit.start, edit.end, edit.text);
      // The new names differ in length from upstream's, so the map records each shift.
      return { code: branded.toString(), map: branded.generateMap({ hires: true }) };
    },
  };
}

/** Adds the branding transform to each tsdown pack entry. */
export function withInstallIdentityBranding<Entry extends { readonly plugins?: unknown }>(
  entries: ReadonlyArray<Entry>,
): Entry[] {
  return entries.map((entry) => ({
    ...entry,
    plugins: [
      ...(Array.isArray(entry.plugins) ? entry.plugins : []),
      installIdentityBrandingTransform(),
    ],
  }));
}
