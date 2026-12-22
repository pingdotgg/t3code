import { describe, expect, it } from "vite-plus/test";

import {
  commandDisplayText,
  commandHighlightLanguage,
  commandProgramName,
} from "./commandLabel.ts";

describe("commandProgramName", () => {
  it.each([
    ["/bin/bash --rcfile /tmp/config -c 'git status'", "git"],
    ['bash -lc -- "printf ok"', "printf"],
    ["bash -c - '-e'", "-e"],
    ['bash -euo pipefail -c "ls -la"', "ls"],
    ["zsh -ofunctionargzero -c 'echo hi'", "echo"],
    ['bash +x +o history -c "ls -la"', "ls"],
    ['bash -lc "echo $(echo "hello world")"', "echo"],
    // fish runs `--` itself as the script; "printf ok" is a positional argument
    ['fish -c -- "printf ok"', "--"],
    ["zsh -lc 'CI=1 env -u DEBUG sudo -u root vp test run'", "vp"],
    ['"C:\\Program Files\\Git\\bin\\bash.exe" -lc "git status"', "git"],
    // regression: #9371 a multiline script whose later line re-quotes must still label its first program
    ["/bin/zsh -lc 'git status\nsed -n '\"'1,20p' apps/web/src/components/DiffPanel.tsx\"", "git"],
    ["bash -c $'ls\\nnpm test'", "ls"],
    ["bash -c $'\\x6e\\160m test'", "npm"],
    ['powershell -NoP -exec bypass -c "git status"', "git"],
    ["cmd /c env FOO=1 git status", "git"],
    ["cmd /c bash -lc 'git status'", "git"],
    ["pwsh -NoProfile -Command Start-Process -FilePath git", "git"],
    ['powershell -Command "git;pwd" > out.txt', "git"],
    ['cmd /c "git&&npm test" 2>&1', "git"],
    ["pwsh -Command '& Get-Date; Get-Location'", "Get-Date"],
    ["pwsh -Command '& git|Out-Null'", "git"],
    ["pwsh -Command '& “./build;release.ps1”'", "build;release.ps1”"],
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
    'true "' + "$((".repeat(5000) + "echo hi" + ") )".repeat(5000) + '" && pnpm test',
    'true "' + "$((a<<b ".repeat(5000) + ") )".repeat(5000) + '" && pnpm test',
  ])("settles many non-arithmetic $(( openings without rescanning: %#", (command) => {
    expect(commandProgramName(command)).toBe("pnpm");
  });

  it.each([
    ["sudo -u root pnpm test", "pnpm"],
    ["zsh script.sh -c 'git status'", "zsh"],
    ["bash - -c 'git status'", "bash"],
    ["zsh -onoclobber run.sh", "zsh"],
    ["my-shell -c 'git status'", "my-shell"],
    ["$HOME/.bun/bin/bun test", "bun"],
    // PowerShell's call operator needs no space before a quoted executable
    ['&"C:\\Program Files\\Git\\cmd\\git.exe" status', "git.exe"],
    ["&'C:\\tools\\run.exe' -Release", "run.exe"],
    // a backtick is literal inside PowerShell single quotes
    ["&'C:\\tools\\my`tool.exe' -Release", "my`tool.exe"],
    ["my\\tool --version", "mytool"],
    ["a\\b\\c --version", "abc"],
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
    ["bash -c 'env X=one\u00a0two printf ok'", "printf"],
    ["bash -c 'env X=one\u00a0#two printf ok'", "printf"],
    ["bash -c './my\u00a0tool --flag'", "my\u00a0tool"],
    ["fish -c 'env X=one \u00a0printf ok'", "printf"],
    ["bash -c 'pwsh -Command env\u00a0X=one printf ok'", "printf"],
    ['powershell -Command "git\u00a0status"', "git"],
  ])("splits words only where the shell does: %j", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each(["zsh -lc", "bash -c --", "zsh -lc 'git status", "zsh -lc 'env'"])(
    "falls back for missing or malformed scripts: %s",
    (command) => {
      expect(commandProgramName(command)).toBeNull();
    },
  );

  it.each([
    "if test -f package.json; then vp test; fi",
    "[[ -f package.json ]]",
    "test -f package.json",
    'for file in *; do echo "$file"; done',
    "check() { vp test; }",
    "{ vp test; }",
    "(( count += 1 ))",
    ". ./script.sh",
    "export NODE_ENV=test",
    "repeat 3 echo ok",
    "return 1",
    "true",
  ])("falls back for shell syntax and internal control commands: %s", (command) => {
    expect(commandProgramName(command)).toBeNull();
  });

  it.each([
    ['rg -n "if|for|while" src', "rg"],
    ["vp test && git status", "vp"],
    ["echo `git status`", "echo"],
    ["cat <(rg needle src)", "cat"],
  ])("uses the first executable-looking program: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["cd packages/client-runtime && vp test run", "vp"],
    ["PATH+=:/tools npm test", "npm"],
    ["cd $(find . -type d | head -1) && git status", "git"],
    ["cd /tmp && # use the selected workspace\nnpm test", "npm"],
    ["cd ${ROOT:-path;with;semicolons} && bun test", "bun"],
    ["cd /tmp || exit 1; vp test run", "vp"],
    ["cd /tmp || exit 1\nnpm test", "npm"],
    ["cd /tmp || return 1; make", "make"],
    ["cd /tmp || exit 1 && make", "make"],
    ["builtin cd /tmp || exit 1; make", "make"],
    ["bash -c 'cd /tmp || exit 1; vp test run'", "vp"],
  ])("skips leading cd commands and uses the next useful program: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  // regression: #41718 a leading env-setup eval hid the real program behind "Running command"
  it.each([
    [
      'cd /path/to/repo && eval "$(fnm env --shell zsh)" && fnm use 26.13.1 && git commit -m "msg"',
      "fnm",
    ],
    ['eval "$(/opt/homebrew/bin/brew shellenv)" && pnpm test', "pnpm"],
  ])("skips leading env-setup eval segments: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["source ~/.nvm/nvm.sh && nvm use", "nvm"],
    ["unset DEBUG; node app.js", "node"],
    ["/bin/zsh -lc 'source ~/.nvm/nvm.sh && nvm use'", "nvm"],
    ["sudo [ -f /etc/hosts ] && git status", "git"],
    ["sudo -n [ -d /opt ] && pytest", "pytest"],
    ["sudo [[ -f /etc/hosts ]] && git status", "git"],
    ["true && git --version", "git"],
    ["[ -d /tmp ] || exit 1; make", "make"],
    ["work=$(mktemp -d) || exit 1; make", null],
    ['DIR="$(python3 -c "import sys; print(sys.version)")" && pnpm test', null],
    ['VAR="${FOO:-"a; b"}" && pnpm test', "pnpm"],
    ['VAR="${FOO#*{}" && pnpm test', "pnpm"],
    ['VAR="$(\n  # don\'t break\n  echo hi\n)" && pnpm test', null],
    ['VAR="$(echo $# "c")" && pnpm test', null],
    ['VAR="$(echo foo\\ # literal "c")" && pnpm test', null],
    ['VAR="$(cat <<EOF\n(\nEOF\n)" && pnpm test', null],
    ['VAR="${FOO:-don\'t}" && pnpm test', "pnpm"],
    ['VAR="$( (echo hi)# don\'t break\n)" && pnpm test', null],
    ['VAR="$( (( x = 1 << 2 ))\necho hi\n)" && pnpm test', null],
    ['VAR="$(cat <(echo hi)# "c")" && pnpm test', null],
    ['VAR="$(cat <<OUT <(cat <<IN\ninner\nIN\n)\nouter\nOUT\n)" && pnpm test', null],
    ['VAR="${FOO#\'"\'}" && pnpm test', "pnpm"],
    ['VAR="$((echo hi)# don\'t break\n)" && pnpm test', null],
    ['VAR="$(( (1 << 2) ))" && pnpm test', "pnpm"],
  ])("skips shell setup unless an assignment runs a command: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["timeout 10s python3 script.py", "python3"],
    ["arch -arch arm64 /opt/tools/check", "check"],
    ["timeout 60 script -q /dev/null env CI=1 node app.js", "node"],
    ['script -qec "cd /app && pytest -q" /dev/null', "pytest"],
    ["script -q -a /dev/null git status", "git"],
    ["timeout -s KILL 30 npm test", "npm"],
    ["timeout --signal=TERM -v 60 cargo test", "cargo"],
    ["gtimeout -fk5 -- 30 node app.js", "node"],
    ['env -S"FOO=1 git status"', "git"],
    ['env -vS "FOO=1 git status"', "git"],
    ['env -S"FOO=1" git status', "git"],
    ["env - git status", "git"],
    ["env -a app git status", "git"],
    ["env --argv0 app git status", "git"],
    ["sudo --preserve-env=PATH vp test run", "vp"],
    ["sudo --preserve-env vp test run", "vp"],
    ["sudo --prompt='' --command-timeout=30 vp test run", "vp"],
    ["sudo -Sp '' vp test run", "vp"],
    ["sudo --non-interactive --stdin --login vp test run", "vp"],
    ["exec -ca myname git status", "git"],
    ["exec -cla myname git status", "git"],
    ["exec -camyname git status", "git"],
    ["exec -ca >out myname git status", "git"],
    ["exec -ca <<<'first\nsecond' myname git status", "git"],
    ["exec >out -ca myname git status", "git"],
    ["exec -ca '>out' git status", "git"],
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

  it.each(["timeout -x 30 npm test", "timeout -s 30 npm test"])(
    "keeps the timeout label for invalid timeout options: %s",
    (command) => {
      expect(commandProgramName(command)).toBe("timeout");
    },
  );

  it.each([
    "command -v git",
    "command -v rg || exit 1",
    "exec > output.log",
    "exec -ca",
    "exec -ca myname",
    "exec -ca >out myname",
    "env CI=1 cd /tmp && npm test",
    "$PY scripts/check.py",
    "& { Get-Process }",
    "coproc npm test",
    "true || git --version",
    "builtin true || git --version",
    ": || git --version",
    "builtin : || git --version",
    "command : || git --version",
    "cd /tmp || exit 1",
    "cd /tmp && exit 1; make",
    "cd /tmp || exit 1 || make",
    "cd /tmp || exit 1 | make",
    "false || exit 1; make",
    "sudo --preserve-env=PATH",
  ])("does not treat shell lookup and commandless wrapper forms as executions: %s", (command) => {
    expect(commandProgramName(command)).toBeNull();
  });

  it.each([
    ["hash --help", "hash"],
    ["Exec node app.js", "Exec"],
    ["CD /tmp && npm test", "CD"],
  ])("does not hide legitimate or case-distinct program names: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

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

  it("uses the command after leading shell comments", () => {
    expect(commandProgramName("# first comment\n  # second comment\ngit status")).toBe("git");
  });

  it.each([
    ["echo ${a:- #1}", "echo"],
    [": ${a:-$( # '\n printf hi\n) #1} # comment; npm test\ngit status", "git"],
    ["x=${a:-<( # '\n printf hi\n) #1}; git status", "git"],
    [": ${a:-$(printf %s }) #1}; git status", "git"],
  ])("keeps hashes inside unquoted parameter expansions: %j", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    [">/tmp/log && npm test", "npm"],
    ["cd /tmp && 2>& 1 node app.js", "node"],
    ["cd /tmp && {output}>/tmp/log deno test", "deno"],
    ["whoami>/dev/null", "whoami"],
    ["cat</etc/hosts", "cat"],
    ["whoami&>/dev/null", "whoami"],
    ["2>|/dev/null git --version", "git"],
    ["cd /tmp && >|/tmp/log deno test", "deno"],
    ["'my>tool' arg", "my>tool"],
    ["my\\>tool arg", "my>tool"],
  ])("handles redirections around commands: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["cd /tmp <<-EOF\n\tnot-a-command\n\tEOF\nbun test", "bun"],
    ["cd /tmp <<A <<B\none\nA\ntwo\nB\ngit status", "git"],
    ["cd /tmp <<EOF && pnpm test\nnot-a-command\nEOF\nbun test", "pnpm"],
    ["cd . <<''\npretend\n\nprintf ok", "printf"],
    ['cd . <<""\npretend\n\nprintf ok', "printf"],
    [": <<< hi\nprintf '%s' visible", "printf"],
    [": <<<-hi && printf '%s' visible", "printf"],
    [': <<"E\\X"\nhello\nE\\X\nprintf ok', "printf"],
    [': <<"E\\"X"\nhello\nE"X\nprintf ok', "printf"],
    // bash decodes an ANSI-C quoted delimiter, so the body ends at `EOF`
    ["cd repo <<$'E\\x4fF'\nbody\nEOF\ngit status", "git"],
    // `$$` is literal, so the quote after it is an ordinary one: the delimiter is `$$x`
    ["cd repo <<$$'x'\nbody\n$$x\ngit status", "git"],
  ])("skips heredoc bodies before finding the next command: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    [": <<EOF\nbody\\\nEOF\necho wrong\nEOF\nprintf ok\n", "printf"],
    [": <<-EOF\nbody\\\n\tEOF\necho wrong\n\tEOF\nprintf ok\n", "printf"],
    [": <<'EOF'\nbody\\\nEOF\nprintf ok\n", "printf"],
    [": <<EOF\nbody\\\\\nEOF\nprintf ok\n", "printf"],
    [": <<EOF\nEO\\\nF\nprintf ok\n", null],
    ["dash -c ': <<EOF\nEO\\\nF\nprintf ok\n'", null],
  ])(
    "joins continued lines before matching an unquoted heredoc delimiter: %s",
    (command, program) => {
      expect(commandProgramName(command)).toBe(program);
    },
  );

  it("bounds nested shell unwrapping", () => {
    let command = "git status";
    for (let depth = 0; depth < 9; depth += 1) {
      command = `sh -c '${command.replaceAll("'", "'\\''")}'`;
    }
    expect(commandProgramName(command)).toBeNull();
  });

  it("bounds the number of top-level setup segments", () => {
    const command = [
      ...Array.from({ length: 2_000 }, (_, index) => `export VALUE_${index}=configured`),
      "npm test",
    ].join(";");

    expect(commandProgramName(command)).toBeNull();
  });
});

