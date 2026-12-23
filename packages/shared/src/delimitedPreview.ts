import { GENERIC_MIME_TYPES } from "./image.ts";

export function filePreviewDelimiter(file: { name: string; mimeType?: string }): "," | "\t" | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime === "text/csv") return ",";
  // Windows labels .csv files as Excel sheets when Excel is installed; some
  // browsers and apps label them application/csv.
  if (
    (mime === "application/csv" || mime === "application/vnd.ms-excel") &&
    /\.csv$/i.test(file.name)
  )
    return ",";
  if (mime === "text/tab-separated-values") return "\t";
  if (mime && mime !== "text/plain" && !GENERIC_MIME_TYPES.has(mime)) return null;
  if (/\.csv$/i.test(file.name)) return ",";
  if (/\.tsv$/i.test(file.name)) return "\t";
  return null;
}

export function parseDelimitedPreview(
  text: string,
  delimiter: "," | ";" | "\t",
  {
    maxRows = 100,
    maxColumns = 30,
    maxCellLength = 2000,
    detectCsv = true,
    stripBom = true,
    inputComplete = true,
  }: {
    maxRows?: number;
    maxColumns?: number;
    maxCellLength?: number;
    detectCsv?: boolean;
    stripBom?: boolean;
    inputComplete?: boolean;
  } = {},
) {
  if (delimiter === "," && detectCsv) {
    const detector = createCsvPreviewDetector({ stripBom });
    delimiter = detector.push(text) ?? detector.finish(inputComplete);
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let cellHasContent = false;
  let quoted = false;
  let truncated = false;
  let rowStart = stripBom && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  // At the start of a file, skip blank lines so the first nonempty record is the header.
  // Worker pages pass stripBom: false and can start on an interior blank record.
  while (stripBom && (text[rowStart] === "\r" || text[rowStart] === "\n")) rowStart++;
  const endCell = () => {
    if (cell.length > maxCellLength) {
      let end = maxCellLength;
      const before = cell.charCodeAt(end - 1);
      const after = cell.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
      cell = cell.slice(0, end);
      truncated = true;
    }
    if (row.length < maxColumns) row.push(cell);
    else truncated = true;
    cell = "";
    cellHasContent = false;
  };
  const boundary = delimiter === "," ? /[",\r\n]/g : delimiter === ";" ? /[";\r\n]/g : /["\t\r\n]/g;
  for (let index = rowStart; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') {
        if (row.length < maxColumns) {
          if (cell.length <= maxCellLength) cell += '"';
          else truncated = true;
        }
        cellHasContent = true;
        index++;
        continue;
      }
      if (quoted || !cellHasContent) {
        quoted = !quoted;
        continue;
      }
    }
    if (!quoted && (char === delimiter || char === "\n" || char === "\r")) {
      endCell();
      if (char !== delimiter) {
        rows.push(row);
        row = [];
        if (char === "\r" && text[index + 1] === "\n") index++;
        rowStart = index + 1;
        if (rows.length === maxRows)
          return { rows, truncated: truncated || index < text.length - 1 };
      }
    } else {
      let next: number;
      if (quoted) {
        const close = text.indexOf('"', index + 1);
        next = close === -1 ? text.length : close;
      } else {
        boundary.lastIndex = index + 1;
        next = boundary.exec(text)?.index ?? text.length;
      }
      cellHasContent = true;
      if (row.length >= maxColumns) {
        index = next - 1;
        continue;
      }
      // Keep one code unit past the limit so endCell still sees and reports the overflow.
      if (cell.length <= maxCellLength)
        cell += text.slice(index, Math.min(next, index + maxCellLength + 1 - cell.length));
      else truncated = true;
      index = next - 1;
    }
  }
  if (rowStart < text.length) {
    endCell();
    rows.push(row);
  }
  return { rows, truncated: truncated || quoted };
}

// Metadata lines above a comma table can look like a tab-separated file, so read this many records
// with tabs before deciding. A record without tabs that holds commas or semicolons rules tabs out.
const TAB_RECORDS = 10;

