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

function possibleInlineEndMarkerSuffixLength(value: string): number {
  const prefix = "__T3_INLINE_";
  const suffix = "_END__";
  const maxLength = prefix.length + 16 + suffix.length;
  for (let length = Math.min(value.length, maxLength); length > 0; length -= 1) {
    const candidate = value.slice(-length);
    if (prefix.startsWith(candidate)) return length;
    if (!candidate.startsWith(prefix)) continue;
    const rest = candidate.slice(prefix.length);
    const separator = rest.indexOf("_");
    if (separator === -1) {
      if (/^[a-z0-9]+$/.test(rest) && rest.length <= 16) return length;
      continue;
    }
    const id = rest.slice(0, separator);
    const partialSuffix = rest.slice(separator);
    if (
      id.length > 0 &&
      id.length <= 16 &&
      /^[a-z0-9]+$/.test(id) &&
      suffix.startsWith(partialSuffix)
    ) {
      return length;
    }
  }
  return 0;
}

/** Removes card framing from the drawer while preserving the live PTY's control sequences. */
export function createInlineTerminalDisplay() {
  let tail = "";
  let pending = "";
  let unknownEndPending = "";
  let end = "";
  return (data: string, reset: boolean): string => {
    if (reset) {
      tail = "";
      pending = "";
      unknownEndPending = "";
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
      unknownEndPending = "";
      end = `__T3_INLINE_${start[1]}_END__`;
      // Erase startup and wrapper echo without resetting the program's terminal modes.
      prefix = "\u001b[H\u001b[2J\u001b[3J";
    }
    // A retained replay can start after the start marker when old scrollback was trimmed.
    if (end.length === 0) {
      const output = unknownEndPending + data;
      const marker = /__T3_INLINE_[a-z0-9]+_END__/.exec(output);
      if (marker?.index !== undefined) {
        unknownEndPending = "";
        return (
          prefix + output.slice(0, marker.index) + output.slice(marker.index + marker[0].length)
        );
      }
      const held = possibleInlineEndMarkerSuffixLength(output);
      unknownEndPending = held > 0 ? output.slice(-held) : "";
      return prefix + output.slice(0, output.length - held);
    }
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
  const retainedEnd = input.indexOf(end);
  if (retainedEnd !== -1) {
    const retained = input.slice(0, retainedEnd);
    const retainedStart = retained.indexOf(start);
    const startLineEnd =
      retainedStart === -1 ? -1 : retained.indexOf("\n", retainedStart + start.length);
    const afterStartMarker =
      retainedStart === -1 ? 0 : startLineEnd === -1 ? retained.length : startLineEnd + 1;
    const retainedCommandStart = retained.indexOf(command);
    const retainedOutputStart =
      retainedCommandStart === -1
        ? -1
        : retained.indexOf("\n", retainedCommandStart + command.length);
    const output =
      retainedOutputStart === -1
        ? retained.slice(afterStartMarker)
        : retained.slice(retainedOutputStart + 1);
    return normalizeTerminalOutput(output)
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
  const cwdName = cwd.replaceAll("\\", "/").split("/").filter(Boolean).at(-1);
  if (cwdName) {
    const promptStart = outputLines.findIndex(
      (line, index) =>
        line.includes(cwdName) &&
        /[\ue0b0-\ue0b3]/u.test(line) &&
        outputLines.slice(index).length <= 3 &&
        (hasPromptLine || hasPromptEnd),
    );
    if (promptStart !== -1) outputLines.splice(promptStart);
  }
  return outputLines.join("\n").replace(/^\n+|\n+$/g, "");
}
