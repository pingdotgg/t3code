export interface ImeKeyDownEventLike {
  readonly key: string;
  readonly isComposing?: boolean | undefined;
  readonly keyCode?: number | undefined;
  readonly nativeEvent?: {
    readonly isComposing?: boolean | undefined;
    readonly keyCode?: number | undefined;
  };
}

/**
 * Returns true when an Enter keydown event is part of an active IME composition
 * session (including Safari WebKit bug 165004 where confirming Enter emits keyCode 229
 * after compositionend).
 */
export function isImeComposingEnter(event: ImeKeyDownEventLike): boolean {
  if (event.key !== "Enter") return false;
  return (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}
