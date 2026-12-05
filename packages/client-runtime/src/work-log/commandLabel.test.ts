import { describe, expect, it } from "vite-plus/test";

import {
  commandDisplayText,
  commandHighlightLanguage,
  commandProgramName,
} from "./commandLabel.ts";

describe("commandHighlightLanguage", () => {
  it.each([
    ["get-childitem -Force", "powershell"],
    ["gEt-cHiLdItEm | fOrEaCh-oBjEcT { $_.Name }", "powershell"],
    ["foreach-object { $_.Name }", "powershell"],
    ["write-output 'hello'", "powershell"],
    ["Get-CustomItem", "powershell"],
    ["$env:TEMP = 'C:\\Temp'; write-output $env:TEMP", "powershell"],
    ['pwsh -Command "echo %TEMP%"', "powershell"],
    ['cmd.exe /c "echo %TEMP% & dir"', "bat"],
    ['"C:\\Windows\\System32\\CMD.EXE" /D /C "echo hello"', "bat"],
    ["cmd /k echo hello", "bat"],
    ["@echo off\r\ndir /b", "bat"],
    ["echo %TEMP% & dir", "bat"],
    ["setlocal EnableDelayedExpansion\necho !TEMP!", "bat"],
    ["dir /b", "bat"],
    ["printf '%s%%\\n' \"$HOME\"", "shellscript"],
    ["printf '%TEMP%'", "shellscript"],
    ["echo '%TEMP%'", "shellscript"],
    ["dir /bin", "shellscript"],
    ['git status && echo "$HOME"', "shellscript"],
    ["/bin/bash -lc 'echo %TEMP% & dir'", "shellscript"],
    ["update-alternatives --display editor", "shellscript"],
    ["install-info example.info dir", "shellscript"],
    ["cmd --help", "shellscript"],
  ])("selects %s as %s", (command, language) => {
    expect(commandHighlightLanguage(command)).toBe(language);
  });
});

describe("commandProgramName", () => {
  it.each([
    ['bash -euo pipefail -c "ls -la"', "ls"],
    ["zsh -lc 'CI=1 env -u DEBUG sudo -u root vp test run'", "vp"],
    // regression: #9371 a multiline script whose later line re-quotes must still label its first program
    ["/bin/zsh -lc 'git status\nsed -n '\"'1,20p' apps/web/src/components/DiffPanel.tsx\"", "git"],
    ['powershell -NoP -exec bypass -c "git status"', "git"],
  ])("unwraps shell scripts without executing them: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([
    ["sudo -u root pnpm test", "pnpm"],
    ["zsh script.sh -c 'git status'", "zsh"],
  ])("preserves ordinary programs and actual shell launches: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each(["if test -f package.json; then vp test; fi"])(
    "falls back for shell syntax and internal control commands: %s",
    (command) => {
      expect(commandProgramName(command)).toBeNull();
    },
  );

  it.each([["vp test && git status", "vp"]])(
    "uses the first executable-looking program: %s",
    (command, program) => {
      expect(commandProgramName(command)).toBe(program);
    },
  );

  it.each([["cd packages/client-runtime && vp test run", "vp"]])(
    "skips leading cd commands and uses the next useful program: %s",
    (command, program) => {
      expect(commandProgramName(command)).toBe(program);
    },
  );

  it.each([
    ["source ~/.nvm/nvm.sh && nvm use", "nvm"],
    ['DIR="$(python3 -c "import sys; print(sys.version)")" && pnpm test', "pnpm"],
  ])("skips shell setup commands and uses the next useful program: %s", (command, program) => {
    expect(commandProgramName(command)).toBe(program);
  });

  it.each([["timeout 10s python3 script.py", "python3"]])(
    "unwraps process-launch wrappers: %s",
    (command, program) => {
      expect(commandProgramName(command)).toBe(program);
    },
  );

  it.each(["command -v git"])(
    "does not treat shell lookup and commandless wrapper forms as executions: %s",
    (command) => {
      expect(commandProgramName(command)).toBeNull();
    },
  );

  it("uses the command after leading shell comments", () => {
    expect(commandProgramName("# first comment\n  # second comment\ngit status")).toBe("git");
  });
});

describe("commandDisplayText with shell option terminators", () => {
  it.each([['bash -eo pipefail -c "printf ok"', "printf ok"]])(
    "shows %j as %j",
    (input, expected) => {
      expect(commandDisplayText(input)).toBe(expected);
    },
  );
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
  ])("shows %j as %j", (input, expected) => {
    expect(commandDisplayText(input)).toBe(expected);
  });
});
