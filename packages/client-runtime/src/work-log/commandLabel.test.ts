import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  commandDisplayText,
  commandHighlightLanguage,
  commandProgramName,
  commandSummaryQuery,
  summarizeRunningCommand,
} from "./commandLabel.ts";

describe("summarizeRunningCommand", () => {
  it("keeps the command intent when ACP reports a generic completion title", () => {
    expect(
      summarizeRunningCommand(
        'rg -n "normalizeTag" src --glob "*.ts"',
        undefined,
        "Ran command",
        true,
      ),
    ).toBe("Searching src for “normalizeTag”");
    expect(
      summarizeRunningCommand(
        "pnpm test -- src/tags.test.ts --reporter=dot",
        undefined,
        "Ran command",
        true,
      ),
    ).toBe("Running tests · src/tags.test.ts");
  });

  it.each([
    ["bash -lc 'cd app && env CI=1 pnpm run test --watch'", "Running tests"],
    ["git -C '/tmp/my project' diff --stat | head", "Reviewing changes"],
    ['pwsh -Command "git.exe status --short"', "Checking Git status"],
    ["rg --files src", "Listing files · src"],
    ["rg -n 'git status' src", "Searching src for “git status”"],
    ["sed -n '1,20p' src/index.ts", "Reading lines 1–20 of src/index.ts"],
    ["python3 -m pytest tests/test_retry.py", "Running tests · tests/test_retry.py"],
    ["node --test tests/retry.test.js", "Running tests · tests/retry.test.js"],
    ["Get-Content src/retry.ts", "Reading src/retry.ts"],
    ["cat config.json > backup.json", "Running command"],
    ["find cache -type f -delete", "Running find"],
    ["rg --files src | xargs ./reformat", "Running rg"],
    ["sed -i s/a/b/ src/retry.ts", "Running sed"],
    ["git status && ./scripts/deploy.sh", "Running command"],
    ["vp run check src", "Running checks · src"],
    ["ps aux | grep -i gradle", "Checking processes matching “gradle”"],
    ["rg -n --glob '*.ts' 'Authorization: Bearer private' src", "Searching files · src"],
    ["/opt/bin/deploy --token private", "Running deploy"],
    ["sleep 1 && git status", "Running command"],
  ])("summarizes the selected program and its subject in %s", (code, expected) => {
    expect(summarizeRunningCommand(code)).toBe(expected);
  });
});

describe("commandSummaryQuery", () => {
  const target = {
    environmentId: EnvironmentId.make("remote"),
    threadId: ThreadId.make("thread"),
    itemId: TurnItemId.make("tool"),
    command: "project-tool sync --target staging --source ./release/current",
  };
  it("skips a model round trip for native intent, common tools, short and sensitive input", () => {
    expect(
      commandSummaryQuery({ ...target, description: "Syncing release to staging" }),
    ).toBeNull();
    for (const command of [
      "bash -lc 'cd app && pnpm run test --reporter=default src/features/worker.test.ts'",
      "git -C /repo diff --stat -- src/features/threads/ThreadHeader.tsx",
      "project-tool sync",
      target.command + " --token private",
      "tool " + "x ".repeat(2048),
    ])
      expect(commandSummaryQuery({ ...target, command })).toBeNull();
  });
  it("ties a request to its input without using command text in the query key", () => {
    const request = commandSummaryQuery(target);
    expect(request?.input).toEqual({
      threadId: target.threadId,
      itemId: target.itemId,
      revision: expect.any(Number),
    });
    expect(commandSummaryQuery({ ...target, command: target.command + " --dry-run" })).not.toEqual(
      request,
    );
  });
});

