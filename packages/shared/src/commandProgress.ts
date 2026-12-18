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
  readonly wgetBytes?: number;
  /** BuildKit steps by their `#N` id; a step's log lines carry only that id. */
  readonly dockerSteps?: ReadonlyMap<string, Determinate>;
  /** Finished pytest progress lines already counted, so each counts once. */
  readonly pytestCounted?: ReadonlySet<string>;
  readonly pytestFailed?: number;
}

/** One parse result plus what the next parse needs. */
export interface CommandProgressSample {
  readonly progress: CommandProgress | undefined;
  /** A generic match seen once; it becomes determinate when the next frame repeats it. */
  readonly candidate?: { readonly key: string; readonly value: number };
  readonly remembered?: RememberedProgress;
}

/** A recognizer's reading and the line it came from; the most recent line wins. */
interface Found {
  readonly progress: Determinate;
  readonly at: number;
}

interface Recognizer {
  readonly id: string;
  readonly parse: (
    lines: ReadonlyArray<string>,
    remembered: RememberedProgress,
  ) => Found | undefined;
}

const MAX_LINE_CHARS = 160;
const SCAN_LINES = 40;
/** Progress fits well inside this; longer lines only cost regex time. */
const MAX_SCAN_LINE_CHARS = 512;
const MAX_REMEMBERED_ENTRIES = 500;
/** Agent templates are matched on the server every second, so they and their input stay small. */
const MAX_HINT_TEMPLATE_CHARS = 200;
const HINT_SCAN_LINES = 5;
const MAX_HINT_LINE_CHARS = 300;
const HINT_NUMBER = String.raw`\d[\d.,]*`;
const HINT_BYTES = String.raw`\d[\d.,]*\s?(?:[KMGTkmgt]i?B?|B)?`;

const BUILDKIT_STEP = /^#(\d+) \[(?:[\w.-]+ )?\s*(\d+)\/(\d+)\] (.+)$/u;
const BUILDKIT_LINE = /^#(\d+) /u;
const PYTEST_COLLECTED =
  /\bcollected (\d+) items?(?: \/ (\d+) deselected)?(?: \/ (\d+) selected)?/u;
const PYTEST_PERCENT = /\[\s*(\d{1,3})%\]\s*$/u;
// Default output: "tests/test_a.py ..F.  [ 10%]"; -q prints the dots alone.
const PYTEST_DOTS = /^(?:\S+\s+)?([.FEsxX]+)\s+\[\s*\d{1,3}%\]\s*$/u;
const FFMPEG_DURATION = /Duration: (\d+:\d{2}:\d{2}(?:\.\d+)?)/u;
const WGET_LENGTH = /^Length: (\d+) /u;

// The percent may be empty (`9;4;0;`), which some tools send to clear.
const OSC94 = /\u001b\]9;4;(\d)(?:;(\d{0,3}))?(?:\u0007|\u001b\\)/gu;

/**
 * Scans a raw chunk for the last OSC 9;4 report, which normalized output no longer carries.
 * `carry` is the previous chunk's end, so a report split across chunks is still found once.
 */
export function scanOsc94Progress(chunk: string, carry = ""): Osc94Progress | undefined {
  if (!chunk.includes("\u001b") && !carry.includes("\u001b")) return undefined;
  const text = carry + chunk;
  if (!text.includes("\u001b]9;4;")) return undefined;
  let last: Osc94Progress | undefined;
  for (const match of text.matchAll(OSC94)) {
    if (match.index + match[0].length <= carry.length) continue;
    last = { state: Number(match[1]), percent: Math.min(100, Number(match[2] ?? 0)) };
  }
  return last;
}

const SIZE_UNITS: Record<string, number> = { "": 0, b: 0, k: 1, m: 2, g: 3, t: 4 };

/** Reads `1,234.5`, and `8,00` or `1.234,56` as some locales print them. */
function parseLocaleNumber(text: string): number {
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/u.test(text)) {
    return Number(text.replaceAll(".", "").replace(",", "."));
  }
  if (/^\d+,\d{1,2}$/u.test(text)) return Number(text.replace(",", "."));
  return Number(text.replaceAll(",", ""));
}

/** tqdm scales by 1000 unless told otherwise; curl, wget and an `i` in the unit scale by 1024. */
function parseSize(text: string, base: 1000 | 1024 = 1024): number | undefined {
  const match = /^([\d.,]+)\s*([kmgt]?)(i?)b?$/iu.exec(text.trim());
  if (!match) return undefined;
  const value = parseLocaleNumber(match[1]!);
  const power = SIZE_UNITS[match[2]!.toLowerCase()];
  const scale = match[3] === "" ? base : 1024;
  return Number.isFinite(value) && power !== undefined ? value * scale ** power : undefined;
}

