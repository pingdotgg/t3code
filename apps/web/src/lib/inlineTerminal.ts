import * as Hash from "effect/Hash";
import { normalizeTerminalOutput } from "@t3tools/shared/terminalOutput";

const INLINE_TERMINAL_PREFIX = "chat-inline-";

export function inlineTerminalId(messageId: string, offset: number, command: string): string {
  const source = JSON.stringify([messageId, offset, command]);
  return `${INLINE_TERMINAL_PREFIX}${Hash.string(source).toString(36)}-${Hash.string(source.split("").reverse().join("")).toString(36)}`;
}

export function isInlineTerminalId(terminalId: string): boolean {
  return terminalId.startsWith(INLINE_TERMINAL_PREFIX);
}

/** Removes card framing from the drawer while preserving the live PTY's control sequences. */
export function createInlineTerminalDisplay() {
  let tail = "";
  let pending = "";
  let end = "";
  return (data: string, reset: boolean): string => {
    if (reset) {
      tail = "";
      pending = "";
      end = "";
    }
    const scanned = tail + data;
    const start = [...scanned.matchAll(/(?:^|\n)__T3_INLINE_([a-z0-9]+)_START__\r?\n/g)].at(-1);
    tail = scanned.slice(-96);
    let prefix = "";
    if (start !== undefined) {
      data = scanned.slice(start.index + start[0].length);
      tail = data.slice(-96);
      pending = "";
      end = `__T3_INLINE_${start[1]}_END__`;
      // Erase startup and wrapper echo without resetting the program's terminal modes.
      prefix = "\u001b[H\u001b[2J\u001b[3J";
    }
    // A retained replay can start after the start marker when old scrollback was trimmed.
    if (end.length === 0) end = /__T3_INLINE_[a-z0-9]+_END__/.exec(data)?.[0] ?? "";
    if (end.length === 0) return prefix + data;
    const output = pending + data;
    const endAt = output.indexOf(end);
    if (endAt !== -1) {
      pending = "";
      const visible = output.slice(0, endAt) + output.slice(endAt + end.length);
      end = "";
      return prefix + visible;
    }
    let held = Math.min(output.length, end.length - 1);
    while (held > 0 && !end.startsWith(output.slice(-held))) held -= 1;
    pending = held > 0 ? output.slice(-held) : "";
    return prefix + output.slice(0, output.length - held);
  };
}

function outputMarkers(command: string) {
  const id = (Hash.string(command) >>> 0).toString(36);
  return { start: `__T3_INLINE_${id}_START__`, end: `__T3_INLINE_${id}_END__` };
}

export function inlineCommandInput(command: string, shell: string | null | undefined): string {
  const name = shell
    ?.split(/[\\/]/)
    .at(-1)
    ?.replace(/\.exe$/i, "")
    .toLowerCase();
  const { start, end } = outputMarkers(command);
  if (name === "pwsh" || name === "powershell") {
    const quoted = `'${command.replaceAll("'", "''")}'`;
    // oxlint-disable-next-line t3code/no-untranslated-copy -- executable PowerShell syntax, not UI copy
    return `Write-Output '${start}'; Invoke-Expression ${quoted}; Write-Output '${end}'\r`;
  }
  if (name && /^(?:ba|z|fi|k|da)?sh$/.test(name)) {
    const quoted = `'${command.replaceAll("'", "'\\''")}'`;
    return `printf '%s\\n' '${start}'; eval ${quoted}; printf '%s\\n' '${end}'\r`;
  }
  return `${command}\r`;
}

/** Excludes interactive shell startup output and prompt echo from the command run card. */
export function inlineCommandOutputText(raw: string, command: string, cwd: string): string {
  const input = raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
  const { start, end } = outputMarkers(command);
  const marker = new RegExp(`(?:^|\\n)${start}\\r?\\n`).exec(input);
  if (marker?.index !== undefined) {
    const from = marker.index + marker[0].length;
    const to = input.indexOf(end, from);
    return normalizeTerminalOutput(input.slice(from, to === -1 ? undefined : to))
      .text.replace(/\u001b\[[0-9;:]*m/g, "")
      .replace(/^\n+|\n+$/g, "");
  }
  // A framed run has not started while the shell is echoing its wrapper or startup text.
  if (input.includes(start)) return "";
  // Locate the echo before interpreting cursor movement from prompt redraws.
  const commandStart = input.indexOf(command);
  if (commandStart === -1) return "";
  const outputStart = input.indexOf("\n", commandStart + command.length);
  if (outputStart === -1) return "";
  const prompt = input
    .slice(input.lastIndexOf("\n", commandStart) + 1, commandStart)
    .replace(/\r/g, "")
    .trim();
  const outputLines = normalizeTerminalOutput(input.slice(outputStart + 1))
    .text.replace(/\u001b\[[0-9;:]*m/g, "")
    .replace(/\r/g, "")
    .split("\n");
  let finalLine = outputLines.at(-1) ?? "";
  const hasPromptLine = prompt.length > 0 && finalLine.trim() === prompt;
  const hasPromptEnd = /(?:[$#>%❯›»\ue0b0])\s*$/u.test(finalLine);
  if (prompt && finalLine.trimEnd().endsWith(prompt)) {
    finalLine = finalLine.trimEnd().slice(0, -prompt.length);
    outputLines[outputLines.length - 1] = finalLine;
  }
  if (/^\s*[$#>%❯›»]\s*$/u.test(finalLine)) outputLines.pop();
  const pathParts = cwd.replaceAll("\\", "/").split("/").filter(Boolean);
  const cwdName = pathParts.at(-1);
  if (cwdName) {
    const promptStart = outputLines.findIndex(
      (line, index) =>
        line.includes(cwdName) &&
        outputLines.slice(index).length <= 3 &&
        (hasPromptLine || hasPromptEnd),
    );
    if (promptStart !== -1) outputLines.splice(promptStart);
  }
  return outputLines.join("\n").replace(/^\n+|\n+$/g, "");
}
