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

type CsvDelimiter = "," | ";" | "\t";

// Push text until a delimiter is returned, or finish at the end of the sample. A delimiter stays
// viable while every record holds as many as the header. If several do, a quoted field can break
// the tie.
export function createCsvPreviewDetector({ stripBom = true } = {}) {
  // Counts outside quotes. A header count drops to zero once a record rules the delimiter out.
  let headerCommas = 0;
  let headerSemicolons = 0;
  let headerTabs = 0;
  let commas = 0;
  let semicolons = 0;
  let tabs = 0;
  let inHeader = true;
  let dataRecords = 0;
  let hasContent = false;
  let quote: "plain" | "quoted" | "closed" = "plain";
  let fieldSeparator: CsvDelimiter | undefined;
  const quotedDelimiters = new Set<CsvDelimiter>();
  let afterCr = false;
  let first = true;
  let prefix = "";

  function endRecord(): CsvDelimiter | undefined {
    if (!hasContent) return;
    const recordCommas = commas;
    const recordSemicolons = semicolons;
    const recordTabs = tabs;
    hasContent = false;
    commas = 0;
    semicolons = 0;
    tabs = 0;
    if (inHeader) {
      inHeader = false;
      headerCommas = recordCommas;
      headerSemicolons = recordSemicolons;
      headerTabs = recordTabs;
      return headerSemicolons === 0 && headerTabs === 0 ? "," : undefined;
    }
    dataRecords++;
    const commaFits = headerCommas > 0 && recordCommas === headerCommas;
    const semicolonFits = headerSemicolons > 0 && recordSemicolons === headerSemicolons;
    const tabFits = headerTabs > 0 && recordTabs === headerTabs;
    if (commaFits || semicolonFits || tabFits) {
      if (!semicolonFits && !tabFits) return ",";
      if (!commaFits && !tabFits) return ";";
      if (!commaFits && !semicolonFits) return "\t";
      if (!commaFits) headerCommas = 0;
      if (!semicolonFits) headerSemicolons = 0;
      if (!tabFits) headerTabs = 0;
      return;
    }
    // Quoted evidence counts only for tabs here, so a ragged comma file holding semicolons stays comma.
    if (dataRecords > 1) return quotedViable() === "\t" ? "\t" : bestViable();
    // Tab-separated cells often hold commas or semicolons, so those don't rule out a ragged tab file.
    if (recordTabs > 0 && tabsLead(headerCommas, headerSemicolons, headerTabs)) return "\t";
    // Comma-free records that both hold semicolons are a ragged semicolon file, not one column.
    return headerCommas === 0 && recordCommas === 0 && headerSemicolons > 0 && recordSemicolons > 0
      ? ";"
      : ",";
  }

  function quotedViable(): CsvDelimiter | undefined {
    for (const d of quotedDelimiters) {
      if ((d === "," ? headerCommas : d === ";" ? headerSemicolons : headerTabs) > 0) return d;
    }
  }

  // Only for use after a data record left several delimiters viable.
  function bestViable(): CsvDelimiter {
    if (tabsLead(headerCommas, headerSemicolons, headerTabs)) return "\t";
    return headerCommas > 0 ? "," : ";";
  }

  return {
    push(text: string): CsvDelimiter | undefined {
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
        const match = /^(?:sep=([;\t])|"sep=([;\t])")[\r\n]/i.exec(prefix);
        const directive = match?.[1] ?? match?.[2];
        if (directive === ";" || directive === "\t") return directive;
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
        // Skip ordinary text quickly: only ";" sorts after "," among the characters handled below.
        const code = text.charCodeAt(index);
        if (quote === "plain" && code > 44 && code !== 59) {
          afterCr = false;
          hasContent = true;
          fieldSeparator = undefined;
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
          // A record's first field is quoted under any delimiter, so what follows its close decides.
          if (!fieldSeparator && (char === "," || char === ";" || char === "\t")) return char;
          if (fieldSeparator && (char === fieldSeparator || char === "\r" || char === "\n")) {
            quotedDelimiters.add(fieldSeparator);
          }
        }
        if (char === "\n" || char === "\r") {
          const delimiter = endRecord();
          if (delimiter !== undefined) return delimiter;
          afterCr = char === "\r";
          fieldSeparator = undefined;
          continue;
        }
        const recordStart = !hasContent;
        hasContent = true;
        if (char === '"' && (recordStart || fieldSeparator)) {
          quote = "quoted";
          continue;
        }
        if (char === ",") commas++;
        else if (char === ";") semicolons++;
        else if (char === "\t") tabs++;
        else {
          fieldSeparator = undefined;
          continue;
        }
        fieldSeparator = char;
      }
    },
    finish(inputComplete: boolean): CsvDelimiter {
      if (inputComplete && (inHeader || hasContent) && quote !== "quoted") {
        if (quote === "closed" && fieldSeparator) quotedDelimiters.add(fieldSeparator);
        const delimiter = endRecord();
        if (delimiter !== undefined) return delimiter;
      }
      if (dataRecords > 0) return quotedViable() ?? bestViable();
      const [quoted] = quotedDelimiters;
      if (inHeader) return quoted ?? (tabsLead(commas, semicolons, tabs) ? "\t" : ",");
      // Comma is the fallback, so a partial first data record can pick it without the header.
      const evidence = quoted === "," ? quoted : quotedViable();
      if (evidence !== undefined) return evidence;
      // Trust the header unless the partial record already rules it out.
      if (
        tabsLead(headerCommas, headerSemicolons, headerTabs) &&
        (inputComplete || tabs <= headerTabs)
      )
        return "\t";
      if (
        headerSemicolons > headerCommas &&
        (inputComplete || (headerCommas === 0 && semicolons <= headerSemicolons))
      )
        return ";";
      return ",";
    },
  };
}

// Tabs rarely appear inside cells, so they win a tie only when they outnumber the other delimiters.
function tabsLead(commas: number, semicolons: number, tabs: number) {
  return tabs > commas && tabs > semicolons;
}
