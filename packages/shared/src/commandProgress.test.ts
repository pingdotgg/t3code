import { describe, expect, it } from "vite-plus/test";
import {
  type CommandProgress,
  compileCommandProgressHint,
  parseCommandProgress,
  scanOsc94Progress,
} from "./commandProgress.ts";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

describe("parseCommandProgress", () => {
  it.each<[name: string, tail: string, expected: Partial<CommandProgress>]>([
    [
      "buildkit step",
      [
        "#5 [2/12] FROM docker.io/library/node:22@sha256:abc",
        "#5 DONE 0.1s",
        "#11 [7/12] RUN pnpm install --frozen-lockfile",
        "#11 3.211 Progress: resolved 812, reused 790, downloaded 0, added 0",
      ].join("\n"),
      {
        fraction: 7 / 12,
        current: 7,
        total: 12,
        unit: "steps",
        phase: "RUN pnpm install --frozen-lockfile",
        recognizer: "docker",
      },
    ],
    [
      "buildkit multi-stage step",
      "#9 [builder 3/8] COPY package.json ./\n#9 DONE 0.0s",
      { current: 3, total: 8, phase: "COPY package.json ./", recognizer: "docker" },
    ],
    [
      "classic docker step",
      "Step 7/12 : RUN pnpm install\n ---> Running in 4c1f0e",
      { current: 7, total: 12, unit: "steps", phase: "RUN pnpm install", recognizer: "docker" },
    ],
    [
      "vitest summary with failures",
      [
        " Test Files  3 failed | 40 passed (43)",
        "      Tests  3 failed | 1281 passed (2031)",
        "   Start at  12:01:44",
      ].join("\n"),
      { current: 1284, total: 2031, noun: "tests", counts: { failed: 3 }, recognizer: "tests" },
    ],
    [
      "jest summary",
      "Test Suites: 1 failed, 39 passed, 40 total\nTests:       2 failed, 5 skipped, 400 passed, 407 total",
      { current: 407, total: 407, fraction: 1, counts: { failed: 2 }, recognizer: "tests" },
    ],
    [
      "pytest verbose",
      [
        "collected 200 items",
        "",
        "tests/test_api.py::test_list PASSED                                     [ 62%]",
        "tests/test_api.py::test_create FAILED                                   [ 63%]",
      ].join("\n"),
      {
        fraction: 0.63,
        current: 126,
        total: 200,
        noun: "tests",
        counts: { failed: 1 },
        recognizer: "pytest",
      },
    ],
    [
      "pytest quiet dots",
      "collected 40 items\n\n..........F.........                                                     [ 50%]",
      { fraction: 0.5, current: 20, total: 40, counts: { failed: 1 }, recognizer: "pytest" },
    ],
    [
      "tqdm items",
      " 45%|████▌     | 450/1000 [00:12<00:15, 37.10it/s]",
      { fraction: 0.45, current: 450, total: 1000, unit: "items", recognizer: "tqdm" },
    ],
    [
      "tqdm bytes",
      "model.bin:  38%|███▊      | 6.10G/16.0G [01:06<01:47, 92.0MB/s]",
      // tqdm's unit_scale divides by 1000.
      { fraction: 0.38, current: 6.1e9, total: 16e9, unit: "bytes", recognizer: "tqdm" },
    ],
    [
      "curl meter",
      [
        "  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current",
        "                                 Dload  Upload   Total   Spent    Left  Speed",
        " 38 16.0G   38 6144M    0     0  92.0M      0  0:02:57  0:01:06  0:01:51 92.1M",
      ].join("\n"),
      { fraction: 0.38, current: 6144 * MB, total: 16 * GB, unit: "bytes", recognizer: "curl" },
    ],
    [
      "curl progress bar",
      "##########################                                                38.2%",
      { fraction: 0.382, recognizer: "curl" },
    ],
    [
      "wget",
      "model.gguf           50%[=========>          ]   8.00G  92.0MB/s    eta 1m 29s",
      { fraction: 0.5, current: 8 * GB, total: 16 * GB, unit: "bytes", recognizer: "wget" },
    ],
    [
      "wget with comma decimals",
      "model.gguf           50%[=========>          ]   8,00G  92,0MB/s    eta 1m 29s",
      { fraction: 0.5, current: 8 * GB, total: 16 * GB, unit: "bytes", recognizer: "wget" },
    ],
    [
      "pytest default output with a failure",
      "collected 30 items\n\ntests/test_a.py ..F.......                                [ 33%]",
      { current: 10, total: 30, counts: { failed: 1 }, recognizer: "pytest" },
    ],
    [
      "pytest with deselected tests",
      "collected 100 items / 90 deselected / 10 selected\n\n.....                [ 50%]",
      { current: 5, total: 10, recognizer: "pytest" },
    ],
    [
      "a curl upload",
      "  50  1000    0     0   50   500      0    250  0:00:04  0:00:02  0:00:02   250",
      { fraction: 0.5, current: 500, total: 1000, unit: "bytes", recognizer: "curl" },
    ],
    [
      "a later tool's progress over an earlier summary",
      "      Tests  1 passed (1)\nmodel.bin:  50%|█████     | 5/10 [00:05<00:05, 1.00it/s]",
      { fraction: 0.5, current: 5, total: 10, recognizer: "tqdm" },
    ],
    [
      "rsync progress2",
      "  6,000,000,000  40%   92.00MB/s    0:02:43 (xfr#512, to-chk=1200/4000)",
      { fraction: 0.4, current: 6e9, total: 15e9, unit: "bytes", recognizer: "rsync" },
    ],
    [
      "tqdm without a total",
      "embedding docs: 181it [00:29,  6.50it/s]",
      { current: 181, unit: "items", recognizer: "tqdm" },
    ],
    [
      "curl without a length",
      "100 1402M    0     0  100 1402M      0  3050k --:--:--  0:07:50 --:--:-- 3069k",
      { current: 1402 * MB, unit: "bytes", recognizer: "curl" },
    ],
    [
      "wget without a length",
      "/dev/null              [          <=>       ]   1.37G  3.00MB/s",
      { current: 1.37 * GB, unit: "bytes", recognizer: "wget" },
    ],
    [
      "rsync 3.5 progress2",
      "    105,480,192B  33%    3.10MB/s    0:01:07",
      { fraction: 0.33, current: 105_480_192, unit: "bytes", recognizer: "rsync" },
    ],
    [
      "wget with its Length header",
      [
        "Length: 314572800 (300M) [application/octet-stream]",
        "/dev/null            36%[======>             ] 108.00M  3.00MB/s    eta 64s",
      ].join("\n"),
      { current: 108 * MB, total: 314_572_800, unit: "bytes", recognizer: "wget" },
    ],
    [
      "ffmpeg",
      [
        "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'talk.mov':",
        "  Duration: 00:41:10.00, start: 0.000000, bitrate: 8123 kb/s",
        "frame=17360 fps=240 q=28.0 size=  102400kB time=00:12:03.41 bitrate=1159.4kbits/s speed=10x",
      ].join("\n"),
      { current: 723.41, total: 2470, unit: "seconds", recognizer: "ffmpeg" },
    ],
  ])("reads %s", (_name, tail, expected) => {
    expect(parseCommandProgress(tail).progress).toMatchObject(expected);
  });

  // Long runs print these once, then keep printing; the bar must outlast their scrolling away.
  it.each<[name: string, first: string, later: string, expected: Partial<CommandProgress>]>([
    [
      "pytest total and failures",
      "collected 120 items\n\ntests/test_a.py ....F                                     [  4%]",
      Array.from({ length: 45 }, (_, index) => `tests/test_${index}.py .....  [ 50%]`).join("\n"),
      { current: 60, total: 120, counts: { failed: 1 }, recognizer: "pytest" },
    ],
    [
      "buildkit step",
      "#11 [7/12] RUN pnpm install\n#11 0.512 resolving",
      Array.from({ length: 45 }, (_, index) => `#11 ${index}.0 Progress: resolved ${index}`).join(
        "\n",
      ),
      { current: 7, total: 12, phase: "RUN pnpm install", recognizer: "docker" },
    ],
    [
      "pytest failures as earlier lines leave view",
      "collected 300 items\n\ntests/test_a.py::test_1 FAILED   [  1%]",
      Array.from(
        { length: 45 },
        (_, index) => `tests/test_a.py::test_${index + 2} PASSED   [ ${index + 2}%]`,
      ).join("\n"),
      { counts: { failed: 1 }, recognizer: "pytest" },
    ],
    [
      "ffmpeg duration",
      "  Duration: 00:41:10.00, start: 0.000000, bitrate: 8123 kb/s",
      "frame=1 fps=240 time=00:20:35.00 bitrate=1159.4kbits/s speed=10x",
      { current: 1235, total: 2470, recognizer: "ffmpeg" },
    ],
  ])("keeps the %s after it scrolls away", (_name, first, later, expected) => {
    const sample = parseCommandProgress(first);
    expect(parseCommandProgress(later, sample).progress).toMatchObject(expected);
  });

  it("counts only the latest pytest session's failures", () => {
    const tail = [
      "collected 2 items",
      "tests/test_a.py F.                                                   [100%]",
      "1 failed, 1 passed in 0.12s",
      "collected 1 item",
      "tests/test_b.py .                                                    [100%]",
    ].join("\n");
    expect(parseCommandProgress(tail).progress?.counts).toBeUndefined();
  });

  it("lets a count on the last line replace an earlier tool's summary", () => {
    const summary = "      Tests  40 passed (40)\n";
    const first = parseCommandProgress(`${summary}[1/10] upload`);
    expect(first.progress?.recognizer).toBeUndefined();
    const second = parseCommandProgress(`${summary}[1/10] upload\n[2/10] upload`, first);
    expect(second.progress).toMatchObject({ current: 2, total: 10, recognizer: "generic" });
  });

  it("reads a percent beside a slash pair that is not a count", () => {
    const first = parseCommandProgress("build 2024/12 45%");
    expect(parseCommandProgress("build 2024/12 46%", first).progress).toMatchObject({
      fraction: 0.46,
    });
  });

  it("shows a generic count as a bar only after a second frame confirms it", () => {
    const first = parseCommandProgress("[3/30] step");
    expect(first.progress).toEqual({ lastLine: "[3/30] step" });
    const second = parseCommandProgress("[3/30] step\n[4/30] step", first);
    expect(second.progress).toMatchObject({
      fraction: 4 / 30,
      current: 4,
      total: 30,
      recognizer: "generic",
    });
  });

  it("keeps a percent that goes backwards or changes meaning as text only", () => {
    const first = parseCommandProgress("CPU 93%");
    expect(parseCommandProgress("CPU 41%", first).progress).toEqual({ lastLine: "CPU 41%" });
    const count = parseCommandProgress("[2/10] a");
    expect(parseCommandProgress("[3/12] b", count).progress).toEqual({ lastLine: "[3/12] b" });
  });

  it("confirms a carriage-return percent redraw", () => {
    const first = parseCommandProgress("12%");
    expect(parseCommandProgress("13%", first).progress).toMatchObject({ fraction: 0.13 });
  });

  it("prefers an OSC 9;4 report and treats state 3 as indeterminate", () => {
    expect(parseCommandProgress("copying", undefined, { state: 1, percent: 42 }).progress).toEqual({
      fraction: 0.42,
      lastLine: "copying",
      recognizer: "osc94",
    });
    expect(parseCommandProgress("copying", undefined, { state: 3, percent: 0 }).progress).toEqual({
      lastLine: "copying",
      recognizer: "osc94",
    });
  });

  it("returns the last non-empty line when nothing is recognized", () => {
    expect(parseCommandProgress("Compiling api v0.1.0\n\n").progress).toEqual({
      lastLine: "Compiling api v0.1.0",
    });
    expect(parseCommandProgress("").progress).toBeUndefined();
  });
});

