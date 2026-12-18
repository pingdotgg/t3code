import type {
  OrchestrationV2CommandProgress,
  OrchestrationV2CommandProgressHint,
} from "@t3tools/contracts";

export type CommandProgress = OrchestrationV2CommandProgress;

/** An agent's hint with its template compiled; build one with `compileCommandProgressHint`. */
export interface CompiledCommandProgressHint {
  readonly regex: RegExp;
  readonly hint: OrchestrationV2CommandProgressHint;
}

/** The last OSC 9;4 report: state 0 clears, 1 normal, 2 error, 3 indeterminate, 4 warning. */
export interface Osc94Progress {
  readonly state: number;
  readonly percent: number;
}

type Determinate = Omit<CommandProgress, "lastLine" | "quietMs" | "recognizer" | "etaSeconds">;

/** What a long run printed once that later frames still need after it scrolls out of view. */
export interface RememberedProgress {
  readonly pytestTotal?: number;
  readonly ffmpegSeconds?: number;
  /** BuildKit steps by their `#N` id; a step's log lines carry only that id. */
  readonly dockerSteps?: ReadonlyMap<string, Determinate>;
  /** Failures per finished pytest progress line, so each line counts once. */
  readonly pytestFailures?: ReadonlyMap<string, number>;
}

/** One parse result plus what the next parse needs. */
export interface CommandProgressSample {
  readonly progress: CommandProgress | undefined;
  /** A generic match seen once; it becomes determinate when the next frame repeats it. */
  readonly candidate?: { readonly key: string; readonly value: number };
  readonly remembered?: RememberedProgress;
}

interface Recognizer {
  readonly id: string;
  readonly parse: (
    lines: ReadonlyArray<string>,
    remembered: RememberedProgress,
  ) => Determinate | undefined;
}

const MAX_LINE_CHARS = 160;
const SCAN_LINES = 40;
const MAX_REMEMBERED_ENTRIES = 500;
/** Agent templates are matched on the server every second, so they and their input stay small. */
const MAX_HINT_TEMPLATE_CHARS = 200;
const HINT_SCAN_LINES = 5;
const MAX_HINT_LINE_CHARS = 300;
const HINT_NUMBER = String.raw`\d[\d.,]*`;
const HINT_BYTES = String.raw`\d[\d.,]*\s?(?:[KMGTkmgt]i?B?|B)?`;

const BUILDKIT_STEP = /^#(\d+) \[(?:[\w.-]+ )?\s*(\d+)\/(\d+)\] (.+)$/u;
const BUILDKIT_LINE = /^#(\d+) /u;
const PYTEST_COLLECTED = /\bcollected (\d+) items?\b/u;
const PYTEST_PERCENT = /\[\s*(\d{1,3})%\]\s*$/u;
// Default output: "tests/test_a.py ..F.  [ 10%]"; -q prints the dots alone.
const PYTEST_DOTS = /^(?:\S+\s+)?([.FEsxX]+)\s+\[\s*\d{1,3}%\]\s*$/u;
const FFMPEG_DURATION = /Duration: (\d+:\d{2}:\d{2}(?:\.\d+)?)/u;

const OSC94 = /\u001b\]9;4;(\d)(?:;(\d{1,3}))?(?:\u0007|\u001b\\)/gu;

/**
 * Scans a raw chunk for the last OSC 9;4 report, which normalized output no longer carries.
 * `carry` is the previous chunk's end, so a report split across chunks is still found once.
 */