function parseClock(text: string): number {
  return text.split(":").reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function lastMatch(lines: ReadonlyArray<string>, pattern: RegExp): RegExpExecArray | undefined {
  return lastMatchAt(lines, pattern)?.[0];
}

function lastMatchAt(
  lines: ReadonlyArray<string>,
  pattern: RegExp,
): readonly [RegExpExecArray, number] | undefined {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = pattern.exec(lines[index]!);
    if (match) return [match, index];
  }
  return undefined;
}

function found(progress: Determinate | undefined, at: number): Found | undefined {
  return progress === undefined ? undefined : { progress, at };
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
    const last = lines.length - 1;
    const id = BUILDKIT_LINE.exec(lines[last] ?? "")?.[1];
    const running = id === undefined ? undefined : remembered.dockerSteps?.get(id);
    if (running) return { progress: running, at: last };
    const buildkit = lastMatchAt(lines, BUILDKIT_STEP);
    if (buildkit) {
      const [match, at] = buildkit;
      return found(dockerStep(match[2]!, match[3]!, match[4]!), at);
    }
    const classic = lastMatchAt(lines, /^Step (\d+)\/(\d+) : (.+)$/u);
    return classic
      ? found(dockerStep(classic[0][1]!, classic[0][2]!, classic[0][3]!), classic[1])
      : undefined;
  },
};

const TEST_COUNT = String.raw`\d+ (?:failed|passed|skipped|todo)`;

const testSummary: Recognizer = {
  id: "tests",
  parse: (lines) => {
    // vitest: "Tests  3 failed | 1281 passed (2031)"; jest: "Tests: 3 failed, 1281 passed, 2031 total".
    const vitest = lastMatchAt(
      lines,
      new RegExp(String.raw`^\s*Tests\s+(${TEST_COUNT}(?: \| ${TEST_COUNT})*) \((\d+)\)\s*$`, "u"),
    );
    const jest = vitest
      ? undefined
      : lastMatchAt(
          lines,
          new RegExp(String.raw`^\s*Tests:\s+((?:${TEST_COUNT}, )+)(\d+) total\s*$`, "u"),
        );
    const hit = vitest ?? jest;
    if (!hit) return undefined;
    const [match, at] = hit;
    let done = 0;
    let failed = 0;
    for (const part of match[1]!.matchAll(/(\d+) (failed|passed|skipped|todo)/gu)) {
      done += Number(part[1]);
      if (part[2] === "failed") failed += Number(part[1]);
    }
    return found(
      counter(done, Number(match[2]), {
        unit: "items",
        noun: "tests",
        ...(failed > 0 ? { counts: { failed } } : {}),
      }),
      at,
    );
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
    const hit = lastMatchAt(lines, PYTEST_PERCENT);
    const total = remembered.pytestTotal;
    if (!hit || total === undefined) return undefined;
    const failed = remembered.pytestFailed ?? 0;
    const fraction = clampFraction(Number(hit[0][1]) / 100);
    return {
      progress: {
        fraction,
        current: Math.round(fraction * total),
        total,
        unit: "items",
        noun: "tests",
        ...(failed > 0 ? { counts: { failed } } : {}),
      },
      at: hit[1],
    };
  },
};

const tqdm: Recognizer = {
  id: "tqdm",
  parse: (lines) => {
    const hit = lastMatchAt(
      lines,
      /(\d{1,3})%\|[^|]*\|\s*([\d.]+[kMGT]?)\/([\d.]+[kMGT]?)\s*\[[^\]]*?(B\/s)?\]/u,
    );
    if (!hit) {
      // Without a total, tqdm prints only the count so far: "181it [00:29, 6.50it/s]".
      const open = lastMatchAt(
        lines,
        /(\d[\d.]*[kMGT]?)(it|B) \[[\d:]+, *[\d.]+[kMGT]?(?:it|B)\/s\]/u,
      );
      if (!open) return undefined;
      const [match, at] = open;
      const bytes = match[2] === "B";
      const current = bytes ? parseSize(`${match[1]}B`, 1000) : Number(match[1]);
      return current === undefined || !Number.isFinite(current)
        ? undefined
        : { progress: { current, unit: bytes ? "bytes" : "items" }, at };
    }
    const [match, at] = hit;
    const bytes = match[4] !== undefined;
    const current = bytes ? parseSize(match[2]!, 1000) : Number(match[2]);
    const total = bytes ? parseSize(match[3]!, 1000) : Number(match[3]);
    const fraction = clampFraction(Number(match[1]) / 100);
    return {
      progress:
        current !== undefined && total !== undefined && Number.isFinite(current + total)
          ? { fraction, current, total, unit: bytes ? "bytes" : "items" }
          : { fraction },
      at,
    };
  },
};

