/**
 * apps/web's countLineBreaks: the line breaks in `text`, without splitting it. Lone CR breaks a
 * line too, as the editor counts them; `prevCr` skips a LF that ends a CRLF split across chunks.
 */
export function countLineBreaks(text: string, prevCr = false): number {
  let lines = 0;
  if (!text.includes("\r")) {
    for (let i = prevCr ? 1 : 0; (i = text.indexOf("\n", i)) !== -1; i++) lines++;
    return lines;
  }
  const breaks = /\r\n?|\n/g;
  if (prevCr && text.startsWith("\n")) breaks.lastIndex = 1;
  while (breaks.test(text)) lines++;
  return lines;
}