describe("commandDisplayText with shell option terminators", () => {
  it.each([
    ["sh -co errexit 'git status'", "git", "git status"],
    ["bash -cO extglob 'pytest'", "pytest", "pytest"],
    ["bash -oOc pipefail extglob -- 'printf ok'", "printf", "printf ok"],
    ["bash -co pipefail -c 'printf ok'", "printf", "printf ok"],
    ["zsh -bc '-tool'", "-tool", "-tool"],
    ["zsh +bc 'git status'", "git", "git status"],
  ])("unwraps -c bundled with other shell options: %s", (input, program, script) => {
    expect.soft(commandProgramName(input)).toBe(program);
    expect.soft(commandDisplayText(input)).toBe(script);
  });

  it.each([
    ['bash -lc -- "printf ok"', "printf ok"],
    ['bash -eo pipefail -c "printf ok"', "printf ok"],
    ["zsh --emulate sh -c 'printf ok'", "printf ok"],
    ['bash -lc "echo $(echo "hello world")"', 'echo $(echo "hello world")'],
    ['fish -c -- "printf ok"', 'fish -c -- "printf ok"'],
    ['bash -c -- "printf ok" arg0', 'bash -c -- "printf ok" arg0'],
    ["ksh -onoclobber run.sh", "ksh -onoclobber run.sh"],
  ])("shows %j as %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });
});

describe("commandDisplayText with trailing shell separators", () => {
  it.each(["bash -c 'echo hi'&", "bash -c 'echo hi';"])("keeps the wrapper in %s", (input) => {
    expect(commandDisplayText(input)).toBe(input);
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

  // Its secret-assignment pattern can also swallow the backslash of an escaped
  // quote: `token=config[\"apiToken\"]` becomes `token=[REDACTED_SECRET]"apiToken\"]`.
  // The bare quote ends the -lc argument early, so where the script ends is unknown.
  it("keeps the wrapper when redaction broke the quoting", () => {
    const input = `/bin/zsh -lc "python3 -c 'token=[REDACTED_SECRET]"apiToken\\"]; print(token)'"`;
    expect(commandDisplayText(input)).toBe(input);
  });
});

describe("commandDisplayText with Windows shell wrappers", () => {
  it.each([
    [
      `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'"`,
      "Get-Date -Format 'yyyy-MM-dd HH:mm:ss'",
    ],
    [
      `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -NoProfile -Command 'rg -n -F "new Date()" .'`,
      'rg -n -F "new Date()" .',
    ],
    ['cmd.exe /c "npm test"', "npm test"],
    ['Bash.exe -lc "git status"', "git status"],
    ['"C:\\Program Files\\Git\\bin\\Bash.exe" -lc "rg foo"', "rg foo"],
    [
      'powershell.exe -NoProf -NonI -ep Bypass -ExecutionPol Bypass -wd C:\\repo -Comm "git status"',
      "git status",
    ],
    ['pwsh -v ignored -c "git status"', 'pwsh -v ignored -c "git status"'],
    ['powershell -v 5.1 -c "git status"', "git status"],
    ['cmd.exe /c"npm test"', "npm test"],
    ["pwsh -NoProfile -Command -", "pwsh -NoProfile -Command -"],
  ])("shows %j as %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });
});

describe("commandDisplayText with ANSI-C and locale quoting", () => {
  it.each([
    ["bash -c $'npm test'", "npm test"],
    ["bash -c $'echo \\'hi\\'; ls'", "echo 'hi'; ls"],
    ['bash -lc $"npm test"', "npm test"],
  ])("shows %j as %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });
});

describe("commandDisplayText with line continuations", () => {
  it.each([
    ['bash \\\n-lc "git status"', "git status"],
    ['bash -lc "git status \\\n--short"', "git status --short"],
  ])("removes them as bash does: %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });

  it.each([
    ["bash -lc 'git status \\\n--short'", "git status \\\n--short"],
    ["bash -c $'git status \\\n--short'", "git status \\\n--short"],
    ['bash \\\n-lc "git status \\\r\n--short"', "git status \\\r\n--short"],
  ])("keeps them where bash does: %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });

  it("keeps Windows shell scripts on separate lines", () => {
    expect(commandDisplayText('cmd.exe /c "dir C:\\\necho done"')).toMatch(
      /^dir C:\\?\necho done$/u,
    );
  });
});

describe("commandDisplayText control characters", () => {
  it.each([
    ["printf '\u001b[31mred\u001b[0m'", "printf '␛[31mred␛[0m'"],
    ["zsh -lc 'printf \"\u001b[1m\"'", 'printf "␛[1m"'],
    ["printf 'a\\tb'\r\necho done", "printf 'a\\tb'\r\necho done"],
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
