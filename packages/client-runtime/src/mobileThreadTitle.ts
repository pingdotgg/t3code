import { graphemeCutIndex } from "@t3tools/shared/String";

// With a title menu UIKit moves the whole trailing group into More before it
// truncates either label. It sizes each label by its first line, but exposes
// the remaining text to accessibility too.
function menuLine(text: string, width: number, fontSize: number) {
  let remaining = width / fontSize;
  const characters: string[] = [];
  let cut = 0;
  for (const character of text) {
    characters.push(character);
    remaining -= /[il .·-]/u.test(character) ? 0.32 : /[a-z0-9]/u.test(character) ? 0.6 : 1;
    if (remaining >= 1) cut = characters.length;
    if (remaining < 0) {
      const end = graphemeCutIndex(characters, cut);
      const prefix = characters.slice(0, end).join("").trimEnd();
      return `${prefix}…\n${text.slice(prefix.length)}`;
    }
  }
  return text;
}

export function iosThreadMenuTitle(
  title: string,
  subtitle: string,
  paneWidth: number,
  buttonCount: number,
  titleFontSize = 18,
) {
  // Bar margins, back button, gaps and the shared glass button group.
  const width = Math.max(64, paneWidth - 32 - 44 - 24 - 56 * buttonCount);
  return {
    title: menuLine(title, width - 26, titleFontSize),
    subtitle: menuLine(subtitle, width, 12),
  };
}
