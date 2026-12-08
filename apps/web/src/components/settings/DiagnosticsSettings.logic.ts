const processNameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function formatDiagnosticsDuration(value: number): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${milliseconds} ms`;
  return `${(value / 1_000).toFixed(value >= 10_000 ? 1 : 2).replace(/\.0+$/, "")} s`;
}

export function formatProcessName(command: string): string {
  const firstToken = command.trim().split(/\s+/)[0];
  if (!firstToken) return command;
  const normalized = firstToken.replace(/^['"]|['"]$/g, "");
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? normalized;
}

export function formatShortProcessName(command: string): string {
  const name = formatProcessName(command);
  if (name.length <= 42) return name;
  const end = processNameGraphemes.segment(name).containing(39)?.index ?? 39;
  return `${name.slice(0, end)}...`;
}
