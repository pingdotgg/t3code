export const pluginCustomReplyFontKey = "$custom:";

export function isPluginCustomReplyFont(value: string) {
  return /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]{0,99}$/u.test(value);
}
