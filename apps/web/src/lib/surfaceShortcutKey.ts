type SurfaceKeyEvent = Pick<KeyboardEvent, "key"> &
  Partial<Pick<KeyboardEvent, "code" | "getModifierState">>;

// Latin layouts (Dvorak, AZERTY), punctuation and dead keys keep what they type; only a layout
// with no Latin letter on the key (Russian, Greek, Hebrew) is read by the key's position.
function physicalLetter(event: SurfaceKeyEvent): string | undefined {
  return /^[\p{L}\p{M}]+$/u.test(event.key) && !/\p{Script=Latin}/u.test(event.key)
    ? event.code?.match(/^Key([A-Z])$/)?.[1]?.toLowerCase()
    : undefined;
}

export function surfaceShortcutKey(event: SurfaceKeyEvent): string | null {
  // AltGr text must stay text even when the browser omits Ctrl and Alt.
  if (event.getModifierState?.("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) return null;
  return physicalLetter(event) ?? event.key.toLowerCase();
}
