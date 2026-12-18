import type {
  OrchestrationV2CommandProgress,
  OrchestrationV2CommandProgressHint,
} from "@t3tools/contracts";

export type CommandProgress = OrchestrationV2CommandProgress;

/** An agent's hint with its pattern compiled; build one with `compileCommandProgressHint`. */
export interface CompiledCommandProgressHint {
  readonly regex: RegExp;
  readonly hint: OrchestrationV2CommandProgressHint;
}

/** The last OSC 9;4 report: state 0 clears, 1 normal, 2 error, 3 indeterminate, 4 warning. */
export interface Osc94Progress {
  readonly state: number;
  readonly percent: number;
}

/** One parse result plus what the next parse needs to confirm a generic match. */
export interface CommandProgressSample {
  readonly progress: CommandProgress | undefined;
  /** A generic match seen once; it becomes determinate when the next frame repeats it. */
  readonly candidate?: { readonly key: string; readonly value: number };
}

type Determinate = Omit<CommandProgress, "lastLine" | "quietMs" | "recognizer" | "etaSeconds">;

interface Recognizer {
  readonly id: string;
  readonly parse: (lines: ReadonlyArray<string>) => Determinate | undefined;
}

const MAX_LINE_CHARS = 160;
const SCAN_LINES = 40;
/** Agent patterns run on the server every second, so their input and size stay small. */
const MAX_HINT_PATTERN_CHARS = 200;
const HINT_SCAN_LINES = 5;
const MAX_HINT_LINE_CHARS = 300;
// A group that repeats a quantified part, like `(a+)+` or `(\w*)*`, can backtrack for minutes.
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)[+*{]/u;

const OSC94 = /\u001b\]9;4;(\d)(?:;(\d{1,3}))?(?:\u0007|\u001b\\)/gu;

/** Scans a raw chunk for the last OSC 9;4 report, which normalized output no longer carries. */
export function scanOsc94Progress(chunk: string): Osc94Progress | undefined {
  if (!chunk.includes("\u001b]9;4;")) return undefined;
  let last: Osc94Progress | undefined;
  for (const match of chunk.matchAll(OSC94)) {
    last = { state: Number(match[1]), percent: Math.min(100, Number(match[2] ?? 0)) };
  }
  return last;
}

const SIZE_UNITS: Record<string, number> = {
  "": 1,
  b: 1,
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
  t: 1024 ** 4,
};

function parseSize(text: string): number | undefined {
  const match = /^([\d.,]+)\s*([kmgt]?)(?:i?b)?$/iu.exec(text.trim());
  if (!match) return undefined;
  const value = Number(match[1]!.replaceAll(",", ""));
  const scale = SIZE_UNITS[match[2]!.toLowerCase()];
  return Number.isFinite(value) && scale !== undefined ? value * scale : undefined;
}

function parseClock(text: string): number {
  return text.split(":").reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function lastMatch(lines: ReadonlyArray<string>, pattern: RegExp): RegExpExecArray | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = pattern.exec(lines[index]!);
    if (match) return match;
  }
  return undefined;
}

function counter(current: number, total: number, rest: Determinate = {}): Determinate | undefined {
  if (!(total > 0) || current < 0 || current > total) return undefined;
  return { fraction: current / total, current, total, ...rest };
}

const docker: Recognizer = {
  id: "docker",
  parse: (lines) => {
    const buildkit = lastMatch(lines, /^#\d+ \[(?:[\w.-]+ )?\s*(\d+)\/(\d+)\] (.+)$/u);
    const classic = buildkit ? undefined : lastMatch(lines, /^Step (\d+)\/(\d+) : (.+)$/u);
    const match = buildkit ?? classic;
    if (!match) return undefined;
    return counter(Number(match[1]), Number(match[2]), {
      unit: "steps",
      phase: match[3]!.trim().slice(0, MAX_LINE_CHARS),
    });
  },
};

const testSummary: Recognizer = {
  id: "tests",
  parse: (lines) => {
    // vitest: "Tests  3 failed | 1281 passed (2031)"; jest: "Tests: 3 failed, 1281 passed, 2031 total".
    const vitest = lastMatch(lines, /^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/u);
    const jest = vitest ? undefined : lastMatch(lines, /^\s*Tests:\s+(.+?),\s+(\d+) total\s*$/u);
    const match = vitest ?? jest;
    if (!match) return undefined;
    let done = 0;
    let failed = 0;
    for (const part of match[1]!.matchAll(/(\d+) (failed|passed|skipped|todo)/gu)) {
      done += Number(part[1]);
      if (part[2] === "failed") failed += Number(part[1]);
    }
    return counter(done, Number(match[2]), {
      unit: "items",
      noun: "tests",
      ...(failed > 0 ? { counts: { failed } } : {}),
    });
  },
};

const pytest: Recognizer = {
  id: "pytest",
  parse: (lines) => {
    const collected = lastMatch(lines, /\bcollected (\d+) items?\b/u);
    const percent = lastMatch(lines, /\[\s*(\d{1,3})%\]\s*$/u);
    if (!percent || !collected) return undefined;
    const total = Number(collected[1]);
    let failed = 0;
    for (const line of lines) {
      if (/ FAILED\b/u.test(line)) failed += 1;
      else if (/^[.FEsxX]+\s+\[\s*\d{1,3}%\]\s*$/u.test(line)) {
        failed += [...line.matchAll(/[FE]/gu)].length;
      }
    }
    const fraction = clampFraction(Number(percent[1]) / 100);
    return {
      fraction,
      current: Math.round(fraction * total),
      total,
      unit: "items",
      noun: "tests",
      ...(failed > 0 ? { counts: { failed } } : {}),
    };
  },
};

const tqdm: Recognizer = {
  id: "tqdm",
  parse: (lines) => {
    const match = lastMatch(
      lines,
      /(\d{1,3})%\|[^|]*\|\s*([\d.]+[kMGT]?)\/([\d.]+[kMGT]?)\s*\[[^\]]*?(B\/s)?\]/u,
    );
    if (!match) return undefined;
    const bytes = match[4] !== undefined;
    const current = bytes ? parseSize(match[2]!) : Number(match[2]);
    const total = bytes ? parseSize(match[3]!) : Number(match[3]);
    const fraction = clampFraction(Number(match[1]) / 100);
    return current !== undefined && total !== undefined && Number.isFinite(current + total)
      ? { fraction, current, total, unit: bytes ? "bytes" : "items" }
      : { fraction };
  },
};

