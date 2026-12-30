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

// RTF 1.9.1 \fcharset values mapped to their corresponding code page numbers.
const FONT_CODE_PAGES = new Map([
  [0, 1252],
  [77, 10000],
  [78, 10001],
  [79, 10003],
  [80, 10008],
  [81, 10002],
  [83, 10005],
  [84, 10004],
  [85, 10006],
  [86, 10081],
  [87, 10021],
  [88, 10029],
  [89, 10007],
  // TextEdit's number for Simplified Chinese.
  [102, 10008],
  [128, 932],
  [129, 949],
  [134, 936],
  [136, 950],
  [161, 1253],
  [162, 1254],
  [163, 1258],
  [177, 1255],
  [178, 1256],
  [186, 1257],
  [204, 1251],
  [222, 874],
  [238, 1250],
  [254, 437],
  [255, 866],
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
  [10007, MAC_CYRILLIC],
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
]);

export type RtfDecoder = { readonly decode: (bytes: Uint8Array) => string };

// TextDecoder has no labels for IBM437, IBM850, or the non-Roman/Cyrillic legacy Mac code pages.
// Bytes below 0x80 are ASCII in each; upper halves come from unicode.org/Public/MAPPINGS/VENDORS/
// (MICSFT/PC/ for DOS, APPLE/ for Mac with Apple's transcoding hints stripped).
const DOS_US =
  "ÇüéâäàåçêëèïîìÄÅ" +
  "ÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»" +
  "░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧" +
  "╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩" +
  "≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
const DOS_MULTILINGUAL =
  "ÇüéâäàåçêëèïîìÄÅ" +
  "ÉæÆôöòûùÿÖÜø£Ø×ƒ" +
  "áíóúñÑªº¿®¬½¼¡«»" +
  "░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐" +
  "└┴┬├─┼ãÃ╚╔╩╦╠═╬¤" +
  "ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀" +
  "ÓßÔÒõÕµþÞÚÛÙýÝ¯´" +
  "\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0";
const MAC_ARABIC =
  "Ä\u00a0ÇÉÑÖÜáàâäں«çéè" +
  "êëí…îïñó»ôö÷úùûü" +
  "\u0020!\u0022#$٪&'()*+،-./" +
  "٠١٢٣٤٥٦٧٨٩:؛<=>؟" +
  "❊ءآأؤإئابةتثجحخد" +
  "ذرزسشصضطظعغ[\u005c]^_" +
  "ـفقكلمنهوىي\u064b\u064c\u064d\u064e\u064f" +
  "\u0650\u0651\u0652پٹچەڤگڈڑ{|}ژے";
const MAC_HEBREW =
  "Ä\ufffdÇÉÑÖÜáàâäãåçéè" +
  "êëíìîïñóòôöõúùûü" +
  "\u0020!\u0022#$%₪')(*+,-./" +
  "0123456789:;<=>?" +
  "\ufffd„\uf89b\uf89c\uf89d\uf89e\u05bcוֹוּ…\u00a0\u05b8\u05b7\u05b5\u05b6\u05b4" +
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the RTF document's punctuation.
  "–\u2014“”‘’שׁשׂ\u05bf\u05b0\u05b2\u05b1\u05bb\u05b9\u05b8\u05b3" +
  "אבגדהוזחטיךכלםמן" +
  "נסעףפץצקרשת}]{[|";
const MAC_GREEK =
  "Ä¹²É³ÖÜ΅àâä΄¨çéè" +
  "êë£™îï•½‰ôö¦€ùûü" +
  "†ΓΔΘΛΞΠß®©ΣΪ§≠°·" +
  "Α±≤≥¥ΒΕΖΗΙΚΜΦΫΨΩ" +
  "άΝ¬ΟΡ≈Τ«»…\u00a0ΥΧΆΈœ" +
  "–―“”‘’÷ΉΊΌΎέήίόΏ" +
  "ύαβψδεφγηιξκλμνο" +
  "πώρστθωςχυζϊϋΐΰ\u00ad";
const MAC_THAI =
  "«»…\u0e48\u0e49\u0e4a\u0e4b\u0e4c\u0e48\u0e49\u0e4a\u0e4b\u0e4c“”\u0e4d" +
  "\ufffd•\u0e31\u0e47\u0e34\u0e35\u0e36\u0e37\u0e48\u0e49\u0e4a\u0e4b\u0e4c‘’\ufffd" +
  "\u00a0กขฃคฅฆงจฉชซฌญฎฏ" +
  "ฐฑฒณดตถทธนบปผฝพฟ" +
  "ภมยรฤลฦวศษสหฬอฮฯ" +
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the RTF document's punctuation.
  "ะ\u0e31\u0e32\u0e33\u0e34\u0e35\u0e36\u0e37\u0e38\u0e39\u0e3a\u2060\u200b–\u2014฿" +
  "เแโใไๅๆ\u0e47\u0e48\u0e49\u0e4a\u0e4b\u0e4c\u0e4d™๏" +
  "๐๑๒๓๔๕๖๗๘๙®©\ufffd\ufffd\ufffd\ufffd";
