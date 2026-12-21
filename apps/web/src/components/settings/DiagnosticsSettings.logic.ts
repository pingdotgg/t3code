import { formatFixed } from "../../lib/formatBytes";

const processNameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function formatDiagnosticsDuration(value: number): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${formatFixed(milliseconds, 0)} ms`;
  const digits = value >= 10_000 ? 1 : 2;
  const seconds = Number((value / 1_000).toFixed(digits));
  return `${formatFixed(seconds, Number.isInteger(seconds) ? 0 : digits)} s`;
}

export function formatProcessName({
  command,
  name,
}: {
  readonly command: string;
  readonly name?: string;
}): string {
  if (name) return name;
  const firstToken = command.trim().split(/\s+/)[0];
  if (!firstToken) return command;
  const normalized = firstToken.replace(/^['"]|['"]$/g, "");
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? normalized;
}

export function formatShortProcessName(process: {
  readonly command: string;
  readonly name?: string;
}): string {
  const name = formatProcessName(process);
  if (name.length <= 42) return name;
  const end = processNameGraphemes.segment(name).containing(39)?.index ?? 39;
  return `${name.slice(0, end)}...`;
}
