import { formatFixed } from "../../lib/formatBytes";

const processNameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function formatDiagnosticsDuration(value: number): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${milliseconds} ms`;
  const digits = value >= 10_000 ? 1 : 2;
  const seconds = Number((value / 1_000).toFixed(digits));
  return `${formatFixed(seconds, Number.isInteger(seconds) ? 0 : digits)} s`;
}

export function formatProcessName(command: string): string {
  const trimmed = command.trim();
  const firstToken = trimmed.split(/\s+/)[0];
  if (!firstToken) return command;
  const normalized = firstToken.replace(/^['"]|['"]$/g, "");
  // Current servers send bare process names, which can contain spaces but never a path separator.
  if (!/[\\/]/.test(trimmed)) return trimmed;
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? normalized;
}

export function formatShortProcessName(command: string): string {
  const name = formatProcessName(command);
  if (name.length <= 42) return name;
  const end = processNameGraphemes.segment(name).containing(39)?.index ?? 39;
  return `${name.slice(0, end)}...`;
}