const MAC_CENTRAL_EUROPE =
  "ÄĀāÉĄÖÜáąČäčĆćéŹ" +
  "źĎíďĒēĖóėôöõúĚěü" +
  "†°Ę£§•¶ß®©™ę¨≠ģĮ" +
  "įĪ≤≥īĶ∂∑łĻļĽľĹĺŅ" +
  "ņŃ¬√ńŇ∆«»…\u00a0ňŐÕőŌ" +
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the RTF document's punctuation.
  "–\u2014“”‘’÷◊ōŔŕŘ‹›řŖ" +
  "ŗŠ‚„šŚśÁŤťÍŽžŪÓÔ" +
  "ūŮÚůŰűŲųÝýķŻŁżĢˇ";
const MAC_TURKISH =
  "ÄÅÇÉÑÖÜáàâäãåçéè" +
  "êëíìîïñóòôöõúùûü" +
  "†°¢£§•¶ß®©™´¨≠ÆØ" +
  "∞±≤≥¥µ∂∑∏π∫ªºΩæø" +
  "¿¡¬√ƒ≈∆«»…\u00a0ÀÃÕŒœ" +
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the RTF document's punctuation.
  "–\u2014“”‘’÷◊ÿŸĞğİıŞş" +
  "‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ" +
  "\uf8ffÒÚÛÙ\uf8a0ˆ˜¯˘˙˚¸˝˛ˇ";

function singleByteRtfDecoder(
  high: string,
  overrides?: Readonly<Record<number, string>>,
): RtfDecoder {
  return {
    decode: (bytes) => {
      let text = "";
      for (const byte of bytes)
        text +=
          byte < 0x80 ? String.fromCharCode(byte) : (overrides?.[byte] ?? high.charAt(byte - 0x80));
      return text;
    },
  };
}

