const DIGIT = /^\p{Nd}$/u;

/** `text` with the decimal digits of every script, such as Persian "۰۹", as ASCII digits. */
export function asciiDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (digit) => {
    const codePoint = digit.codePointAt(0)!;
    // Unicode encodes each script's digits as an unbroken run from zero to nine.
    let offset = 0;
    while (offset < codePoint && DIGIT.test(String.fromCodePoint(codePoint - offset - 1))) offset++;
    return String(offset % 10);
  });
}
