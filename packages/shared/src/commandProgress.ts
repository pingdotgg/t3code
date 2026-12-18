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
  /** null when ffmpeg's inputs have different lengths, so its output's length is unknown. */
  readonly ffmpegSeconds?: number | null;
  readonly wgetBytes?: number;
  /** BuildKit steps by their `#N` id; a step's log lines carry only that id. */
  readonly dockerSteps?: ReadonlyMap<string, Determinate>;
  /** Hashes of the finished pytest progress lines already counted, so each counts once. */
  readonly pytestCounted?: ReadonlySet<number>;
  readonly pytestFailed?: number;
  /** pnpm's `Packages: +N`, the total its `added` counter climbs to. */
  readonly pnpmPackages?: number;
  /** Terraform's plan total, and the resources applied so far, counted once by line hash. */
  readonly terraformPlanned?: number;
  readonly terraformCounted?: ReadonlySet<number>;
  readonly terraformDone?: number;
  /** Image layers by id, and whether each finished pulling or pushing. */
  readonly dockerLayers?: ReadonlyMap<string, boolean>;
}

/** One parse result plus what the next parse needs. */
export interface CommandProgressSample {
  readonly progress: CommandProgress | undefined;
  /**
   * A generic match; it becomes determinate once a later screen repeats it. `seen` hashes the
   * screen it came from, so reparsing the same output confirms nothing.
   */
  readonly candidate?: {
    readonly key: string;
    readonly value: number;
    readonly seen: number;
    readonly confirmed: boolean;
  };
  /** The hint's last reading, kept while that hint stays active and its line scrolls away. */
  readonly hinted?: { readonly hint: CompiledCommandProgressHint; readonly reading: Determinate };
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
/** Above the lines of a full output tail, so a counted line still in view is never counted twice. */
const MAX_COUNTED_LINES = 8192;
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
// pytest ends each line with its percent; pytest-xdist starts with it: "[gw0] [ 45%] PASSED …".
const PYTEST_PERCENT = /\[\s*(\d{1,3})%\]\s*$|^\[gw\d+\] \[\s*(\d{1,3})%\]/u;
const XDIST_HEADER = /^\d+ workers \[(\d+) items?\]/u;
/** Any finished pytest result line, in percent or xdist's count style, whose failures count. */
const PYTEST_RESULT = /\[\s*\d{1,3}%\]\s*$|^\[gw\d+\] \[\s*(?:\d{1,3}%|\d+\/\d+)\]/u;
// Default output: "tests/test_a.py ..F.  [ 10%]"; -q prints the dots alone.
const PYTEST_DOTS = /^(?:\S+\s+)?([.FEsxX]+)\s+\[\s*\d{1,3}%\]\s*$/u;
const FFMPEG_DURATION = /Duration: (\d+:\d{2}:\d{2}(?:\.\d+)?)/u;
const WGET_LENGTH = /^Length: (\d+) /u;
const PNPM_PACKAGES = /^Packages: \+(\d+)/u;
const TERRAFORM_PLAN = /^Plan: (\d+) to add, (\d+) to change, (\d+) to destroy\./u;
const TERRAFORM_DONE = /: (?:Creation|Modifications|Destruction) complete after /u;
const TERRAFORM_ACTIVITY =
  /: (?:Creating|Modifying|Destroying|Still (?:creating|modifying|destroying))\.\.\.|: (?:Creation|Modifications|Destruction) complete after /u;
const DOCKER_LAYER =
  /^([0-9a-f]{12}): (Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists|Preparing|Pushing|Pushed|Layer already exists)/u;
const DOCKER_PULL_START = /^[\w.-]+: Pulling from \S+$/u;
const DOCKER_LAYER_DONE = new Set([
  "Pull complete",
  "Already exists",
  "Pushed",
  "Layer already exists",
]);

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

/** With `after`, only lines past that match count, so a tool's other format wins only if newer. */
function lastMatchAt(
  lines: ReadonlyArray<string>,
  pattern: RegExp,
  after?: readonly [RegExpExecArray, number],
): readonly [RegExpExecArray, number] | undefined {
  for (let index = lines.length - 1; index > (after?.[1] ?? -1); index -= 1) {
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
    const jest = lastMatchAt(
      lines,
      new RegExp(String.raw`^\s*Tests:\s+((?:${TEST_COUNT}, )+)(\d+) total\s*$`, "u"),
    );
    const hit = vitest && (!jest || vitest[1] >= jest[1]) ? vitest : jest;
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
    const failed = remembered.pytestFailed ?? 0;
    const counts = failed > 0 ? { counts: { failed } } : {};
    // A new session's header ends the previous run, whose last percent must not carry over.
    const from =
      Math.max(
        lastMatchAt(lines, PYTEST_COLLECTED)?.[1] ?? -1,
        lastMatchAt(lines, XDIST_HEADER)?.[1] ?? -1,
      ) + 1;
    const session = lines.slice(from);
    // `-o console_output_style=count` under xdist: "[gw2] [ 90/200] PASSED …".
    const counted = lastMatchAt(session, /^\[gw\d+\] \[\s*(\d+)\/(\d+)\]/u);
    const hit = lastMatchAt(session, PYTEST_PERCENT);
    if (counted && (!hit || counted[1] >= hit[1])) {
      const [match, at] = counted;
      return found(
        counter(Number(match[1]), Number(match[2]), { unit: "items", noun: "tests", ...counts }),
        from + at,
      );
    }
    const total = remembered.pytestTotal;
    if (!hit || total === undefined) return undefined;
    const fraction = clampFraction(Number(hit[0][1] ?? hit[0][2]) / 100);
    return {
      progress: {
        fraction,
        current: Math.round(fraction * total),
        total,
        unit: "items",
        noun: "tests",
        ...counts,
      },
      at: from + hit[1],
    };
  },
};

const tqdm: Recognizer = {
  id: "tqdm",
  parse: (lines) => {
    const hit = lastMatchAt(
      lines,
      /(\d{1,3})%\|[^|]*\|\s*([\d.]+[kMGT]?)\/([\d.]+[kMGT]?)\s*\[[^\]]*?(B\/s|s\/B)?\]/u,
    );
    // Without a total, tqdm prints only the count so far: "181it [00:29, 6.50it/s]".
    // Slow runs print an inverse rate ("10.00s/it"), and the first frame "?it/s".
    const open = lastMatchAt(
      lines,
      /(?<![\d.])(\d[\d.]*[kMGT]?)(it|B) \[[\d:]+, *(?:(?:[\d.]+[kMGT]?|\?)(?:it|B)\/s|[\d.]+s\/(?:it|B))\]/u,
      hit,
    );
    if (open) {
      const [match, at] = open;
      const bytes = match[2] === "B";
      // tqdm's unit_scale suffixes counts too ("1.20kit"), by 1000.
      const current = parseSize(bytes ? `${match[1]}B` : match[1]!, 1000);
      return current === undefined || !Number.isFinite(current)
        ? undefined
        : { progress: { current, unit: bytes ? "bytes" : "items" }, at };
    }
    if (!hit) return undefined;
    const [match, at] = hit;
    const bytes = match[4] !== undefined;
    const current = parseSize(match[2]!, 1000);
    const total = parseSize(match[3]!, 1000);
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
    // curl -#: "################                         38.2%"
    const bar = lastMatchAt(lines, /^#+\s*(\d{1,3}(?:\.\d)?)%\s*$/u, meter);
    if (bar) return { progress: { fraction: clampFraction(Number(bar[0][1]) / 100) }, at: bar[1] };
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
    return undefined;
  },
};

const wget: Recognizer = {
  id: "wget",
  parse: (lines, remembered) => {
    // "model.gguf   38%[=====>       ]   6.10G  92.0MB/s    eta 2m 3s"
    const hit = lastMatchAt(lines, /\s(\d{1,3})%\[[=> ]*\]\s+([\d.,]+[KMGT]?)\s/u);
    // "Length: unspecified" draws a bouncing "<=>" and only the bytes so far.
    const open = lastMatchAt(lines, /\[\s*<=>\s*\]\s+([\d.,]+[KMGT]?)\s/u, hit);
    if (open || !hit) {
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
    if (total === null) return found({ current: parseClock(hit[0][1]!), unit: "seconds" }, hit[1]);
    const current = Math.min(total, parseClock(hit[0][1]!));
    return found(counter(current, total, { unit: "seconds" }), hit[1]);
  },
};

// The formats below follow each tool's own source; see the tool's comment for what it prints.

/** git with `--progress`: "Receiving objects:  42% (420/1000), 12.34 MiB | 2.50 MiB/s". */
const git: Recognizer = {
  id: "git",
  parse: (lines) => {
    const hit = lastMatchAt(
      lines,
      /^(?:remote: )?((?:Counting|Compressing|Receiving|Resolving|Updating|Writing) (objects|deltas|files)):\s+\d{1,3}% \((\d+)\/(\d+)\)/u,
    );
    if (!hit) return undefined;
    const [match, at] = hit;
    return found(
      counter(Number(match[3]), Number(match[4]), {
        unit: "items",
        noun: match[2]!,
        phase: match[1]!,
      }),
      at,
    );
  },
};

/** cargo with `CARGO_TERM_PROGRESS_WHEN=always`: "Building [===>   ] 35/222: serde, syn". */
const cargo: Recognizer = {
  id: "cargo",
  parse: (lines) => {
    const hit = lastMatchAt(lines, /^\s*Building \[[=> ]*\] (\d+)\/(\d+)/u);
    return hit
      ? found(counter(Number(hit[0][1]), Number(hit[0][2]), { unit: "items" }), hit[1])
      : undefined;
  },
};

/** pip: `--progress-bar raw` prints "Progress 512 of 1000000" (0 = unknown); Rich draws a bar. */
const pip: Recognizer = {
  id: "pip",
  parse: (lines) => {
    const bar = lastMatchAt(lines, /(?<!━)━+\s+([\d.]+)\/([\d.]+) (kB|MB|GB)\b/u);
    const raw = lastMatchAt(lines, /^Progress (\d+) of (\d+)$/u, bar);
    if (raw) {
      const [match, at] = raw;
      const current = Number(match[1]);
      const total = Number(match[2]);
      return {
        progress: (total > 0 ? counter(current, total, { unit: "bytes" }) : undefined) ?? {
          current,
          unit: "bytes",
        },
        at,
      };
    }
    if (!bar) return undefined;
    const [match, at] = bar;
    const current = parseSize(`${match[1]}${match[3]}`, 1000);
    const total = parseSize(`${match[2]}${match[3]}`, 1000);
    return current === undefined || total === undefined
      ? undefined
      : found(counter(current, total, { unit: "bytes" }), at);
  },
};

const BRACKET_COUNT = /^\[(\d+)\/(\d+)\] (.+)$/u;

/** Playwright's line reporter: "[9/20] [chromium] › tests/a.spec.ts:12:3 › opens page". */
const playwright: Recognizer = {
  id: "playwright",
  parse: (lines) => {
    const hit = lastMatchAt(lines, BRACKET_COUNT);
    if (!hit || !hit[0][3]!.includes(" › ")) return undefined;
    const [match, at] = hit;
    return found(counter(Number(match[1]), Number(match[2]), { unit: "items", noun: "tests" }), at);
  },
};

/** Ninja, and CMake through it: "[123/456] Building CXX object main.cpp.o". */
// Any log line can start with "[1/2]", so only Ninja's own build verbs are trusted at once.
const NINJA_STEP =
  /^\[(\d+)\/(\d+)\] ((?:Building|Linking|Generating|Compiling|Running|Copying|Creating|Scanning|Installing) .+)$/u;

const ninja: Recognizer = {
  id: "ninja",
  parse: (lines) => {
    const hit = lastMatchAt(lines, NINJA_STEP);
    if (!hit) return undefined;
    const [match, at] = hit;
    return found(
      counter(Number(match[1]), Number(match[2]), {
        unit: "steps",
        phase: match[3]!.trim().slice(0, MAX_LINE_CHARS),
      }),
      at,
    );
  },
};

/** CMake's Makefiles: "[ 42%] Building CXX object CMakeFiles/app.dir/main.cpp.o". */
const cmake: Recognizer = {
  id: "cmake",
  parse: (lines) => {
    const hit = lastMatchAt(lines, /^\[\s*(\d{1,3})%\] \S/u);
    return hit
      ? { progress: { fraction: clampFraction(Number(hit[0][1]) / 100) }, at: hit[1] }
      : undefined;
  },
};

/** Gradle with `--console=rich`: "<========-----> 63% EXECUTING [12s]". */
const gradle: Recognizer = {
  id: "gradle",
  parse: (lines) => {
    const hit = lastMatchAt(lines, /<[=\- ]{5,}> (\d{1,3})% ([A-Z]+)/u);
    return hit
      ? { progress: { fraction: clampFraction(Number(hit[0][1]) / 100) }, at: hit[1] }
      : undefined;
  },
};

/** kubectl rollout status: "… 3 out of 5 new replicas have been updated…", "3 of 5 updated replicas are available…". */
const kubectl: Recognizer = {
  id: "kubectl",
  parse: (lines) => {
    const hit = lastMatchAt(
      lines,
      /\b(\d+) (?:out of|of) (\d+) (?:new replicas have been updated|updated replicas are available)/u,
    );
    return hit
      ? found(
          counter(Number(hit[0][1]), Number(hit[0][2]), { unit: "items", noun: "replicas" }),
          hit[1],
        )
      : undefined;
  },
};

/** aws s3 cp/sync: "Completed 5.0 MiB/~10.0 MiB (2.5 MiB/s) with 1 file(s) remaining". */
const aws: Recognizer = {
  id: "aws",
  parse: (lines) => {
    const files = lastMatchAt(lines, /Completed (\d+) file\(s\) with ~?(\d+) file\(s\) remaining/u);
    const bytes = lastMatchAt(
      lines,
      /Completed ([\d.]+ [KMGTP]?i?B)\/~?([\d.]+ [KMGTP]?i?B) \(/u,
      files,
    );
    if (bytes) {
      const [match, at] = bytes;
      const current = parseSize(match[1]!);
      const total = parseSize(match[2]!);
      return current === undefined || total === undefined
        ? undefined
        : found(counter(current, total, { unit: "bytes" }), at);
    }
    if (!files) return undefined;
    const done = Number(files[0][1]);
    return found(
      counter(done, done + Number(files[0][2]), { unit: "items", noun: "files" }),
      files[1],
    );
  },
};

/** HandBrakeCLI: "Encoding: task 1 of 2, 45.67 % (120.30 fps, avg 115.20 fps, ETA 00h02m15s)". */
const handbrake: Recognizer = {
  id: "handbrake",
  parse: (lines) => {
    const hit = lastMatchAt(lines, /Encoding: task \d+ of \d+, ([\d.]+) %/u);
    return hit
      ? { progress: { fraction: clampFraction(Number(hit[0][1]) / 100) }, at: hit[1] }
      : undefined;
  },
};

/** rclone with `--stats`: "Transferred:   5 MiB / 10 MiB, 50%, 1 MiB/s, ETA 5s". */
const rclone: Recognizer = {
  id: "rclone",
  parse: (lines) => {
    const hit = lastMatchAt(
      lines,
      /Transferred:\s+([\d.]+ [KMGTP]?i?B) \/ ([\d.]+ [KMGTP]?i?B), \d{1,3}%/u,
    );
    if (!hit) return undefined;
    const current = parseSize(hit[0][1]!);
    const total = parseSize(hit[0][2]!);
    return current === undefined || total === undefined
      ? undefined
      : found(counter(current, total, { unit: "bytes" }), hit[1]);
  },
};

/** restic backup: "[0:12] 45.00%  45 files 45.000 MiB, total 100 files 100.000 MiB, …". */
const restic: Recognizer = {
  id: "restic",
  parse: (lines) => {
    const full = lastMatchAt(
      lines,
      /^\[[\d:]+\] [\d.]+%\s+\d+ files ([\d.]+ [KMGTP]?i?B), total \d+ files ([\d.]+ [KMGTP]?i?B)/u,
    );
    // Before it has scanned the total: "[0:03] 12 files, 3.000 MiB, 0 errors".
    const open = lastMatchAt(
      lines,
      /^\[[\d:]+\] \d+ files, ([\d.]+ [KMGTP]?i?B), \d+ errors/u,
      full,
    );
    if (open || !full) {
      const current = open ? parseSize(open[0][1]!) : undefined;
      return open && current !== undefined
        ? { progress: { current, unit: "bytes" }, at: open[1] }
        : undefined;
    }
    const current = parseSize(full[0][1]!);
    const total = parseSize(full[0][2]!);
    return current === undefined || total === undefined
      ? undefined
      : found(counter(current, total, { unit: "bytes" }), full[1]);
  },
};

/** yt-dlp: "[download]  45.6% of ~  10.00MiB at    1.00MiB/s ETA 00:05". */
const ytdlp: Recognizer = {
  id: "yt-dlp",
  parse: (lines) => {
    const hit = lastMatchAt(lines, /^\[download\]\s+([\d.]+)% of\s+~?\s*([\d.]+[KMGTP]?i?B)/u);
    if (!hit) return undefined;
    const fraction = clampFraction(Number(hit[0][1]) / 100);
    const total = parseSize(hit[0][2]!);
    return {
      progress:
        total === undefined
          ? { fraction }
          : { fraction, current: Math.round(fraction * total), total, unit: "bytes" },
      at: hit[1],
    };
  },
};

/** ollama pull: "pulling 8934d96d3f08:  45% ▕████████          ▏ 2.0 GB/4.5 GB   25 MB/s". */
const ollama: Recognizer = {
  id: "ollama",
  parse: (lines) => {
    const hit = lastMatchAt(
      lines,
      /^pulling \w+:\s+\d{1,3}% ▕[^▏]{0,200}▏ ([\d.]+ [KMGT]?B)\/([\d.]+ [KMGT]?B)/u,
    );
    if (!hit) return undefined;
    const current = parseSize(hit[0][1]!, 1000);
    const total = parseSize(hit[0][2]!, 1000);
    return current === undefined || total === undefined
      ? undefined
      : found(counter(current, total, { unit: "bytes" }), hit[1]);
  },
};

/** pnpm: "Progress: resolved 456, reused 300, downloaded 100, added 350" after "Packages: +423". */
const pnpm: Recognizer = {
  id: "pnpm",
  parse: (lines, remembered) => {
    const hit = lastMatchAt(
      lines,
      /^Progress: resolved \d+, reused \d+, downloaded \d+, added (\d+)/u,
    );
    if (!hit) return undefined;
    const added = Number(hit[0][1]);
    const total = remembered.pnpmPackages;
    const rest = { unit: "items", noun: "packages" } as const;
    return {
      progress: (total === undefined ? undefined : counter(added, total, rest)) ?? {
        current: added,
        ...rest,
      },
      at: hit[1],
    };
  },
};

/** Terraform/OpenTofu apply: resources completed against the plan's "Plan: 3 to add, …". */
const terraform: Recognizer = {
  id: "terraform",
  parse: (lines, remembered) => {
    const planned = remembered.terraformPlanned;
    const hit = lastMatchAt(lines, TERRAFORM_ACTIVITY);
    if (!hit || !planned) return undefined;
    return found(
      counter(remembered.terraformDone ?? 0, planned, {
        unit: "items",
        noun: "resources",
      }),
      hit[1],
    );
  },
};

/** GNU dd `status=progress`: "104857600 bytes (105 MB, 100 MiB) copied, 2 s, 52.4 MB/s". */
const dd: Recognizer = {
  id: "dd",
  parse: (lines) => {
    const hit = lastMatchAt(lines, /^(\d+) bytes \([^)]*\) copied, [\d.]+ s, /u);
    return hit
      ? { progress: { current: Number(hit[0][1]), unit: "bytes" }, at: hit[1] }
      : undefined;
  },
};

/** docker pull/push without a TTY: one status line per layer, such as "a3ed95caeb02: Pull complete". */
const dockerLayers: Recognizer = {
  id: "docker",
  parse: (lines, remembered) => {
    const hit = lastMatchAt(lines, DOCKER_LAYER);
    const layers = remembered.dockerLayers;
    if (!hit || layers === undefined) return undefined;
    let done = 0;
    for (const finished of layers.values()) if (finished) done += 1;
    return found(counter(done, layers.size, { unit: "items", noun: "layers" }), hit[1]);
  },
};

/** apt: `-o APT::Status-Fd=1` prints "pmstatus:libfoo:42.0000:Installing libfoo"; a TTY draws "Progress: [ 42%]". */
const apt: Recognizer = {
  id: "apt",
  parse: (lines) => {
    const hit = lastMatchAt(lines, /^pmstatus:[^:]*:([\d.]+):|^Progress: \[\s*(\d{1,3})%\]/u);
    return hit
      ? {
          progress: { fraction: clampFraction(Number(hit[0][1] ?? hit[0][2]) / 100) },
          at: hit[1],
        }
      : undefined;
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
  // A template's words must not match inside longer words: `processed` is not `unprocessed`.
  const before = /^[\p{L}\p{N}_]/u.test(template) ? String.raw`(?<![\p{L}\p{N}_])` : "";
  const after =
    /[\p{L}\p{N}_]$/u.test(template) && !template.endsWith("}")
      ? String.raw`(?![\p{L}\p{N}_])`
      : "";
  return { regex: new RegExp(before + source + after, "u"), hint };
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

function bounded<K, V>(collection: Map<K, V>, max?: number): Map<K, V>;
function bounded<K>(collection: Set<K>, max?: number): Set<K>;
function bounded(collection: Map<unknown, unknown> | Set<unknown>, max = MAX_REMEMBERED_ENTRIES) {
  while (collection.size > max) collection.delete(collection.keys().next().value);
  return collection;
}

/** 32-bit FNV-1a; the counted-line sets hold thousands of lines, so they keep hashes. */
function lineHash(line: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < line.length; index += 1) {
    hash = Math.imul(hash ^ line.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}

/**
 * The total of the input block in view: its single duration, or null when its inputs disagree,
 * since the output's length then depends on flags such as `-shortest`.
 */
function ffmpegInputSeconds(
  lines: ReadonlyArray<string>,
  previous: number | null | undefined,
): number | null | undefined {
  let start = -1;
  let laterInput = false;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index]!.startsWith("Input #0,")) {
      start = index;
      break;
    }
    if (/^Input #\d+,/u.test(lines[index]!)) laterInput = true;
  }
  // A block cut off before its first input can't say whether the inputs agree; keep what was read.
  if (start === -1 && (laterInput || previous !== undefined)) return undefined;
  const durations = new Set<number>();
  for (let index = Math.max(start, 0); index < lines.length; index += 1) {
    const match = FFMPEG_DURATION.exec(lines[index]!);
    if (match) durations.add(parseClock(match[1]!));
  }
  if (durations.size === 0) return undefined;
  if (start === -1) return [...durations].at(-1);
  return durations.size === 1 ? [...durations][0]! : null;
}

function remember(
  lines: ReadonlyArray<string>,
  previous: RememberedProgress = {},
): RememberedProgress {
  const collectedAt = lastMatchAt(lines, PYTEST_COLLECTED);
  const workersAt = lastMatchAt(lines, XDIST_HEADER);
  // Whichever session header came last sets the total.
  const later = (workersAt?.[1] ?? -1) > (collectedAt?.[1] ?? -1);
  const collected = later ? undefined : collectedAt?.[0];
  const workers = later ? workersAt?.[0] : undefined;
  const ffmpegTotal = ffmpegInputSeconds(lines, previous.ffmpegSeconds);
  const length = lastMatch(lines, WGET_LENGTH);
  const packages = lastMatch(lines, PNPM_PACKAGES);
  const plan = lastMatch(lines, TERRAFORM_PLAN);
  const dockerSteps = new Map(previous.dockerSteps);
  const dockerLayers = new Map(previous.dockerLayers);
  // Counted lines leave the sets only once they have left the tail, so none is counted twice.
  let pytestCounted = new Set(previous.pytestCounted);
  let pytestFailed = previous.pytestFailed ?? 0;
  let terraformCounted = new Set(previous.terraformCounted);
  let terraformDone = previous.terraformDone ?? 0;
  for (const raw of lines) {
    const line = raw.trim();
    const step = BUILDKIT_STEP.exec(line);
    const progress = step ? dockerStep(step[2]!, step[3]!, step[4]!) : undefined;
    if (step && progress) dockerSteps.set(step[1]!, progress);
    // Each image's pull lists its own layers.
    if (DOCKER_PULL_START.test(line)) dockerLayers.clear();
    const layer = DOCKER_LAYER.exec(line);
    if (layer) {
      dockerLayers.set(
        layer[1]!,
        dockerLayers.get(layer[1]!) === true || DOCKER_LAYER_DONE.has(layer[2]!),
      );
    }
    // A session header starts its counts over. Everything after a header in view is in view
    // too, so recounting from it is exact.
    if (PYTEST_COLLECTED.test(line) || XDIST_HEADER.test(line)) {
      pytestCounted = new Set();
      pytestFailed = 0;
      continue;
    }
    if (TERRAFORM_PLAN.test(line)) {
      terraformCounted = new Set();
      terraformDone = 0;
      continue;
    }
    if (TERRAFORM_DONE.test(line)) {
      const hash = lineHash(line);
      if (!terraformCounted.has(hash)) {
        terraformCounted.add(hash);
        terraformDone += 1;
      }
      continue;
    }
    if (!PYTEST_RESULT.test(line)) continue;
    const hash = lineHash(line);
    if (pytestCounted.has(hash)) continue;
    const failed = pytestLineFailures(line);
    if (failed > 0) {
      pytestCounted.add(hash);
      pytestFailed += failed;
    }
  }
  const pytestTotal = workers
    ? Number(workers[1])
    : collected
      ? Number(collected[3] ?? Number(collected[1]) - Number(collected[2] ?? 0))
      : previous.pytestTotal;
  const ffmpegSeconds = ffmpegTotal === undefined ? previous.ffmpegSeconds : ffmpegTotal;
  const wgetBytes = length ? Number(length[1]) : previous.wgetBytes;
  const pnpmPackages = packages ? Number(packages[1]) : previous.pnpmPackages;
  const terraformPlanned = plan
    ? Number(plan[1]) + Number(plan[2]) + Number(plan[3])
    : previous.terraformPlanned;
  return {
    ...(pytestTotal === undefined ? {} : { pytestTotal }),
    ...(ffmpegSeconds === undefined ? {} : { ffmpegSeconds }),
    ...(wgetBytes === undefined ? {} : { wgetBytes }),
    ...(pnpmPackages === undefined ? {} : { pnpmPackages }),
    ...(terraformPlanned === undefined ? {} : { terraformPlanned }),
    ...(terraformCounted.size > 0
      ? { terraformCounted: bounded(terraformCounted, MAX_COUNTED_LINES), terraformDone }
      : {}),
    ...(dockerLayers.size > 0 ? { dockerLayers: bounded(dockerLayers) } : {}),
    ...(dockerSteps.size > 0 ? { dockerSteps: bounded(dockerSteps) } : {}),
    ...(pytestCounted.size > 0
      ? { pytestCounted: bounded(pytestCounted, MAX_COUNTED_LINES), pytestFailed }
      : {}),
  };
}

/** Specific formats are trusted on the first frame; on the same line, the earlier one wins. */
const RECOGNIZERS: ReadonlyArray<Recognizer> = [
  docker,
  dockerLayers,
  testSummary,
  pytest,
  playwright,
  tqdm,
  curl,
  wget,
  rsync,
  ffmpeg,
  git,
  cargo,
  pip,
  pnpm,
  ninja,
  cmake,
  gradle,
  kubectl,
  terraform,
  aws,
  rclone,
  restic,
  ytdlp,
  ollama,
  handbrake,
  dd,
  apt,
];

/** A count or percent on the last line; trusted only once a second frame repeats it. */
function genericMatch(
  line: string,
): { readonly key: string; readonly value: number; readonly progress: Determinate } | undefined {
  const pair =
    /[[(](\d+)\s*\/\s*(\d+)[\])]/u.exec(line) ??
    // A slash date like 2026/12/18 is not a count, wherever the match would start in it.
    /(?<![\d/.:-])\b(\d+)\s*\/\s*(\d+)\b(?![\d/.:-])/u.exec(line) ??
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
    // A passing terminal report must not cost the hint the reading it kept.
    const kept =
      hint !== undefined && previous?.hinted?.hint === hint ? previous.hinted : undefined;
    return {
      progress: compact({ fraction, lastLine, recognizer: "osc94" }),
      ...(kept === undefined ? {} : { hinted: kept }),
      remembered,
    };
  }
  const fromHint =
    hint === undefined
      ? undefined
      : (hinted(lines, hint) ??
        (previous?.hinted?.hint === hint ? previous.hinted.reading : undefined));
  if (hint !== undefined && fromHint) {
    return {
      progress: compact({ ...fromHint, lastLine, recognizer: "hint" }),
      hinted: { hint, reading: fromHint },
      remembered,
    };
  }
  let latest: (Found & { readonly id: string }) | undefined;
  for (const recognizer of RECOGNIZERS) {
    const reading = recognizer.parse(lines, remembered);
    if (reading && (latest === undefined || reading.at > latest.at)) {
      latest = { ...reading, id: recognizer.id };
    }
  }
  const generic = last === undefined ? undefined : genericMatch(last);
  const recognized = latest && compact({ ...latest.progress, lastLine, recognizer: latest.id });
  // A count on the last line is newer than any recognizer reading above it.
  if (recognized && (generic === undefined || latest!.at === lines.length - 1)) {
    return { progress: recognized, remembered };
  }
  if (generic) {
    const prior = previous?.candidate;
    // Trailing spaces are padding, not a new report.
    const seen = lineHash(lines.map((line) => line.trimEnd()).join("\n"));
    const confirmed =
      prior?.key === generic.key &&
      (prior.seen === seen ? prior.confirmed : prior.value <= generic.value);
    const candidate = { key: generic.key, value: generic.value, seen, confirmed };
    return confirmed
      ? {
          progress: compact({ ...generic.progress, lastLine, recognizer: "generic" }),
          candidate,
          remembered,
        }
      : // Until a second frame confirms the count, a recognizer's reading stands.
        { progress: recognized ?? compact({ lastLine }), candidate, remembered };
  }
  return { progress: lastLine === undefined ? undefined : { lastLine }, remembered };
}