const SINGLE_BYTE_CODE_PAGES: ReadonlyMap<number, RtfDecoder> = new Map([
  [437, singleByteRtfDecoder(DOS_US)],
  [850, singleByteRtfDecoder(DOS_MULTILINGUAL)],
  [10004, singleByteRtfDecoder(MAC_ARABIC)],
  [10005, singleByteRtfDecoder(MAC_HEBREW, { 0x81: "\u05f2\u05b7", 0xc0: "\u05dc\u05b9" })],
  [10006, singleByteRtfDecoder(MAC_GREEK)],
  [10021, singleByteRtfDecoder(MAC_THAI)],
  [10029, singleByteRtfDecoder(MAC_CENTRAL_EUROPE)],
  [10081, singleByteRtfDecoder(MAC_TURKISH)],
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

interface MacAsianSpec {
  readonly label: string;
  readonly isLead: (byte: number) => boolean;
  readonly isTrail: (byte: number) => boolean;
  readonly single: Readonly<Record<number, string>>;
  readonly pairs?: Readonly<Record<number, string>>;
}

const isEucLead = (byte: number) => byte >= 0xa1 && byte <= 0xfc;
const isEucTrail = (byte: number) => byte >= 0xa1 && byte <= 0xfe;

// Apple's Mac CJK code pages add Mac single-byte characters and differ from WHATWG Big5/EUC-KR/GBK
// on a small set of standard two-byte punctuation and symbol mappings
// (unicode.org/Public/MAPPINGS/VENDORS/APPLE/{CHINTRAD,KOREAN,CHINSIMP}.TXT, hints stripped).
const MAC_CHINESE_SINGLE: Readonly<Record<number, string>> = {
  0xa0: "\u00a0",
  0xfd: "\u00a9",
  0xfe: "\u2122",
  0xff: "\u2026",
};

const MAC_ASIAN_CODE_PAGES: ReadonlyMap<number, MacAsianSpec> = new Map<number, MacAsianSpec>([
  [
    10001,
    {
      label: "shift_jis",
      isLead: (byte) => byte > 0x80 && byte < 0xfd && (byte < 0xa0 || byte > 0xdf),
      isTrail: (byte) => byte >= 0x40 && byte <= 0xfc && byte !== 0x7f,
      single: { 0xa0: "\u00a0" },
    },
  ],
  [
    10002,
    {
      label: "big5",
      isLead: isEucLead,
      isTrail: (byte) => (byte >= 0x40 && byte <= 0x7e) || isEucTrail(byte),
      single: { 0x80: "\\", ...MAC_CHINESE_SINGLE },
      pairs: {
        0xa145: "\u00b7",
        0xa14b: "\u22ef",
        0xa14d: "\uff0c",
        0xa14e: "\u3001",
        0xa14f: "\uff0e",
        0xa150: "\uff0e",
        0xa151: "\uff1b",
        0xa152: "\uff1a",
        0xa153: "\uff1f",
        0xa154: "\uff01",
        0xa15a: "\uff3f",
        0xa17d: "\uff08",
        0xa17e: "\uff09",
        0xa1a1: "\uff5b",
        0xa1a2: "\uff5d",
        0xa1a3: "\u3014",
        0xa1a4: "\u3015",
        0xa1c2: "\u203e",
        0xa1c3: "\u203e",
        0xa1c5: "\uff3f",
        0xa1cb: "\ufe4b",
        0xa1e3: "\u223c",
        0xa1f3: "\u2609",
        0xa241: "\uff0f",
        0xa242: "\uff3c",
        0xa244: "\u00a5",
        0xa246: "\u00a2",
        0xa247: "\u00a3",
        0xa279: "\u2502",
      },
    },
  ],
  [
    10003,
    {
      label: "euc-kr",
      isLead: (byte) => byte >= 0xa1 && byte <= 0xfe,
      isTrail: isEucTrail,
      single: {
        0x80: "\u00a0",
        0x81: "\u20a9",
        0x82: "\u2013",
        0x83: "\u00a9",
        0x84: "\uff3f",
        0xff: "\u2026",
      },
      pairs: {
        0xa1a9: "\u2013",
        // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the RTF document's punctuation.
        0xa1aa: "\u2014",
        0xa1ab: "\u2016",
        0xa1ad: "\u301c",
        0xa1cb: "\u00a2",
        0xa1cc: "\u00a3",
        0xa1cd: "\u00a5",
        0xa1fe: "\u00ac",
        0xa2a6: "\u02dc",
        0xa2c1: "\u25c9",
        0xa3fe: "\u203e",
      },
    },
  ],
  [
    10008,
    {
      label: "gbk",
      isLead: isEucLead,
      isTrail: isEucTrail,
      single: { 0x80: "\u00fc", ...MAC_CHINESE_SINGLE },
      pairs: {
        0xa1ab: "\u301c",
        0xa1ad: "\u22ef",
        0xa1e9: "\u00a2",
        0xa1ea: "\u00a3",
        0xa3a4: "\u00a5",
        0xa3fe: "\u203e",
        0xa6d9: "\uff0c",
        0xa6da: "\u3002",
        0xa6db: "\u3001",
        0xa6dc: "\uff1a",
        0xa6dd: "\uff1b",
        0xa6de: "\uff01",
        0xa6df: "\uff1f",
        0xa6ec: "\u3016",
        0xa6ed: "\u3017",
        0xa6f3: "\u22ef",
      },
    },
  ],
]);

// TextDecoder has no Mac CJK variants, so intercept Mac single-byte additions and two-byte
// differences before delegating the surrounding runs to the base encoding.
function macAsianRtfDecoder(spec: MacAsianSpec): RtfDecoder {
  const decoder = rtfDecoder(spec.label);
  return {
    decode: (bytes) => {
      let text = "";
      let start = 0;
      for (let i = 0; i < bytes.length; i++) {
        const byte = bytes[i]!;
        const single = spec.single[byte];
        if (single !== undefined) {
          text += `${decoder.decode(bytes.subarray(start, i))}${single}`;
          start = i + 1;
          continue;
        }
        if (spec.isLead(byte) && i + 1 < bytes.length) {
          const next = bytes[i + 1]!;
          if (spec.isTrail(next)) {
            const pair = spec.pairs?.[(byte << 8) | next];
            if (pair !== undefined) {
              text += `${decoder.decode(bytes.subarray(start, i))}${pair}`;
              start = i + 2;
            }
            i++;
          }
        }
      }
      return text + decoder.decode(bytes.subarray(start));
    },
  };
}

export function rtfFontDecoder(charset: number): RtfDecoder | undefined {
  const codePage = FONT_CODE_PAGES.get(charset);
  return codePage === undefined ? undefined : rtfCodePageDecoder(codePage);
}

export function rtfCodePageDecoder(value: number): RtfDecoder | undefined {
  const singleByte = SINGLE_BYTE_CODE_PAGES.get(value);
  if (singleByte) return singleByte;
  const macAsian = MAC_ASIAN_CODE_PAGES.get(value);
  if (macAsian) return macAsianRtfDecoder(macAsian);
  const label =
    RTF_CODE_PAGES.get(value) ?? (value >= 1250 && value <= 1258 ? `windows-${value}` : undefined);
  return label ? rtfDecoder(label) : undefined;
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