export function scanOsc94Progress(chunk: string, carry = ""): Osc94Progress | undefined {
  const text = carry + chunk;
  if (!text.includes("\u001b]9;4;")) return undefined;
  let last: Osc94Progress | undefined;
  for (const match of text.matchAll(OSC94)) {
    if (match.index + match[0].length <= carry.length) continue;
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

/** Reads `1,234.5`, and `8,00` or `1.234,56` as some locales print them. */
function parseLocaleNumber(text: string): number {
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/u.test(text)) {
    return Number(text.replaceAll(".", "").replace(",", "."));
  }
  if (/^\d+,\d{1,2}$/u.test(text)) return Number(text.replace(",", "."));
  return Number(text.replaceAll(",", ""));
}

function parseSize(text: string): number | undefined {
  const match = /^([\d.,]+)\s*([kmgt]?)(?:i?b)?$/iu.exec(text.trim());
  if (!match) return undefined;
  const value = parseLocaleNumber(match[1]!);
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

function dockerStep(current: string, total: string, phase: string): Determinate | undefined {
  return counter(Number(current), Number(total), {
    unit: "steps",
    phase: phase.trim().slice(0, MAX_LINE_CHARS),
  });
}

const docker: Recognizer = {
  id: "docker",
  parse: (lines, remembered) => {
    const id = BUILDKIT_LINE.exec(lines.at(-1) ?? "")?.[1];
    const running = id === undefined ? undefined : remembered.dockerSteps?.get(id);
    if (running) return running;
    const buildkit = lastMatch(lines, BUILDKIT_STEP);
    if (buildkit) return dockerStep(buildkit[2]!, buildkit[3]!, buildkit[4]!);
    const classic = lastMatch(lines, /^Step (\d+)\/(\d+) : (.+)$/u);
    return classic ? dockerStep(classic[1]!, classic[2]!, classic[3]!) : undefined;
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

function pytestLineFailures(line: string): number {
  if (/ (?:FAILED|ERROR)\b/u.test(line)) return 1;
  const dots = PYTEST_DOTS.exec(line);
  return dots ? [...dots[1]!.matchAll(/[FE]/gu)].length : 0;
}

const pytest: Recognizer = {
  id: "pytest",
  parse: (lines, remembered) => {
    const percent = lastMatch(lines, PYTEST_PERCENT);
    const total = remembered.pytestTotal;
    if (!percent || total === undefined) return undefined;
    let failed = 0;
    for (const count of remembered.pytestFailures?.values() ?? []) failed += count;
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
      : { fraction, current, total: Math.round(current / fraction), unit: "bytes" };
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
  parse: (lines, remembered) => {
    const time = lastMatch(lines, /\btime=(\d+:\d{2}:\d{2}(?:\.\d+)?)/u);
    const total = remembered.ffmpegSeconds;
    if (!time || total === undefined) return undefined;
    const current = Math.min(total, parseClock(time[1]!));
    return counter(current, total, { unit: "seconds" });
  },
};

function escapeTemplateText(text: string): string {
  // Any run of whitespace matches any run, since tools pad their columns.
  return text
    .split(/\s+/u)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&"))
    .join("\\s+");
}

/**
 * Compiles an agent's template; the error tells the agent what to change. Templates rather than
 * regexes, since an agent's regex runs on the server's event loop and can backtrack for minutes.
 */
export function compileCommandProgressHint(
  hint: OrchestrationV2CommandProgressHint,
): CompiledCommandProgressHint | { readonly error: string } {
  if (hint.template.length > MAX_HINT_TEMPLATE_CHARS) {
    return { error: `progressHint.template is over ${MAX_HINT_TEMPLATE_CHARS} characters.` };
  }
  const parts = hint.template.split(/(\{done\}|\{total\})/u);
  const done = parts.filter((part) => part === "{done}").length;
  const total = parts.filter((part) => part === "{total}").length;
  if (done !== 1 || total > 1) {
    return {
      error:
        "progressHint.template needs `{done}` once and `{total}` at most once, e.g. `processed {done} of {total}`.",
    };
  }
  if (total === 0 && hint.total === undefined) {
    return { error: "progressHint needs `total` when its template has no `{total}`." };
  }
  const number = hint.unit === "bytes" ? HINT_BYTES : HINT_NUMBER;
  const source = parts
    .map((part) =>
      part === "{done}"
        ? `(?<done>${number})`
        : part === "{total}"
          ? `(?<total>${number})`
          : escapeTemplateText(part),
    )
    .join("");
  return { regex: new RegExp(source, "u"), hint };
}

function hinted(
  lines: ReadonlyArray<string>,
  { regex, hint }: CompiledCommandProgressHint,
): Determinate | undefined {
  const unit = hint.unit ?? "items";
  const value = (text: string | undefined) =>
    text === undefined ? undefined : unit === "bytes" ? parseSize(text) : parseLocaleNumber(text);
  for (
    let index = lines.length - 1;
    index >= lines.length - HINT_SCAN_LINES && index >= 0;
    index -= 1
  ) {
    const groups = regex.exec(lines[index]!.slice(-MAX_HINT_LINE_CHARS))?.groups;
    if (groups === undefined) continue;
    const current = value(groups.done);
    const total = groups.total === undefined ? hint.total : value(groups.total);
    if (!Number.isFinite(current) || !Number.isFinite(total)) return undefined;
    return counter(current!, total!, {
      unit,
      ...(hint.noun === undefined ? {} : { noun: hint.noun }),
    });
  }
  return undefined;
}

function bounded<V>(map: Map<string, V>): Map<string, V> {
  while (map.size > MAX_REMEMBERED_ENTRIES) map.delete(map.keys().next().value!);
  return map;
}

function remember(
  lines: ReadonlyArray<string>,
  previous: RememberedProgress = {},
): RememberedProgress {
  const collected = lastMatch(lines, PYTEST_COLLECTED);
  const duration = lastMatch(lines, FFMPEG_DURATION);
  const dockerSteps = new Map(previous.dockerSteps);
  const pytestFailures = new Map(previous.pytestFailures);
  for (const raw of lines) {
    const line = raw.trim();
    const step = BUILDKIT_STEP.exec(line);
    const progress = step ? dockerStep(step[2]!, step[3]!, step[4]!) : undefined;
    if (step && progress) dockerSteps.set(step[1]!, progress);
    if (PYTEST_PERCENT.test(line)) {
      const failed = pytestLineFailures(line);
      if (failed > 0) pytestFailures.set(line, failed);
    }
  }
  const pytestTotal = collected ? Number(collected[1]) : previous.pytestTotal;
  const ffmpegSeconds = duration ? parseClock(duration[1]!) : previous.ffmpegSeconds;
  return {
    ...(pytestTotal === undefined ? {} : { pytestTotal }),
    ...(ffmpegSeconds === undefined ? {} : { ffmpegSeconds }),
    ...(dockerSteps.size > 0 ? { dockerSteps: bounded(dockerSteps) } : {}),
    ...(pytestFailures.size > 0 ? { pytestFailures: bounded(pytestFailures) } : {}),
  };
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
  const all = screenTail.split("\n");
  const remembered = remember(all, previous?.remembered);
  const lines = all.slice(-SCAN_LINES);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const last = lines.at(-1)?.trim();
  const lastLine = last ? last.slice(0, MAX_LINE_CHARS) : undefined;

  if (osc94 !== undefined && osc94.state !== 0) {
    const fraction = osc94.state === 3 ? undefined : clampFraction(osc94.percent / 100);
    return { progress: compact({ fraction, lastLine, recognizer: "osc94" }), remembered };
  }
  const fromHint = hint === undefined ? undefined : hinted(lines, hint);
  if (fromHint) {
    return { progress: compact({ ...fromHint, lastLine, recognizer: "hint" }), remembered };
  }
  for (const recognizer of RECOGNIZERS) {
    const found = recognizer.parse(lines, remembered);
    if (found) {
      return { progress: compact({ ...found, lastLine, recognizer: recognizer.id }), remembered };
    }
  }
  const generic = lastLine === undefined ? undefined : genericMatch(lastLine);
  if (generic) {
    const prior = previous?.candidate;
    const confirmed = prior?.key === generic.key && prior.value <= generic.value;
    const candidate = { key: generic.key, value: generic.value };
    return confirmed
      ? {
          progress: compact({ ...generic.progress, lastLine, recognizer: "generic" }),
          candidate,
          remembered,
        }
      : { progress: compact({ lastLine }), candidate, remembered };
  }
  return { progress: lastLine === undefined ? undefined : { lastLine }, remembered };
}