const curl: Recognizer = {
  id: "curl",
  parse: (lines) => {
    // "% Total, Total, % Received, Received, % Xferd, Xferd, ...": an upload counts in Xferd.
    const meter = lastMatchAt(
      lines,
      /^\s*(\d{1,3})\s+([\d.]+[kMGT]?)\s+\d{1,3}\s+([\d.]+[kMGT]?)\s+\d{1,3}\s+([\d.]+[kMGT]?)\s+[\d.]+[kMGT]?\s+[\d.]+[kMGT]?\s+[\d:-]+\s+[\d:-]+\s+[\d:-]+\s+[\d.]+[kMGT]?\s*$/u,
    );
    if (meter) {
      const [match, at] = meter;
      const total = parseSize(match[2]!);
      const received = parseSize(match[3]!);
      const sent = parseSize(match[4]!);
      const fraction = clampFraction(Number(match[1]) / 100);
      if (received === undefined || sent === undefined) return { progress: { fraction }, at };
      const current = Math.max(received, sent);
      // A server that sends no length leaves Total at 0: only the bytes so far are known.
      return {
        progress: total ? { fraction, current, total, unit: "bytes" } : { current, unit: "bytes" },
        at,
      };
    }
    // curl -#: "################                         38.2%"
    const bar = lastMatchAt(lines, /^#+\s*(\d{1,3}(?:\.\d)?)%\s*$/u);
    return bar
      ? { progress: { fraction: clampFraction(Number(bar[0][1]) / 100) }, at: bar[1] }
      : undefined;
  },
};

const wget: Recognizer = {
  id: "wget",
  parse: (lines, remembered) => {
    // "model.gguf   38%[=====>       ]   6.10G  92.0MB/s    eta 2m 3s"
    const hit = lastMatchAt(lines, /\s(\d{1,3})%\[[=> ]*\]\s+([\d.,]+[KMGT]?)\s/u);
    if (!hit) {
      // "Length: unspecified" draws a bouncing "<=>" and only the bytes so far.
      const open = lastMatchAt(lines, /\[\s*<=>\s*\]\s+([\d.,]+[KMGT]?)\s/u);
      const current = open ? parseSize(open[0][1]!) : undefined;
      return open && current !== undefined
        ? { progress: { current, unit: "bytes" }, at: open[1] }
        : undefined;
    }
    const [match, at] = hit;
    const fraction = clampFraction(Number(match[1]) / 100);
    const current = parseSize(match[2]!);
    // The bar's whole percent only approximates the total; the "Length:" header has it exactly.
    const exact = remembered.wgetBytes;
    if (current !== undefined && exact !== undefined && current <= exact) {
      return { progress: { fraction: current / exact, current, total: exact, unit: "bytes" }, at };
    }
    return {
      progress:
        current === undefined || fraction === 0
          ? { fraction }
          : { fraction, current, total: Math.round(current / fraction), unit: "bytes" },
      at,
    };
  },
};

const rsync: Recognizer = {
  id: "rsync",
  parse: (lines) => {
    // "  6,144,000,000  38%   92.00MB/s    0:02:57"; rsync 3.5 writes "6,144,000,000B".
    const hit = lastMatchAt(
      lines,
      /^\s*([\d,.]+[kKMGT]?B?)\s+(\d{1,3})%\s+[\d.]+[kKMGT]?B\/s\s+\d+:\d{2}:\d{2}/u,
    );
    if (!hit) return undefined;
    const [match, at] = hit;
    const fraction = clampFraction(Number(match[2]) / 100);
    const current = parseSize(match[1]!);
    return {
      progress:
        fraction === 0 || current === undefined
          ? { fraction }
          : { fraction, current, total: Math.round(current / fraction), unit: "bytes" },
      at,
    };
  },
};

const ffmpeg: Recognizer = {
  id: "ffmpeg",
  parse: (lines, remembered) => {
    const hit = lastMatchAt(lines, /\btime=(\d+:\d{2}:\d{2}(?:\.\d+)?)/u);
    const total = remembered.ffmpegSeconds;
    if (!hit || total === undefined) return undefined;
    const current = Math.min(total, parseClock(hit[0][1]!));
    return found(counter(current, total, { unit: "seconds" }), hit[1]);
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
  const template = hint.template.trim();
  if (template.length > MAX_HINT_TEMPLATE_CHARS) {
    return { error: `progressHint.template is over ${MAX_HINT_TEMPLATE_CHARS} characters.` };
  }
  const parts = template.split(/(\{done\}|\{total\})/u);
  const done = parts.filter((part) => part === "{done}").length;
  const total = parts.filter((part) => part === "{total}").length;
  if (done !== 1 || total > 1) {
    return {
      error:
        "progressHint.template needs `{done}` once and `{total}` at most once, e.g. `processed {done} of {total}`.",
    };
  }
  // Two numbers with nothing between them leave every split point open, which backtracks.
  const isPlaceholder = (part: string) => part === "{done}" || part === "{total}";
  const first = parts.findIndex(isPlaceholder);
  const second = parts.findIndex((part, index) => index > first && isPlaceholder(part));
  if (second !== -1 && !/[^\s\d.,]/u.test(parts.slice(first + 1, second).join(""))) {
    return {
      error:
        "progressHint.template needs text between `{done}` and `{total}`, e.g. `{done}/{total}`.",
    };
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
    if (!Number.isFinite(current)) return undefined;
    const rest = { unit, ...(hint.noun === undefined ? {} : { noun: hint.noun }) };
    // With no total anywhere, the count so far still shows the command is alive.
    if (total === undefined) return { current: current!, ...rest };
    return Number.isFinite(total) ? counter(current!, total, rest) : undefined;
  }
  return undefined;
}

function bounded<C extends Map<string, unknown> | Set<string>>(collection: C): C {
  while (collection.size > MAX_REMEMBERED_ENTRIES) {
    collection.delete(collection.keys().next().value!);
  }
  return collection;
}

function remember(
  lines: ReadonlyArray<string>,
  previous: RememberedProgress = {},
): RememberedProgress {
  const collected = lastMatch(lines, PYTEST_COLLECTED);
  const duration = lastMatch(lines, FFMPEG_DURATION);
  const length = lastMatch(lines, WGET_LENGTH);
  const dockerSteps = new Map(previous.dockerSteps);
  // Evicting an old line keeps its failures in the total; only the newest lines are seen again.
  let pytestCounted = new Set(previous.pytestCounted);
  let pytestFailed = previous.pytestFailed ?? 0;
  for (const raw of lines) {
    const line = raw.trim();
    const step = BUILDKIT_STEP.exec(line);
    const progress = step ? dockerStep(step[2]!, step[3]!, step[4]!) : undefined;
    if (step && progress) dockerSteps.set(step[1]!, progress);
    // Everything after a `collected` line in view is in view too, so recounting from it is exact.
    if (PYTEST_COLLECTED.test(line)) {
      pytestCounted = new Set();
      pytestFailed = 0;
      continue;
    }
    if (!PYTEST_PERCENT.test(line) || pytestCounted.has(line)) continue;
    const failed = pytestLineFailures(line);
    if (failed > 0) {
      pytestCounted.add(line);
      pytestFailed += failed;
    }
  }
  const pytestTotal = collected
    ? Number(collected[3] ?? Number(collected[1]) - Number(collected[2] ?? 0))
    : previous.pytestTotal;
  const ffmpegSeconds = duration ? parseClock(duration[1]!) : previous.ffmpegSeconds;
  const wgetBytes = length ? Number(length[1]) : previous.wgetBytes;
  return {
    ...(pytestTotal === undefined ? {} : { pytestTotal }),
    ...(ffmpegSeconds === undefined ? {} : { ffmpegSeconds }),
    ...(wgetBytes === undefined ? {} : { wgetBytes }),
    ...(dockerSteps.size > 0 ? { dockerSteps: bounded(dockerSteps) } : {}),
    ...(pytestCounted.size > 0 ? { pytestCounted: bounded(pytestCounted), pytestFailed } : {}),
  };
}

/** Specific formats are trusted on the first frame; on the same line, the earlier one wins. */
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
  const count = pair ? counter(Number(pair[1]), Number(pair[2]), { unit: "items" }) : undefined;
  if (pair && count) return { key: `count:${pair[2]}`, value: Number(pair[1]), progress: count };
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
  const all = screenTail
    .split("\n")
    .map((line) => (line.length > MAX_SCAN_LINE_CHARS ? line.slice(-MAX_SCAN_LINE_CHARS) : line));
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
  let latest: (Found & { readonly id: string }) | undefined;
  for (const recognizer of RECOGNIZERS) {
    const reading = recognizer.parse(lines, remembered);
    if (reading && (latest === undefined || reading.at > latest.at)) {
      latest = { ...reading, id: recognizer.id };
    }
  }
  const generic = lastLine === undefined ? undefined : genericMatch(lastLine);
  // A count on the last line is newer than any recognizer reading above it.
  if (latest && (generic === undefined || latest.at === lines.length - 1)) {
    return {
      progress: compact({ ...latest.progress, lastLine, recognizer: latest.id }),
      remembered,
    };
  }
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