describe("commandProgramName", () => {
  it.each([
    ['bash -euo pipefail -c "ls -la"', "ls"],
    ["zsh -lc 'CI=1 env -u DEBUG sudo -u root vp test run'", "vp"],
    // regression: #9371 a multiline script whose later line re-quotes must still label its first program
    ["/bin/zsh -lc 'git status\nsed -n '\"'1,20p' apps/web/src/components/DiffPanel.tsx\"", "git"],
    ['powershell -NoP -exec bypass -c "git status"', "git"],
    ['powershell -Command ".venv\\Scripts\\python.exe -m pytest"', "python.exe"],
    ['cmd /c "node_modules\\.bin\\vitest run"', "vitest"],
    ["cmd /c node_modules\\.bin\\vitest.cmd run", "vitest.cmd"],
    // cmd strips the outer pair of doubled quotes, leaving the spaced path quoted
    ['cmd /s /c ""C:\\Program Files\\Git\\cmd\\git.exe" status"', "git.exe"],
    // one quoted pair cannot be told from an inline script: the first word is the program
    ['cmd /c "C:\\Python312\\python scripts\\build.bat"', "python"],
    // cmd reads a payload attached to /c or /k
    ['cmd /c"npm test"', "npm"],
    ["cmd.exe /s /Kgit status", "git"],
    // POSIX shells read `\` as an escape, not a path separator
    ["bash -c 'my\\tool --version'", "mytool"],
    // fish option values: separate, attached, and long, before the script
    ["fish -C 'set -x CI 1' -c 'git status'", "git"],
    ["fish -dcomplete -lc 'git status'", "git"],
    ["fish --debug-output fish.log -c 'git status'", "git"],
    // Bash's `-O` takes a shopt name; zsh's is a flag
    ["bash -O extglob -c 'git status'", "git"],
    ["zsh -O -c 'git status'", "git"],
    // zsh's `--emulate` takes the emulation mode as the next word
    ["zsh --emulate sh -c 'git status'", "git"],
  ])("unwraps shell scripts without executing them: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["sudo -u root pnpm test", "pnpm"],
    ["zsh script.sh -c 'git status'", "zsh"],
    ["my\\tool --version", "mytool"],
    ["a\\b\\c --version", "abc"],
    // PowerShell's call operator needs no space before a quoted executable
    ['&"C:\\Program Files\\Git\\cmd\\git.exe" status', "git.exe"],
    ["&'C:\\tools\\run.exe' -Release", "run.exe"],
    // a backtick is literal inside PowerShell single quotes
    ["&'C:\\tools\\my`tool.exe' -Release", "my`tool.exe"],
  ])("preserves ordinary programs and actual shell launches: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    [".venv\\Scripts\\python.exe -m pytest", "python.exe"],
    ["node_modules\\.bin\\vitest run", "vitest"],
    ["bash -c 'my\\tool --version'", "mytool"],
  ])("reads bare backslash paths as Windows paths on a Windows host: %s", (command, program) => {
    expect(commandProgramName(command, true)).toBe(program);
  });

  it.each(["pwsh -NoProfile -Command -", "powershell -c -", "powershell.exe -File -"])(
    "does not take a PowerShell stdin marker for a program: %s",
    (command) => {
      expect(commandProgramName(command)).toBeNull();
    },
  );

  it.each([
    ["vp test && git status", "vp"],
    ["cd packages/client-runtime && vp test run", "vp"],
    ["# first comment\n  # second comment\ngit status", "git"],
    ["source ~/.nvm/nvm.sh && nvm use", "nvm"],
    ['DIR="$(python3 -c "import sys; print(sys.version)")" && pnpm test', null],
  ])("skips shell setup unless an assignment runs a command: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["timeout 10s python3 script.py", "python3"],
    ['script -qec "cd /app && pytest -q" /dev/null', "pytest"],
    ["script -q -a /dev/null git status", "git"],
    [`script --quiet --return -c "git status" /dev/null`, "git"],
    [`script -qc"npm test" /dev/null`, "npm"],
    ["nice make -j8", "make"],
    ['nice -n -5 python3 -c "print(1)"', "python3"],
    ["nice --adjustment=10 cargo test", "cargo"],
    ["nice -10 cargo test", "cargo"],
    ["nice -n 10 -- git status", "git"],
    ["time -p -- git status", "git"],
    ["/usr/bin/time 2>time.txt -l cargo test", "cargo"],
    ['/usr/bin/time -f "%M KB" -o time.txt cargo test', "cargo"],
  ])("unwraps process-launch wrappers: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each(["nice -n 10", "nice -n invalid cargo"])(
    "keeps nice as the program without a valid wrapped command: %s",
    (command) => {
      expect(commandProgramName(command)).toBe("nice");
    },
  );

  it.each([
    ["! git diff --quiet", "git"],
    ["bash -c '! grep -q x f && npm test'", "grep"],
    // negation flips which branch runs, so a later branch must not supply the label
    ["! true || npm test", null],
  ])("labels a pipeline negated with `!` by its own program: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    "command -v git",
    "command -v rg || exit 1",
    "if test -f package.json; then vp test; fi",
  ])(
    "does not treat shell syntax, lookups, and commandless wrapper forms as executions: %s",
    (command) => {
      expect(commandProgramName(command)).toBeNull();
    },
  );

  it.each([
    ['>"" git status', "git"],
    ["2>'' git status", "git"],
    ['nohup >"" git status', "git"],
    ['command sudo >"" git status', "git"],
    ["command nohup 2>err git status", "git"],
    ["command nohup > out git status", "git"],
    ['command <<<"" -p git status', "git"],
    ['builtin <<<"" -- echo hi', "echo"],
  ])(
    "skips redirections, including empty quoted targets, before the program: %s",
    (command, program) => {
      expect(commandProgramName(command)).toBe(program);
    },
  );

  it.each([
    ["command -v pnpm >/dev/null && pnpm install", "pnpm"],
    ["command -pv node && node build.js", "node"],
    ["command -V rg >/dev/null 2>&1 || exit 1; rg TODO", "rg"],
  ])("labels the command after a lookup guard: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    // bash decodes an ANSI-C quoted delimiter, so the body ends at `EOF`
    ["cd repo <<$'E\\x4fF'\nbody\nEOF\ngit status", "git"],
    // `$$` is literal, so the quote after it is an ordinary one: the delimiter is `$$x`
    ["cd repo <<$$'x'\nbody\n$$x\ngit status", "git"],
  ])("labels the command after a heredoc: %j", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });
});

