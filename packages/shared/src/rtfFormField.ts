import { type RtfCharacterStyle, rtfStyleFlag } from "./rtf.ts";

// Control words match as the RTF readers match them, so offsets from here line up with theirs.
const RTF_FIELD_TOKEN = /[{}]|\\(?:([a-z]+)(-?\d+)? ?|[^])|[^{}\\\r\n ]+/gi;
// Word stores this \ffres until someone picks an entry; the field then shows \ffdefres.
const RTF_UNSET_CHOICE = 25;
// Both readers print a starred character style's run, {\*\cs7 text}, a shape's text box under
// {\*\shpinst or {\*\do, and these named characters.
const RTF_KEPT_STARRED = /[\r\n]*\\(?:cs-?\d|(?:shpinst|do)(?![a-z]))/iy;
const RTF_SKIPPED_DESTINATION = /^(?:pict|object|sp|shprslt|comment|bkmkstart|bkmkend)$/;
const RTF_NAMED_CHARACTER = /^(?:e[mn]dash|bullet|[lr](?:dbl)?quote|e[mn]space|qmspace)$/;

// A drop-down form field keeps its choice in the instruction: \ffres indexes the {\*\ffl entry}
// groups. Given the offset after a \fldinst word, the returned function answers with the offset
// after the chosen entry's \ffl word, or nothing when the field caches result text to show instead.
// A check box (\fftype1) keeps its state in the same words; the answer for one is its mark.
export function rtfFormFieldChoices(
  source: string,
  characterStyles: Map<number, RtfCharacterStyle> = new Map(),
) {
  const token = new RegExp(RTF_FIELD_TOKEN);
  // An instruction is scanned once, however many \fldinst words it repeats.
  let scannedThrough = 0;
  // A \bin length that does not fit the document ends the scan; the reader reports it on arrival.
  const next = () => {
    const match = token.exec(source);
    if (match?.[1] !== "bin") return match;
    const length = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isSafeInteger(length) || length < 0 || length > source.length - token.lastIndex)
      return null;
    token.lastIndex += length;
    return match;
  };

  return (instruction: number): number | "☒" | "☐" | undefined => {
    if (instruction < scannedThrough) return;
    token.lastIndex = instruction;
    scannedThrough = source.length;
    const entries: number[] = [];
    let chosen: number | undefined;
    let byDefault = 0;
    let checkBox = false;
    let depth = 1;
    for (let match; depth > 0 && (match = next());) {
      if (match[0] === "{") depth++;
      else if (match[0] === "}") depth--;
      else if (match[1] === "ffl") entries.push(token.lastIndex);
      else if (match[1] === "fftype") checkBox = match[2] === "1";
      else if (match[1] === "ffres") chosen = Number(match[2]);
      else if (match[1] === "ffdefres") byDefault = Number(match[2]);
    }
    if (depth > 0) return;
    scannedThrough = token.lastIndex;
    const choice = chosen === undefined || chosen === RTF_UNSET_CHOICE ? byDefault : chosen;
    const shown = checkBox ? (choice ? "☒" : "☐") : entries[choice];
    if (shown === undefined) return;

    // The rest of the field is its result. Text there is what the field shows, unless it sits in
    // an ignorable destination such as a bookmark, in a picture, object or shape copy, which the
    // readers skip, or is hidden or deleted in an old text box. Stopping at a nested field keeps
    // the scans of a run of fields linear.
    let ignoredFrom: number | undefined;
    let format: {
      oldBox: boolean;
      own?: RtfCharacterStyle;
      style?: RtfCharacterStyle;
      inherited?: RtfCharacterStyle | undefined;
    } = { oldBox: false };
    const formats: (typeof format)[] = [];
    const unseen = (flag: "hiddenText" | "deleted") => format.own?.[flag] ?? format.style?.[flag];
    for (let match; depth >= 0 && (match = next());) {
      if (match[0] === "{") {
        depth++;
        formats.push({ ...format });
        format.inherited = format.style;
      } else if (match[0] === "}") {
        format = formats.pop() ?? format;
        if (--depth < (ignoredFrom ?? 0)) ignoredFrom = undefined;
      } else if (match[0] === "\\*") {
        RTF_KEPT_STARRED.lastIndex = token.lastIndex;
        if (!RTF_KEPT_STARRED.test(source)) ignoredFrom ??= depth;
      } else if (RTF_SKIPPED_DESTINATION.test(match[1] ?? "")) ignoredFrom ??= depth;
      else if (match[1] === "fldinst") return;
      else if (match[1] === "do") format = { ...format, oldBox: true };
      else if (match[1] === "plain") format = { oldBox: format.oldBox };
      else if (match[1] === "v" || match[1] === "deleted") {
        const flag = match[1] === "v" ? "hiddenText" : "deleted";
        format = { ...format, own: { ...format.own, [flag]: Number(match[2] ?? 1) !== 0 } };
      } else if (match[1] === "cs" && match[2] !== undefined) {
        const { inherited } = format;
        const id = Number(match[2]);
        const style = {
          hiddenText:
            rtfStyleFlag(characterStyles, id, "hiddenText") ?? inherited?.hiddenText ?? null,
          deleted: rtfStyleFlag(characterStyles, id, "deleted") ?? inherited?.deleted ?? null,
        };
        format = { ...format, style };
      } else if (
        ignoredFrom === undefined &&
        !(format.oldBox && (unseen("hiddenText") || unseen("deleted"))) &&
        (match[1] === undefined || match[1] === "u" || RTF_NAMED_CHARACTER.test(match[1]))
      )
        return;
    }
    return depth < 0 ? shown : undefined;
  };
}
