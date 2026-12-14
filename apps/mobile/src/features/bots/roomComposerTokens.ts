// The bots room's composer (BotsScreen): "@docs" names a bot there, never a file, so it stays text. The shared composer
// reads any "@word " as a file mention, which the native editor draws as a file chip; a room message reaches bots.send
// as text alone, so the room has no use for file mentions.
import type { ComposerInlineToken } from "@t3tools/shared/composerInlineTokens";

/** The tokens to draw as chips: without mentions where `on`, the same list otherwise. */
export function mentionsAsText(
  tokens: ReadonlyArray<ComposerInlineToken>,
  on: boolean | undefined,
): ReadonlyArray<ComposerInlineToken> {
  return on === true ? tokens.filter((token) => token.type !== "mention") : tokens;
}
