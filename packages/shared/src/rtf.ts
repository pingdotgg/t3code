export const RTF_CHARACTERS: ReadonlyMap<string, string> = new Map([
  ["endash", "–"],
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the RTF document's punctuation.
  ["emdash", "\u2014"],
  ["enspace", "\u2002"],
  ["emspace", "\u2003"],
  ["qmspace", "\u2005"],
  ["lquote", "‘"],
  ["rquote", "’"],
  ["ldblquote", "“"],
  ["rdblquote", "”"],
  ["bullet", "•"],
  ["zwbo", "\u200b"],
  ["zwnbo", "\u2060"],
  ["zwj", "\u200d"],
  ["zwnj", "\u200c"],
  ["ltrmark", "\u200e"],
  ["rtlmark", "\u200f"],
  ["~", "\u00a0"],
  ["_", "\u2011"],
]);

// \pmartabq* and \pindtabq* are Word's margin- and indent-relative position tabs.
export const RTF_TAB = /^(?:tab|p(?:mar|ind)tabq[lcr])$/;

// LibreOffice writes Word's Symbol and Wingdings list bullets as private-use characters, which no
// system font draws. It does not always name the font in the marker, so the marker decides.
export const RTF_LIST_BULLETS: ReadonlyMap<number, string> = new Map([
  [0xf0b7, "\u2022"],
  [0xf0a7, "\u25aa"],
]);

// Word stores Symbol glyphs as U+F000 plus the font byte. Blank entries are glyph pieces.
// https://www.unicode.org/Public/MAPPINGS/VENDORS/ADOBE/symbol.txt
const RTF_SYMBOL_ROWS = [
  " !∀#∃%&∋()∗+,−./",
  "0123456789:;<=>?",
  "≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟ",
  "ΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_",
  " αβχδεφγηιϕκλμνο",
  "πθρστυϖωξψζ{|}∼",
  "",
  "",
  "€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓",
  "°±″≥×∝∂•÷≠≡≈…  ↵",
  "ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉",
  "∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓",
  "◊〈®©™∑",
  " 〉∫⌠ ⌡",
];

// The Symbol font's symbol for U+F020 to U+F0FF, or undefined for glyph pieces and other characters.
export function symbolGlyph(code: number) {
  if (code < 0xf020 || code > 0xf0ff) return;
  const glyph = RTF_SYMBOL_ROWS[(code >> 4) - 0xf02]?.[code & 15];
  return glyph === " " && code !== 0xf020 ? undefined : glyph;
}
export const symbolText = (value: string) =>
  value.replace(/[\uf020-\uf0ff]/g, (char) => symbolGlyph(char.charCodeAt(0)) ?? char);

// Word saves Insert > Symbol as `SYMBOL 97 \\f "Symbol"` with a result that holds only its font.
// Any other control word there may write or hide the character, so such a field is left alone.
const RTF_SYMBOL_FIELD = /^ *SYMBOL +(\d+) +\\\\f *"Symbol"[^{}]*\}\{\\fldrslt ?(?:\\fs?\d+ ?)*\}/i;

// Given the offset after a \fldinst word, the character its field shows when the result has none.
export function rtfSymbolField(source: string, instruction: number) {
  // Word wraps long lines inside the field code.
  const field = source.slice(instruction, instruction + 256).replaceAll(/[\r\n]/g, "");
  const code = RTF_SYMBOL_FIELD.exec(field)?.[1];
  return code === undefined ? undefined : symbolGlyph(0xf000 + Number(code));
}

const MAC_CYRILLIC = "x-mac-cyrillic";

const FONT_CODE_PAGES = new Map([
  [0, "windows-1252"],
  [77, "macintosh"],
  [78, "shift_jis"],
  [89, MAC_CYRILLIC],
  // TextEdit's number for Simplified Chinese.
  [102, "gbk"],
  [128, "shift_jis"],
  [129, "euc-kr"],
  [134, "gbk"],
  [136, "big5"],
  [161, "windows-1253"],
  [162, "windows-1254"],
  [163, "windows-1258"],
  [177, "windows-1255"],
  [178, "windows-1256"],
  [186, "windows-1257"],
  [204, "windows-1251"],
  [222, "windows-874"],
  [238, "windows-1250"],
  [255, "ibm866"],
]);

