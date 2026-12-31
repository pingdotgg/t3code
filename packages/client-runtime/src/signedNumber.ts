/**
 * Whether a numeric cell's signed text can skip TSV formula escaping: one number with an optional
 * currency, exponent and unit. The file chooses the text, so "+1+1" or "-A1" stays escaped.
 */
export function isSignedNumberDisplay(text: string): boolean {
  return /^[-+][\s\p{Sc}]*\.?\d(?:[\d\s.,]|(?<=\d)['’٬٫](?=\d))*(?:e[-+]?\d+)?(?:[%\p{L}\p{Sc}][\s%\p{L}\p{Sc}]*)?$/iu.test(
    text,
  );
}

/**
 * The same for text of unknown type, such as a CSV value: signed digits and separators only, as in
 * "-1:30" or "-1 1/2". Letters stay escaped, because nothing says that "-1 item" is a number.
 */
export function isSignedNumberText(text: string): boolean {
  return /^[-+]\p{Zs}?\p{Sc}?\p{Zs}?[.,٫]?\d+(?:[.,:'’٬٫\p{Zs}]\d+)*(?:\p{Zs}\d+\/\d+|[.,])?(?:e[-+]?\d+)?\p{Zs}?[%\p{Sc}]?\p{Zs}*$/iu.test(
    text,
  );
}
