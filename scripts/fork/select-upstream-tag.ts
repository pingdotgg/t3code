const NIGHTLY_TAG = /^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/;

export function parseNightlyTag(name: string) {
  const match = NIGHTLY_TAG.exec(name);
  if (!match) return undefined;
  const [major, minor, patch, date, run] = match.slice(1).map(Number);
  return [major!, minor!, patch!, date!, run!] as const;
}

export type NightlyParts = NonNullable<ReturnType<typeof parseNightlyTag>>;

export function isNewer(a: NightlyParts, b: NightlyParts): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return false;
}

export function newestNightlyTag(tagNames: ReadonlyArray<string>) {
  let best: { name: string; parts: NightlyParts } | undefined;
  for (const name of tagNames) {
    const parts = parseNightlyTag(name);
    if (parts && (!best || isNewer(parts, best.parts))) best = { name, parts };
  }
  return best;
}

export function selectUpstreamTag(tagNames: ReadonlyArray<string>): string | undefined {
  return newestNightlyTag(tagNames)?.name;
}

if (import.meta.main) {
  let input = "";
  for await (const chunk of process.stdin) input += String(chunk);
  const names = input
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const tag = selectUpstreamTag(names);
  if (tag) process.stdout.write(`${tag}\n`);
}