const RTF_CODE_PAGES = new Map([
  [0, "windows-1252"],
  [866, "ibm866"],
  [874, "windows-874"],
  [932, "shift_jis"],
  [936, "gbk"],
  [949, "euc-kr"],
  [950, "big5"],
  [10000, "macintosh"],
  [10001, "shift_jis"],
  [10002, "big5"],
  [10003, "euc-kr"],
  [10007, MAC_CYRILLIC],
  [10008, "gbk"],
  [20866, "koi8-r"],
  [21866, "koi8-u"],
  [28591, "iso-8859-1"],
  [28592, "iso-8859-2"],
  [28593, "iso-8859-3"],
  [28594, "iso-8859-4"],
  [28595, "iso-8859-5"],
  [28596, "iso-8859-6"],
  [28597, "iso-8859-7"],
  [28598, "iso-8859-8"],
  [28599, "iso-8859-9"],
  [28603, "iso-8859-13"],
  [28605, "iso-8859-15"],
  [54936, "gb18030"],
  [65001, "utf-8"],
  // RTF numbers are signed 16-bit, so writers such as HxD store 54936 and 65001 as negatives.
  [54936 - 65536, "gb18030"],
  [65001 - 65536, "utf-8"],
]);

export type RtfDecoder = { readonly decode: (bytes: Uint8Array) => string };

// TextDecoder has no labels for these DOS pages. Upper halves follow
// unicode.org/Public/MAPPINGS/VENDORS/MICSFT/PC/ with U+FFFD for undefined bytes.
const DOS_US =
  "ÇüéâäàåçêëèïîìÄÅ" +
  "ÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»" +
  "░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧" +
  "╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩" +
  "≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
const DOS_GREEK =
  "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠ" +
  "ΡΣΤΥΦΧΨΩαβγδεζηθ" +
  "ικλμνξοπρσςτυφχψ" +
  "░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧" +
  "╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "ωάέήϊίόύϋώΆΈΉΊΌΎ" +
  "Ώ±≥≤ΪΫ÷≈°∙·√ⁿ²■\u00a0";
const DOS_BALTIC =
  "ĆüéāäģåćłēŖŗīŹÄÅ" +
  "ÉæÆōöĢ¢ŚśÖÜø£Ø×¤" +
  "ĀĪóŻżź”¦©®¬½¼Ł«»" +
  "░▒▓│┤ĄČĘĖ╣║╗╝ĮŠ┐" +
  "└┴┬├─┼ŲŪ╚╔╩╦╠═╬Ž" +
  "ąčęėįšųūž┘┌█▄▌▐▀" +
  "ÓßŌŃõÕµńĶķĻļņĒŅ’" +
  "\u00ad±“¾¶§÷„°∙·¹³²■\u00a0";
const DOS_MULTILINGUAL =
  "ÇüéâäàåçêëèïîìÄÅ" +
  "ÉæÆôöòûùÿÖÜø£Ø×ƒ" +
  "áíóúñÑªº¿®¬½¼¡«»" +
  "░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐" +
  "└┴┬├─┼ãÃ╚╔╩╦╠═╬¤" +
  "ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀" +
  "ÓßÔÒõÕµþÞÚÛÙýÝ¯´" +
  "\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0";
const DOS_CENTRAL_EUROPEAN =
  "ÇüéâäůćçłëŐőîŹÄĆ" +
  "ÉĹĺôöĽľŚśÖÜŤťŁ×č" +
  "áíóúĄąŽžĘę¬źČş«»" +
  "░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐" +
  "└┴┬├─┼Ăă╚╔╩╦╠═╬¤" +
  "đĐĎËďŇÍÎě┘┌█▄ŢŮ▀" +
  "ÓßÔŃńňŠšŔÚŕŰýÝţ´" +
  "\u00ad˝˛ˇ˘§÷¸°¨˙űŘř■\u00a0";