describe("scanOsc94Progress", () => {
  it("reads the last report in a raw chunk", () => {
    expect(scanOsc94Progress("\u001b]9;4;1;10\u0007a\u001b]9;4;1;55\u001b\\")).toEqual({
      state: 1,
      percent: 55,
    });
    expect(scanOsc94Progress("\u001b]9;4;0\u0007")).toEqual({ state: 0, percent: 0 });
    expect(scanOsc94Progress("plain text")).toBeUndefined();
    expect(scanOsc94Progress("4;1;55\u0007", "\u001b]9;")).toEqual({ state: 1, percent: 55 });
    expect(scanOsc94Progress("plain", "\u001b]9;4;1;40\u0007")).toBeUndefined();
    expect(scanOsc94Progress("\u001b]9;4;0;\u0007")).toEqual({ state: 0, percent: 0 });
  });
});

describe("compileCommandProgressHint", () => {
  it.each<[template: string, total: number | undefined, error: string]>([
    ["processed {done} of {done}", 10, "`{done}` once"],
    ["{done}/{total}/{total}", undefined, "`{total}` at most once"],
    [`${"x".repeat(200)}{done}`, 10, "over 200 characters"],
    ["{done}{total} items", undefined, "text between"],
  ])("rejects %s", (template, total, error) => {
    expect(
      compileCommandProgressHint({ template, ...(total === undefined ? {} : { total }) }),
    ).toMatchObject({ error: expect.stringContaining(error) });
  });

  it("counts so far when a template has no total", () => {
    const hint = compileCommandProgressHint({ template: "uploaded {done}", unit: "bytes" });
    if ("error" in hint) throw new Error(hint.error);
    expect(parseCommandProgress("uploaded 1.37G", undefined, undefined, hint).progress).toEqual({
      current: 1.37 * 1024 ** 3,
      unit: "bytes",
      lastLine: "uploaded 1.37G",
      recognizer: "hint",
    });
  });

  it("ignores spaces around a template", () => {
    const hint = compileCommandProgressHint({ template: " processed {done} ", total: 1900 });
    if ("error" in hint) throw new Error(hint.error);
    expect(
      parseCommandProgress("processed 380", undefined, undefined, hint).progress,
    ).toMatchObject({ current: 380, total: 1900, recognizer: "hint" });
  });

  // Templates exist so an agent can't hand the server's event loop a backtracking regex.
  it("matches regex syntax in a template literally", () => {
    const hint = compileCommandProgressHint({ template: "(a+)+ [{done}/{total}]" });
    if ("error" in hint) throw new Error(hint.error);
    const read = (line: string) => parseCommandProgress(line, undefined, undefined, hint).progress;
    expect(read("(a+)+ [3/12]")).toMatchObject({ current: 3, total: 12, recognizer: "hint" });
    expect(read(`${"a".repeat(64)} [3/12]`)?.recognizer).not.toBe("hint");
  });
});
