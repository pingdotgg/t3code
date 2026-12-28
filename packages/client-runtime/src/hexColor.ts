/** What was typed as `#rrggbb`, with or without the `#`. Null while it is not a color. */
export function typedHexColor(text: string): string | null {
  const digits = /^#?([\da-f]{6})$/i.exec(text.trim())?.[1];
  return digits === undefined ? null : `#${digits.toLowerCase()}`;
}

/** What was typed as 3-digit `#rgb`, with or without the `#`, expanded to `#rrggbb`. */
export function shortHexColor(text: string): string | null {
  const digits = /^#?([\da-f]{3})$/i.exec(text.trim())?.[1];
  return digits === undefined ? null : `#${digits.toLowerCase().replace(/./g, "$&$&")}`;
}

/** Whether more typing can still make it a color. */
export const canBecomeHexColor = (text: string): boolean => /^#?[\da-f]{0,6}$/i.test(text.trim());