const DOS_TURKISH =
  "ÇüéâäàåçêëèïîıÄÅ" +
  "ÉæÆôöòûùİÖÜø£ØŞş" +
  "áíóúñÑĞğ¿®¬½¼¡«»" +
  "░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐" +
  "└┴┬├─┼ãÃ╚╔╩╦╠═╬¤" +
  "ºªÊËÈ\ufffdÍÎÏ┘┌█▄¦Ì▀" +
  "ÓßÔÒõÕµ\ufffd×ÚÛÙìÿ¯´" +
  "\u00ad±\ufffd¾¶§÷¸°¨·¹³²■\u00a0";
const DOS_HEBREW =
  "אבגדהוזחטיךכלםמן" +
  "נסעףפץצקרשת¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»" +
  "░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧" +
  "╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩" +
  "≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
const DOS_ARABIC =
  "°·∙√▒─│┼┤┬├┴┐┌└┘" +
  "β∞φ±½¼≈«»ﻷﻸ\ufffd\ufffdﻻﻼ\ufffd" +
  "\u00a0\u00adﺂ£¤ﺄ\ufffd\ufffdﺎﺏﺕﺙ،ﺝﺡﺥ" +
  "٠١٢٣٤٥٦٧٨٩ﻑ؛ﺱﺵﺹ؟" +
  "¢ﺀﺁﺃﺅﻊﺋﺍﺑﺓﺗﺛﺟﺣﺧﺩ" +
  "ﺫﺭﺯﺳﺷﺻﺿﻁﻅﻋﻏ¦¬÷×ﻉ" +
  "ـﻓﻗﻛﻟﻣﻧﻫﻭﻯﻳﺽﻌﻎﻍﻡ" +
  "ﹽّﻥﻩﻬﻰﻲﻐﻕﻵﻶﻝﻙﻱ■\ufffd";
const DOS_GREEK_2 =
  "\ufffd\ufffd\ufffd\ufffd\ufffd\ufffdΆ\ufffd·¬¦‘’Έ―Ή" +
  "ΊΪΌ\ufffd\ufffdΎΫ©Ώ²³ά£έήί" +
  "ϊΐόύΑΒΓΔΕΖΗ½ΘΙ«»" +
  "░▒▓│┤ΚΛΜΝ╣║╗╝ΞΟ┐" +
  "└┴┬├─┼ΠΡ╚╔╩╦╠═╬Σ" +
  "ΤΥΦΧΨΩαβγ┘┌█▄δε▀" +
  "ζηθικλμνξοπρσςτ΄" +
  "\u00ad±υφχ§ψ΅°¨ωϋΰώ■\u00a0";

const DOS_ASCII = Array.from({ length: 128 }, (_, byte) => String.fromCharCode(byte)).join("");

function dosRtfDecoder(high: string, low = DOS_ASCII): RtfDecoder {
  const characters = low + high;
  return {
    decode: (bytes) => {
      let text = "";
      for (const byte of bytes) text += characters.charAt(byte);
      return text;
    },
  };
}

const DOS_DECODERS = new Map([
  [437, dosRtfDecoder(DOS_US)],
  [737, dosRtfDecoder(DOS_GREEK)],
  [775, dosRtfDecoder(DOS_BALTIC)],
  [850, dosRtfDecoder(DOS_MULTILINGUAL)],
  [852, dosRtfDecoder(DOS_CENTRAL_EUROPEAN)],
  [857, dosRtfDecoder(DOS_TURKISH)],
  [862, dosRtfDecoder(DOS_HEBREW)],
  // CP864 also replaces ASCII percent with the Arabic percent sign.
  [864, dosRtfDecoder(DOS_ARABIC, DOS_ASCII.replace("%", "٪"))],
  [869, dosRtfDecoder(DOS_GREEK_2)],
]);