// Push text until a delimiter is returned, or finish at the end of the sample. Records are
// compared with the header. If both counts stay consistent, a quoted field can break the tie.
// Tabs win when they lead the header and the records after it hold them too.
export function createCsvPreviewDetector({ stripBom = true } = {}) {
  let headerCommas = 0;
  let headerSemicolons = 0;
  let commas = 0;
  let semicolons = 0;
  let tabs = 0;
  let tabPending = false;
  let tabLed = false;
  let tabRecords = 0;
  let withoutTabs: "," | ";" | undefined;
  let inHeader = true;
  let dataRecords = 0;
  let hasContent = false;
  let quote: "plain" | "quoted" | "closed" = "plain";
  let fieldSeparator: "," | ";" | "\t" | undefined;
  let quotedDelimiter: "," | ";" | undefined;
  let afterCr = false;
  let first = true;
  let prefix = "";

  const tabsLead = () => tabs > commas && tabs > semicolons;

  function endRecord(): "," | ";" | "\t" | undefined {
    if (!hasContent) return;
    if (inHeader) tabLed = tabsLead();
    else if (tabs > 0) tabRecords++;
    else if (tabRecords === 0 || commas > 0 || semicolons > 0) tabLed = false;
    tabs = 0;
    const delimiter = compareRecord();
    withoutTabs ??= delimiter;
    if (!tabLed) return withoutTabs;
    if (tabRecords === TAB_RECORDS) return "\t";
  }

  function compareRecord(): "," | ";" | undefined {
    const recordCommas = commas;
    const recordSemicolons = semicolons;
    hasContent = false;
    commas = 0;
    semicolons = 0;
    if (inHeader) {
      inHeader = false;
      headerCommas = recordCommas;
      headerSemicolons = recordSemicolons;
      return headerSemicolons === 0 ? "," : undefined;
    }
    dataRecords++;
    // Comma-free records that both hold semicolons are a ragged semicolon file, not one column.
    if (recordSemicolons !== headerSemicolons)
      return headerCommas === 0 && recordCommas === 0 && recordSemicolons > 0 ? ";" : ",";
    if (headerCommas === 0 || recordCommas !== headerCommas) return ";";
  }

  return {
    push(text: string): "," | ";" | "\t" | undefined {
      if (text.length === 0) return;
      let start = first && stripBom && text.charCodeAt(0) === 0xfeff ? 1 : 0;
      first = false;
      if (stripBom && prefix.length === 0) {
        while (text[start] === "\r" || text[start] === "\n") start++;
      }
      // Calc may quote the entire sep= line. Wait for its line break across chunks
      // so an ordinary first field like "sep=;",price doesn't override detection.
      const remaining = '"sep=;"\n'.length - prefix.length;
      if (remaining > 0) {
        prefix += text.slice(start, start + remaining);
        if (/^(?:sep=;|"sep=;")[\r\n]/i.test(prefix)) return ";";
        if (/^(?:sep=\t|"sep=\t")[\r\n]/i.test(prefix)) return "\t";
      }
      for (let index = start; index < text.length; index++) {
        if (quote === "quoted") {
          hasContent = true;
          const next = text.indexOf('"', index);
          if (next === -1) return;
          quote = "closed";
          index = next;
          continue;
        }
        const char = text[index];
        if (afterCr) {
          afterCr = false;
          if (char === "\n") continue;
        }
        if (quote === "closed") {
          if (char === '"') {
            quote = "quoted";
            continue;
          }
          quote = "plain";
          // A record's first field is quoted under either delimiter, so what follows its close decides.
          if (!fieldSeparator && (char === "," || char === ";")) return char;
          if (
            fieldSeparator !== "\t" &&
            (char === fieldSeparator || char === "\r" || char === "\n")
          ) {
            quotedDelimiter ??= fieldSeparator;
          }
        }
        if (char === "\n" || char === "\r") {
          const delimiter = endRecord();
          if (delimiter !== undefined) return delimiter;
          afterCr = char === "\r";
          fieldSeparator = undefined;
          tabPending = false;
          continue;
        }
        const recordStart = !hasContent;
        hasContent = true;
        if (tabPending && char !== "," && char !== ";") tabs++;
        tabPending = false;
        if (char === '"' && (recordStart || fieldSeparator)) {
          quote = "quoted";
          continue;
        }
        if (char === "\t") {
          // Some exporters pad every cell with a tab to keep Excel from reformatting it. A tab at
          // either end of the header or beside a comma or semicolon is padding, not a separator.
          tabPending = inHeader && !recordStart && fieldSeparator !== "," && fieldSeparator !== ";";
          if (!inHeader) tabs++;
          fieldSeparator = inHeader || tabLed ? "\t" : undefined;
          continue;
        }
        if (char === ",") commas++;
        else if (char === ";") semicolons++;
        fieldSeparator = char === "," || char === ";" ? char : undefined;
      }
    },
    finish(inputComplete: boolean): "," | ";" | "\t" {
      if (inputComplete && (inHeader || hasContent) && quote !== "quoted") {
        if (quote === "closed" && fieldSeparator !== "\t") quotedDelimiter ??= fieldSeparator;
        const delimiter = endRecord();
        if (delimiter !== undefined) return delimiter;
      }
      if (tabLed || (inHeader && tabsLead())) return "\t";
      if (dataRecords > 0) return quotedDelimiter ?? ",";
      if (inHeader) return quotedDelimiter ?? ",";
      if (inputComplete) return quotedDelimiter ?? (headerSemicolons > headerCommas ? ";" : ",");
      // Trust a comma-free header unless the partial record already rules it out.
      return quotedDelimiter ?? (headerCommas === 0 && semicolons <= headerSemicolons ? ";" : ",");
    },
  };
}