const curl: Recognizer = {
  id: "curl",
  parse: (lines) => {
    // " 38 16.0G   38 6144M    0     0  92.0M      0  0:02:57  0:01:06  0:01:51 92.1M"
    const meter = lastMatch(
      lines,
      /^\s*(\d{1,3})\s+([\d.]+[kMGT]?)\s+(\d{1,3})\s+([\d.]+[kMGT]?)\s+\d+\s+[\d.]+[kMGT]?\s+[\d.]+[kMGT]?\s+[\d.]+[kMGT]?\s+[\d:-]+\s+[\d:-]+\s+[\d:-]+\s+[\d.]+[kMGT]?\s*$/u,
    );
    if (meter) {
      const total = parseSize(meter[2]!);
      const current = parseSize(meter[4]!);
      const fraction = clampFraction(Number(meter[3]) / 100);
      return total && current !== undefined
        ? { fraction, current, total, unit: "bytes" }
        : { fraction };
    }
    // curl -#: "################                         38.2%"
    const bar = lastMatch(lines, /^#+\s*(\d{1,3}(?:\.\d)?)%\s*$/u);
    return bar ? { fraction: clampFraction(Number(bar[1]) / 100) } : undefined;
  },
};

const wget: Recognizer = {
  id: "wget",
  parse: (lines) => {
    // "model.gguf   38%[=====>       ]   6.10G  92.0MB/s    eta 2m 3s"
    const match = lastMatch(lines, /\s(\d{1,3})%\[[=> ]*\]\s+([\d.,]+[KMGT]?)\s/u);
    if (!match) return undefined;
    const fraction = clampFraction(Number(match[1]) / 100);
    const current = parseSize(match[2]!);
    return current === undefined || fraction === 0
      ? { fraction }
      : { fraction, current, total: current / fraction, unit: "bytes" };
  },
};

const rsync: Recognizer = {
  id: "rsync",
  parse: (lines) => {
    // "  6,144,000,000  38%   92.00MB/s    0:02:57"
    const match = lastMatch(
      lines,
      /^\s*([\d,]+)\s+(\d{1,3})%\s+[\d.]+[kMGT]?B\/s\s+\d+:\d{2}:\d{2}/u,
    );
    if (!match) return undefined;
    const fraction = clampFraction(Number(match[2]) / 100);
    const current = Number(match[1]!.replaceAll(",", ""));
    return fraction === 0
      ? { fraction }
      : { fraction, current, total: Math.round(current / fraction), unit: "bytes" };
  },
};

const ffmpeg: Recognizer = {
  id: "ffmpeg",
  parse: (lines) => {
    const duration = lastMatch(lines, /Duration: (\d+:\d{2}:\d{2}(?:\.\d+)?)/u);
    const time = lastMatch(lines, /\btime=(\d+:\d{2}:\d{2}(?:\.\d+)?)/u);
    if (!duration || !time) return undefined;
    const total = parseClock(duration[1]!);
    const current = Math.min(total, parseClock(time[1]!));
    return counter(current, total, { unit: "seconds" });
  },
};

/** Checks an agent's pattern before it runs; the error tells the agent what to change. */
export function compileCommandProgressHint(
  hint: OrchestrationV2CommandProgressHint,
): CompiledCommandProgressHint | { readonly error: string } {
  if (hint.pattern.length > MAX_HINT_PATTERN_CHARS) {
    return { error: `progressHint.pattern is over ${MAX_HINT_PATTERN_CHARS} characters.` };
  }
  if (NESTED_QUANTIFIER.test(hint.pattern)) {
    return { error: "progressHint.pattern repeats a group that already repeats, like `(a+)+`." };
  }
  let regex: RegExp;
  let groups: number;
  try {
    regex = new RegExp(hint.pattern);
    groups = new RegExp(`(?:${hint.pattern})|`).exec("")!.length - 1;
  } catch {
    return { error: "progressHint.pattern is not a valid regular expression." };
  }
  if (groups < 1 || groups > 2) {
    return {
      error:
        "progressHint.pattern needs one or two capture groups: the count done, then the total.",
    };
  }
  if (groups === 1 && hint.total === undefined) {
    return { error: "progressHint needs `total` when its pattern captures only the count." };
  }
  return { regex, hint };
}

function hinted(
  lines: ReadonlyArray<string>,
  { regex, hint }: CompiledCommandProgressHint,
): Determinate | undefined {
  const unit = hint.unit ?? "items";
  const value = (text: string | undefined) =>
    text === undefined
      ? undefined
      : unit === "bytes"
        ? parseSize(text)
        : Number(text.replaceAll(",", ""));
  for (
    let index = lines.length - 1;
    index >= lines.length - HINT_SCAN_LINES && index >= 0;
    index -= 1
  ) {
    const match = regex.exec(lines[index]!.slice(-MAX_HINT_LINE_CHARS));
    if (!match) continue;
    const current = value(match[1]);
    const total = match[2] === undefined ? hint.total : value(match[2]);
    if (!Number.isFinite(current) || !Number.isFinite(total)) return undefined;
    return counter(current!, total!, {
      unit,
      ...(hint.noun === undefined ? {} : { noun: hint.noun }),
    });
  }
  return undefined;
}

/** Specific formats are trusted on the first frame. */
const RECOGNIZERS: ReadonlyArray<Recognizer> = [
  docker,
  testSummary,
  pytest,
  tqdm,
  curl,
  wget,
  rsync,
  ffmpeg,
];

/** A count or percent on the last line; trusted only once a second frame repeats it. */
function genericMatch(
  line: string,
): { readonly key: string; readonly value: number; readonly progress: Determinate } | undefined {
  const pair =
    /[[(](\d+)\s*\/\s*(\d+)[\])]/u.exec(line) ??
    /\b(\d+)\s*\/\s*(\d+)\b(?![\d/.:-])/u.exec(line) ??
    /\b(\d+) of (\d+)\b/u.exec(line);
  if (pair) {
    const current = Number(pair[1]);
    const total = Number(pair[2]);
    const progress = counter(current, total, { unit: "items" });
    return progress ? { key: `count:${total}`, value: current, progress } : undefined;
  }
  const percent = /(?<![\d.])(\d{1,3}(?:\.\d+)?)\s?%/u.exec(line);
  if (!percent) return undefined;
  const value = Number(percent[1]);
  return value <= 100 ? { key: "percent", value, progress: { fraction: value / 100 } } : undefined;
}

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

/**
 * Parses progress from a command's plain-text screen tail. Pass the previous sample so a
 * generic count or percent only shows as a bar after it holds or grows across two frames.
 * An agent's hint outranks the built-in recognizers; OSC 9;4 outranks both.
 */
export function parseCommandProgress(
  screenTail: string,
  previous?: CommandProgressSample,
  osc94?: Osc94Progress,
  hint?: CompiledCommandProgressHint,
): CommandProgressSample {
  const lines = screenTail.split("\n").slice(-SCAN_LINES);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const last = lines.at(-1)?.trim();
  const lastLine = last ? last.slice(0, MAX_LINE_CHARS) : undefined;

  if (osc94 !== undefined && osc94.state !== 0) {
    const fraction = osc94.state === 3 ? undefined : clampFraction(osc94.percent / 100);
    return { progress: compact({ fraction, lastLine, recognizer: "osc94" }) };
  }
  const fromHint = hint === undefined ? undefined : hinted(lines, hint);
  if (fromHint) return { progress: compact({ ...fromHint, lastLine, recognizer: "hint" }) };
  for (const recognizer of RECOGNIZERS) {
    const found = recognizer.parse(lines);
    if (found) {
      return { progress: compact({ ...found, lastLine, recognizer: recognizer.id }) };
    }
  }
  const generic = lastLine === undefined ? undefined : genericMatch(lastLine);
  if (generic) {
    const prior = previous?.candidate;
    const confirmed = prior?.key === generic.key && prior.value <= generic.value;
    const candidate = { key: generic.key, value: generic.value };
    return confirmed
      ? { progress: compact({ ...generic.progress, lastLine, recognizer: "generic" }), candidate }
      : { progress: compact({ lastLine }), candidate };
  }
  return { progress: lastLine === undefined ? undefined : { lastLine } };
}