function rtfDecoder(label: string): RtfDecoder {
  // Each decode reads a text fragment that can begin with a literal U+FEFF.
  const decoder = new TextDecoder(label, { ignoreBOM: true });
  if (label !== MAC_CYRILLIC) return decoder;
  // Microsoft CP10007 uses these three characters where the WHATWG decoder uses Mac OS 9 mappings.
  return {
    decode: (bytes) =>
      decoder.decode(bytes).replaceAll("Ґ", "¢").replaceAll("ґ", "∂").replaceAll("€", "¤"),
  };
}

// Mac Japanese and Mac Simplified Chinese use a lone A0 as a no-break space. TextDecoder has no Mac
// variant of either: it rejects A0 or pairs it with the next letter.
function macAsianRtfDecoder(label: string): RtfDecoder {
  const decoder = rtfDecoder(label);
  const startsPair = (byte: number) =>
    label === "gbk"
      ? byte >= 0xa1 && byte <= 0xfc
      : (byte >= 0x81 && byte <= 0x9f) || (byte >= 0xe0 && byte <= 0xfc);
  return {
    decode: (bytes) => {
      let text = "";
      let start = 0;
      for (let i = 0; i < bytes.length; i++) {
        const byte = bytes[i]!;
        // Apple's CHINSIMP.TXT assigns lone FD–FF to symbols. FD and FE can also end a pair.
        if (byte === 0xa0 || (label === "gbk" && byte >= 0xfd)) {
          const symbol = byte === 0xa0 ? "\u00a0" : "©™…".charAt(byte - 0xfd);
          text += decoder.decode(bytes.subarray(start, i)) + symbol;
          start = i + 1;
        } else if (startsPair(byte)) i++;
      }
      return text + decoder.decode(bytes.subarray(start));
    },
  };
}

export function rtfFontDecoder(charset: number) {
  const label = FONT_CODE_PAGES.get(charset);
  if (!label) return;
  return charset === 78 || charset === 102 ? macAsianRtfDecoder(label) : rtfDecoder(label);
}

export function rtfCodePageDecoder(value: number): RtfDecoder | undefined {
  const dos = DOS_DECODERS.get(value);
  if (dos) return dos;
  const label =
    RTF_CODE_PAGES.get(value) ?? (value >= 1250 && value <= 1258 ? `windows-${value}` : undefined);
  if (!label) return;
  return value === 10001 || value === 10008 ? macAsianRtfDecoder(label) : rtfDecoder(label);
}

export interface RtfCharacterStyle {
  basedOn?: number;
  // null caches a chain with no setting. An explicit false overrides the enclosing style.
  hiddenText?: boolean | null;
  deleted?: boolean | null;
}

// Caches the answer on every style it walks, so a document pays for each \sbasedon chain once.
export function rtfStyleFlag(
  styles: Map<number, RtfCharacterStyle>,
  id: number,
  flag: "hiddenText" | "deleted",
): boolean | null {
  let style = styles.get(id);
  if (!style || style[flag] !== undefined) return style?.[flag] ?? null;
  const visited = new Set<RtfCharacterStyle>();
  while (style && style[flag] === undefined && !visited.has(style)) {
    visited.add(style);
    style = style.basedOn === undefined ? undefined : styles.get(style.basedOn);
  }
  const value = style?.[flag] ?? null;
  for (const entry of visited) entry[flag] = value;
  return value;
}

// \pard and \intbl can follow the text they format, so a line break keeps the paragraph settings of
// its group and reads them once the paragraph ends.
export interface RtfParagraph {
  inTable: boolean;
  textBox?: boolean;
  outer?: RtfParagraph;
}

// A closed group follows the paragraph around it, unless it set its own table state or is a text box.
export function closeRtfParagraph(paragraph: RtfParagraph, outer: RtfParagraph) {
  if (!paragraph.textBox && paragraph.inTable === outer.inTable) paragraph.outer = outer;
}

export function isRtfTableParagraph(paragraph: RtfParagraph) {
  while (paragraph.outer) paragraph = paragraph.outer;
  return paragraph.inTable;
}
