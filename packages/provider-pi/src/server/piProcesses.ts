const MAX_PROCESSES = 12;
const MAX_OUTPUT_LINES = 4;
const MAX_OUTPUT_CHARS = 700;
const MAX_TEXT_CHARS = 400;

export interface PiProcessSnapshotEntry {
  readonly id: string;
  readonly pid?: number;
  readonly command: string;
  readonly cwd?: string;
  readonly startTime?: number;
  readonly status: string;
  readonly outputTail: ReadonlyArray<{
    readonly stream: "stdout" | "stderr";
    readonly text: string;
  }>;
}

export interface PiProcessesSnapshot {
  readonly processes: ReadonlyArray<PiProcessSnapshotEntry>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function redact(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[^\s]+/gi, "$1[redacted]")
    .replace(
      /\b(api[_-]?key|authorization|token|secret|password|passwd)(\s*[=:]\s*)[^\s]+/gi,
      "$1$2[redacted]",
    )
    .replace(/\b(sk|xox[baprs]|gh[pousr]|github_pat|npm)_[A-Za-z0-9_-]{8,}\b/g, "[redacted]");
}

function clean(value: unknown, maxLength = MAX_TEXT_CHARS): string {
  return typeof value === "string"
    ? redact(value)
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")
        .trim()
        .slice(0, maxLength)
    : "";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Decodes the string-widget bridge defensively; extension input is never trusted. */
export function parsePiProcessesWidgetLines(
  lines: ReadonlyArray<string>,
  snapshotPrefix: string,
  processPrefix: string,
): PiProcessesSnapshot | undefined {
  const header = lines.find((line) => line.startsWith(snapshotPrefix));
  if (header === undefined) return undefined;
  const headerJson = parseJson(header.slice(snapshotPrefix.length));
  if (!isRecord(headerJson) || headerJson.version !== 1) return undefined;
  const processes: Array<PiProcessSnapshotEntry> = [];
  for (const line of lines) {
    if (!line.startsWith(processPrefix) || processes.length >= MAX_PROCESSES) continue;
    const json = parseJson(line.slice(processPrefix.length));
    if (!isRecord(json)) continue;
    const id = clean(json.id, 128);
    const status = clean(json.status, 32);
    if (id.length === 0 || status.length === 0) continue;
    const outputTail: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
    let outputChars = 0;
    if (Array.isArray(json.outputTail)) {
      for (const rawLine of json.outputTail) {
        if (outputTail.length >= MAX_OUTPUT_LINES || outputChars >= MAX_OUTPUT_CHARS) break;
        if (!isRecord(rawLine)) continue;
        const stream = rawLine.stream;
        if (stream !== "stdout" && stream !== "stderr") continue;
        const text = clean(rawLine.text, 240);
        if (text.length === 0) continue;
        outputChars += text.length;
        outputTail.push({ stream, text });
      }
    }
    processes.push({
      id,
      ...(typeof json.pid === "number" && Number.isInteger(json.pid) ? { pid: json.pid } : {}),
      command: clean(json.command, 400),
      ...(clean(json.cwd, 240).length === 0 ? {} : { cwd: clean(json.cwd, 240) }),
      ...(typeof json.startTime === "number" && Number.isFinite(json.startTime)
        ? { startTime: json.startTime }
        : {}),
      status,
      outputTail,
    });
  }
  return { processes };
}
