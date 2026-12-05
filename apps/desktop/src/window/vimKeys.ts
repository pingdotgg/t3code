// A composer in vim normal or visual mode takes Ctrl keys that the Linux and Windows menu
// would otherwise run first, such as Ctrl+R (redo, not reload). Keyed by webContents id.
const contentsWithVimKeys = new Set<number>();

export function setVimKeysActive(contentsId: number, active: boolean): void {
  if (active) contentsWithVimKeys.add(contentsId);
  else contentsWithVimKeys.delete(contentsId);
}

export function isVimKeysActive(contentsId: number): boolean {
  return contentsWithVimKeys.has(contentsId);
}

/** Ctrl keys a vim editor uses that collide with menu accelerators off macOS. */
export const VIM_MENU_KEYS = new Set(["r", "a", "x", "y"]);
