import { GENERIC_MIME_TYPES } from "./image.ts";

export function filePreviewDelimiter(file: { name: string; mimeType?: string }): "," | "\t" | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime === "text/csv") return ",";
  // Windows labels .csv files as Excel sheets when Excel is installed.
  if (mime === "application/vnd.ms-excel" && /\.csv$/i.test(file.name)) return ",";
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
  };
  for (let index = rowStart; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') {
        if (cell.length <= maxCellLength) cell += '"';
        else truncated = true;
        index++;
        continue;
      }
      if (quoted || cell === "") {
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
    } else if (cell.length <= maxCellLength) cell += char;
    else truncated = true;
  }
  if (rowStart < text.length) {
    endCell();
    rows.push(row);
  }
  return { rows, truncated: truncated || quoted };
}

// Push text until a delimiter is returned, or finish at the end of the sample. Records are
// compared with the header until one tells the two delimiters apart; a lasting tie keeps commas.
export function createCsvPreviewDetector({ stripBom = true } = {}) {
  let headerCommas = 0;
  let headerSemicolons = 0;
  let commas = 0;
  let semicolons = 0;
  let inHeader = true;
  let dataRecords = 0;
  let hasContent = false;
  let quote: "plain" | "quoted" | "closed" = "plain";
  let quotedRecordStart = false;
  let fieldStart = true;
  let afterCr = false;
  let first = true;

  function endRecord(): "," | ";" | undefined {
    const content = hasContent;
    const recordCommas = commas;
    const recordSemicolons = semicolons;
    hasContent = false;
    commas = 0;
    semicolons = 0;
    if (!content) return;
    if (inHeader) {
      inHeader = false;
      headerCommas = recordCommas;
      headerSemicolons = recordSemicolons;
      return headerSemicolons === 0 ? "," : undefined;
    }
    dataRecords++;
    if (recordSemicolons !== headerSemicolons) return ",";
    if (headerCommas === 0 || recordCommas !== headerCommas) return ";";
  }

  return {
    push(text: string): "," | ";" | undefined {
      if (text.length === 0) return;
      const start = first && stripBom && text.charCodeAt(0) === 0xfeff ? 1 : 0;
      first = false;
      for (let index = start; index < text.length; index++) {
        const char = text[index];
        if (afterCr) {
          afterCr = false;
          if (char === "\n") continue;
        }
        if (quote === "quoted") {
          hasContent = true;
          if (char === '"') quote = "closed";
          continue;
        }
        if (quote === "closed") {
          if (char === '"') {
            quote = "quoted";
            continue;
          }
          quote = "plain";
          // A record's first field is quoted under either delimiter, so what follows its close decides.
          if (quotedRecordStart) {
            quotedRecordStart = false;
            if (char === "," || char === ";") return char;
          }
        }
        if (char === "\n" || char === "\r") {
          const delimiter = endRecord();
          if (delimiter !== undefined) return delimiter;
          afterCr = char === "\r";
          fieldStart = true;
          continue;
        }
        const recordStart = !hasContent;
        hasContent = true;
        if (char === '"' && fieldStart) {
          quote = "quoted";
          quotedRecordStart = recordStart;
        } else if (char === ",") commas++;
        else if (char === ";") semicolons++;
        fieldStart = char === "," || char === ";";
      }
    },
    finish(inputComplete: boolean): "," | ";" {
      if (inputComplete && (inHeader || hasContent) && quote !== "quoted") {
        const delimiter = endRecord();
        if (delimiter !== undefined) return delimiter;
      }
      if (dataRecords > 0 || inHeader) return ",";
      if (inputComplete) return headerSemicolons > headerCommas ? ";" : ",";
      // Trust a comma-free header unless the partial record already rules it out.
      return headerCommas === 0 && semicolons <= headerSemicolons ? ";" : ",";
    },
  };
}

export type DelimitedColumnKind = "number" | "date" | "text";

const NUMERIC_CELL = /^[-+]?[$€£¥]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?%?$/;
const DATE_CELL =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function delimitedCellKind(cell: string): DelimitedColumnKind {
  if (/\d/.test(cell) && NUMERIC_CELL.test(cell)) return "number";
  return DATE_CELL.test(cell) ? "date" : "text";
}

/**
 * Classifies each column from its body cells (the header row excluded) so the
 * table can set numbers and dates in mono and right-align numbers. Blank cells
 * do not count, and a column with no filled cells stays text.
 */
export function delimitedColumnKinds(
  bodyRows: ReadonlyArray<ReadonlyArray<string>>,
  columnCount: number,
): DelimitedColumnKind[] {
  return Array.from({ length: columnCount }, (_, columnIndex) => {
    let kind: DelimitedColumnKind | null = null;
    for (const row of bodyRows) {
      const cell = row[columnIndex]?.trim() ?? "";
      if (cell === "") continue;
      const cellKind = delimitedCellKind(cell);
      if (cellKind === "text" || (kind !== null && kind !== cellKind)) return "text";
      kind = cellKind;
    }
    return kind ?? "text";
  });
}
