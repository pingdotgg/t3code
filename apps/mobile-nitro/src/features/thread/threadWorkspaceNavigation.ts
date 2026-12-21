/** Dismisses the current screen only if it is still focused at call time. */
export function goBackIfFocused(navigation: { isFocused(): boolean; goBack(): void }): boolean {
  if (!navigation.isFocused()) return false;
  navigation.goBack();
  return true;
}
