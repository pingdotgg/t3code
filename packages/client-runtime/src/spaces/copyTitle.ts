const jsonBytes = (title: string) => new TextEncoder().encode(JSON.stringify(title)).byteLength;

/** The copy's title: `build(base)`, with `base` cut by whole characters until its JSON bytes fit `maxBytes`. */
export function copyTitle(base: string, build: (base: string) => string, maxBytes: number): string {
  const characters = Array.from(base);
  while (characters.length > 0 && jsonBytes(build(characters.join(""))) > maxBytes)
    characters.pop();
  return build(characters.join(""));
}