describe("commandDisplayText with shell option terminators", () => {
  it.each([
    ['bash -eo pipefail -c "printf ok"', "printf ok"],
    ["zsh --emulate sh -c 'printf ok'", "printf ok"],
  ])("shows %j as %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });
});

describe("ANSI-C byte escapes", () => {
  it.each([
    ["bash -c $'caf\\xc3\\xa9 --version'", "café", "café --version"],
    ["bash -c $'caf\\303\\251 --version'", "café", "café --version"],
    ["bash -c $'echo \\xef\\xbb\\xbfhi'", "echo", "echo \uFEFFhi"],
  ])("decodes %j as UTF-8", (input, program, display) => {
    expect([commandProgramName(input), commandDisplayText(input)]).toEqual([program, display]);
  });
});

describe("fish command payloads", () => {
  it.each<[input: string, program: string | null, display?: string]>([
    ["fish -c'git status'", "git", "git status"],
    ["fish -lc'git status'", "git", "git status"],
    ["fish --command='git status'", "git", "git status"],
    ['fish -c"echo a\ngit status"', "git", "echo a\ngit status"],
    ["fish -dcomplete -c'git status'", "git", "git status"],
    ["fish -c'git status' extra", "git"],
    ["fish -c'echo a' -c'echo b'", "echo"],
    ["fish --command=", null],
  ])("labels and displays %j", (input, program, display = input) => {
    expect([commandProgramName(input), commandDisplayText(input)]).toEqual([program, display]);
  });
});

describe("commandDisplayText with redacted Codex commands", () => {
  // Codex replaces secrets in command text before sending it
  // (codex-rs/secrets/src/sanitizer.rs). Usually the quoting survives.
  it("unwraps a redacted command whose quoting is intact", () => {
    expect(
      commandDisplayText(
        `/bin/zsh -lc 'curl -H "Authorization: Bearer [REDACTED_SECRET]" https://example.com'`,
      ),
    ).toBe('curl -H "Authorization: Bearer [REDACTED_SECRET]" https://example.com');
  });
});

describe("commandDisplayText with Windows shell wrappers", () => {
  it.each([
    [
      `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'"`,
      "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'",
    ],
    ['cmd.exe /c "npm test"', "npm test"],
    ['cmd.exe /c"npm test"', "npm test"],
    ["pwsh -NoProfile -Command -", "pwsh -NoProfile -Command -"],
  ])("shows %j as %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });
});

describe("commandHighlightLanguage", () => {
  it.each([
    ["& ./build.ps1 -Release", "powershell"],
    ["&'C:\\tools\\run.ps1'", "powershell"],
    ["&>/dev/null npm test", "shellscript"],
    ["&>>build.log make", "shellscript"],
    ["cd C:\\repo; & ./build.ps1", "powershell"],
    ["case $x in a) echo a;& b) echo b;; esac", "shellscript"],
  ] as const)("detects %s as %s", (command, language) => {
    expect(commandHighlightLanguage(command)).toBe(language);
  });
});
